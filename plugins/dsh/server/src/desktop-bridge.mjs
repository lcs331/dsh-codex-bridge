import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultDshHome } from './discover.mjs'

const STATE_FILE = 'desktop-host.json'
const MAX_STATE_BYTES = 4096

export class DesktopBridgeError extends Error {
  constructor(message, code = 'desktop_bridge_error') {
    super(message)
    this.name = 'DesktopBridgeError'
    this.code = code
  }
}

/** Lists DSH agents currently owned by the Desktop UI without exposing conversation contents. */
export async function listDesktopSessions({ home = defaultDshHome(), timeoutMs = 5_000 } = {}) {
  const state = await readEndpoint(home)
  if (!state) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/v1/sessions`, {
      headers: { authorization: `Bearer ${state.token}` },
      signal: controller.signal,
    })
    const body = await response.json().catch(() => null)
    if (!response.ok || !Array.isArray(body?.sessions) ||
        body.sessions.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
      throw new DesktopBridgeError('Could not list live DSH Desktop sessions.', 'invalid_response')
    }
    return [...new Set(body.sessions)]
  } catch (error) {
    if (error instanceof DesktopBridgeError) throw error
    throw new DesktopBridgeError('Could not reach the DSH Desktop session list.', 'desktop_bridge_unavailable')
  } finally {
    clearTimeout(timer)
  }
}

async function readEndpoint(home) {
  const file = join(home, 'plugins', 'dsh-codex-bridge', STATE_FILE)
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size > MAX_STATE_BYTES) throw new DesktopBridgeError('Invalid DSH Desktop bridge state file.')
    const state = JSON.parse(await readFile(file, 'utf8'))
    if (state?.version !== 1 || state.host !== '127.0.0.1' ||
        !Number.isInteger(state.port) || state.port < 1 || state.port > 65535 ||
        typeof state.token !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(state.token)) {
      throw new DesktopBridgeError('Invalid DSH Desktop bridge endpoint configuration.')
    }
    return state
  } catch (error) {
    if (error.code === 'ENOENT') return null
    if (error instanceof DesktopBridgeError) throw error
    throw new DesktopBridgeError('Could not read the DSH Desktop bridge endpoint.')
  }
}

/** Returns null only when the DSH-side companion is not running. */
export async function sendToDesktopSession({ sessionId, message, home = defaultDshHome(), requestId = randomUUID(), timeoutMs = 10_000 }) {
  const state = await readEndpoint(home)
  if (!state) return null

  const healthController = new AbortController()
  const healthTimer = setTimeout(() => healthController.abort(), Math.min(timeoutMs, 2_000))
  try {
    const health = await fetch(`http://127.0.0.1:${state.port}/v1/health`, {
      headers: { authorization: `Bearer ${state.token}` },
      signal: healthController.signal,
    })
    if (!health.ok) return null
    const body = await health.json().catch(() => null)
    if (body?.ok !== true || body.version !== 1) return null
  } catch {
    // Health checks have no delivery side effect, so a stale endpoint is safe to ignore.
    return null
  } finally {
    clearTimeout(healthTimer)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let response
    try {
      response = await fetch(`http://127.0.0.1:${state.port}/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${state.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ request_id: requestId, message }),
        signal: controller.signal,
      })
    } catch {
      throw new DesktopBridgeError('Could not reach the DSH Desktop bridge. Delivery is uncertain; retrying through ACP could duplicate the message.', 'delivery_uncertain')
    }
    let body
    try {
      body = await response.json()
    } catch {
      throw new DesktopBridgeError('DSH Desktop bridge returned an invalid response.', 'invalid_response')
    }
    if (response.status === 202 && body?.accepted === true && body.session_id === sessionId) {
      return { accepted: true, sessionId, requestId: body.request_id }
    }
    if (response.status === 404 && body?.error === 'session_not_live') return { accepted: false, sessionNotLive: true }
    throw new DesktopBridgeError(`DSH Desktop bridge rejected the message (${body?.error || response.status}).`, body?.error || 'rejected')
  } finally {
    clearTimeout(timer)
  }
}

/** Reads one request's latest local DSH result without returning the submitted prompt. */
export async function getDesktopRequestResult({ requestId, home = defaultDshHome(), timeoutMs = 5_000 }) {
  const state = await readEndpoint(home)
  if (!state) throw new DesktopBridgeError('The DSH Desktop companion is no longer running.', 'desktop_bridge_unavailable')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch('http://127.0.0.1:' + state.port + '/v1/requests/' + encodeURIComponent(requestId), {
      headers: { authorization: 'Bearer ' + state.token },
      signal: controller.signal,
    })
    const body = await response.json().catch(() => null)
    if (response.status === 404 && body?.error === 'request_not_found') {
      throw new DesktopBridgeError('The DSH Desktop request result expired or was not found.', 'request_not_found')
    }
    if (!response.ok || body?.request_id !== requestId) {
      throw new DesktopBridgeError('Could not read the DSH Desktop result (' + (body?.error || response.status) + ').', body?.error || 'invalid_response')
    }
    return body
  } catch (error) {
    if (error instanceof DesktopBridgeError) throw error
    throw new DesktopBridgeError('Could not reach the DSH Desktop result endpoint.', 'desktop_bridge_unavailable')
  } finally {
    clearTimeout(timer)
  }
}

/** Waits for a terminal DSH event over one local event stream instead of polling. */
export async function waitForDesktopRequestEvent({ requestId, home = defaultDshHome(), timeoutMs = 30 * 60 * 1000 }) {
  const state = await readEndpoint(home)
  if (!state) throw new DesktopBridgeError('The DSH Desktop companion is no longer running.', 'desktop_bridge_unavailable')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(
      `http://127.0.0.1:${state.port}/v1/requests/${encodeURIComponent(requestId)}/events`,
      { headers: { authorization: `Bearer ${state.token}`, accept: 'text/event-stream' }, signal: controller.signal },
    )
    if (response.status === 404) {
      throw new DesktopBridgeError('The DSH Desktop request result expired or was not found.', 'request_not_found')
    }
    if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body) {
      throw new DesktopBridgeError('Could not subscribe to DSH Desktop completion events.', 'invalid_response')
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const event = buffer.slice(0, boundary).replace(/\r/g, '')
          buffer = buffer.slice(boundary + 2)
          const eventName = event.split('\n').find((line) => line.startsWith('event:'))?.slice(6).trim()
          if (eventName !== 'result') continue
          const data = event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
          let result
          try {
            result = JSON.parse(data)
          } catch {
            throw new DesktopBridgeError('The DSH Desktop completion event was invalid.', 'invalid_response')
          }
          if (result?.request_id !== requestId || ['queued', 'running'].includes(result.status)) {
            throw new DesktopBridgeError('The DSH Desktop completion event did not match the pending request.', 'invalid_response')
          }
          return result
        }
      }
    } finally {
      // Release the loopback socket even when the stream is not fully drained.
      await reader.cancel().catch(() => {})
    }
    throw new DesktopBridgeError('The DSH Desktop event stream closed before completion.', 'desktop_bridge_unavailable')
  } catch (error) {
    if (error instanceof DesktopBridgeError) throw error
    if (controller.signal.aborted) throw new DesktopBridgeError('Timed out waiting for the DSH Desktop completion event.', 'timeout')
    throw new DesktopBridgeError('Could not receive the DSH Desktop completion event.', 'desktop_bridge_unavailable')
  } finally {
    clearTimeout(timer)
  }
}
