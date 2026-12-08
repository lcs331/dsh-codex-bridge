import { createServer } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdir, open, rename, unlink, readFile } from 'node:fs/promises'

const ROUTE = /^\/v1\/sessions\/([A-Za-z0-9_-]{1,128})\/messages$/
const RESULT_ROUTE = /^\/v1\/requests\/([A-Za-z0-9_-]{1,128})$/
const RESULT_EVENT_ROUTE = /^\/v1\/requests\/([A-Za-z0-9_-]{1,128})\/events$/
const MAX_BODY_BYTES = 1024 * 1024
const MAX_REPORT_BYTES = 64 * 1024
const MAX_DIAGNOSTICS = 12
const REQUEST_TTL_MS = 30 * 60 * 1000
const MAX_REQUESTS = 256
const STATE_FILE = 'desktop-host.json'

function dshHome(env = process.env) {
  return (env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
}

function respond(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  })
  response.end(JSON.stringify(body))
}

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * Live session ids from the DSH Agent registry.
 *
 * The registry service exposes `get(id)` and `list(): Agent[]`; it is not a
 * Map, so older `keys()` enumeration silently produced an empty list. Subagent
 * children are live agents too, but they are not Desktop conversations, so
 * they are excluded from visible-session discovery.
 */
function liveSessionIds(agents) {
  if (!agents || (typeof agents !== 'object' && typeof agents !== 'function')) return []
  if (typeof agents.list === 'function') {
    let agentsList
    try {
      agentsList = agents.list()
    } catch {
      return []
    }
    if (!Array.isArray(agentsList)) return []
    const ids = []
    for (const agent of agentsList) {
      if (agent?.session?.header?.origin === 'subagent') continue
      const id = typeof agent?.id === 'string' ? agent.id : agent?.session?.id
      if (typeof id === 'string') ids.push(id)
    }
    return ids
  }
  // Tolerate a Map-shaped registry so an older or alternate host still answers.
  if (typeof agents.keys === 'function') return [...agents.keys()]
  return []
}

function hasBearerToken(request, token) {
  const value = request.headers.authorization || ''
  if (!value.startsWith('Bearer ')) return false
  const supplied = Buffer.from(value.slice(7))
  const expected = Buffer.from(token)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('body_too_large'), { status: 413 })
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid_json'), { status: 400 })
  }
}

async function writeState(file, state) {
  const temporary = `${file}.${process.pid}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(state), 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporary, file)
}

export function createDesktopHostServer({ agents, home = dshHome(), now = () => new Date().toISOString() }) {
  const token = randomBytes(32).toString('base64url')
  const stateDir = join(home, 'plugins', 'dsh-codex-bridge')
  const stateFile = join(stateDir, STATE_FILE)
  const accepted = new Map()
  const requests = new Map()
  let server
  let started = false

  function trimRequests() {
    const cutoff = Date.now() - REQUEST_TTL_MS
    for (const [id, request] of requests) {
      if (Date.parse(request.updated_at) < cutoff) requests.delete(id)
    }
    while (requests.size > MAX_REQUESTS) {
      const terminal = [...requests].find(([, request]) => request.status !== 'queued' && request.status !== 'running')
      if (!terminal) break
      requests.delete(terminal[0])
    }
  }

  function finish(request, status, error) {
    request.status = status
    if (error) request.error = error
    request.updated_at = now()
    for (const response of request.watchers || []) {
      if (response.writableEnded || response.destroyed) continue
      response.write(`event: result\ndata: ${JSON.stringify(publicRequest(request))}\n\n`)
      response.end()
    }
    request.watchers?.clear()
  }

  function recordDiagnostic(request, event, classification, details = {}) {
    request.diagnostics ??= []
    if (request.diagnostics.length >= MAX_DIAGNOSTICS) request.diagnostics.shift()
    const type = ['user/message', 'assistant/message', 'turn/end'].includes(event.type) ? event.type : 'other'
    const sourceKind = event.data?.source?.kind
    request.diagnostics.push({
      type,
      seq: Number.isSafeInteger(event.seq) ? event.seq : null,
      hasId: typeof (event.data?.id ?? event.data?.message?.id) === 'string',
      role: ['user', 'assistant', 'system', 'tool'].includes(event.data?.role) ? event.data.role : 'other',
      source: ['user', 'assistant', 'system', 'tool'].includes(sourceKind) ? sourceKind : 'other',
      shape: {
        hasDataContent: Object.hasOwn(event.data ?? {}, 'content'),
        hasNestedMessage: Boolean(event.data?.message && typeof event.data.message === 'object'),
        hasMessageIdField: Object.hasOwn(event.data ?? {}, 'message_id'),
      },
      classification,
      ...details,
    })
  }

  function observeEvent(session, event) {
    const sessionId = String(session?.header?.id ?? session?.id ?? '')
    if (!sessionId || !event?.type) return
    const eventSeq = Number.isSafeInteger(event.seq) ? event.seq : undefined
    const active = [...requests.values()].filter((item) => {
      if (item.session_id !== sessionId || !['queued', 'running'].includes(item.status)) return false
      // When DSH supplies sequence numbers, ignore delayed events recorded before delivery.
      if (Number.isSafeInteger(item.after_seq)) return Number.isSafeInteger(eventSeq) && eventSeq >= item.after_seq
      return true
    })
    if (!active.length) return

    if (event.type === 'user/message') {
      const text = messageText(event)
      const messageId = event.data?.id ?? event.data?.message?.id
      const sourceKind = event.data?.source?.kind
      const identified = active.filter((item) => item.message_id === messageId)
      const exact = active.filter((item) => item.message === text &&
        (item.message_id === messageId || !messageId) &&
        (!sourceKind || sourceKind === 'user'))
      if (exact.length === 1) {
        // DSH may echo the accepted message without preserving its ID. Match
        // exact content only when the event has no ID; a different ID is a
        // distinct user message and must remain ambiguous.
        if (exact[0].status === 'queued') {
          exact[0].status = 'running'
          exact[0].start_seq = eventSeq
          exact[0].updated_at = now()
        }
        recordDiagnostic(exact[0], event, messageId ? 'bridge-id-match' : 'bridge-text-match')
      } else if (identified.length || exact.length > 1) {
        for (const item of identified) {
          recordDiagnostic(item, event, 'bridge-id-text-mismatch', { exactTextMatch: false })
          finish(item, 'ambiguous', 'Delivered user message did not match the accepted request.')
        }
        for (const item of exact) {
          recordDiagnostic(item, event, 'multiple-identical-requests', { exactTextMatch: true })
          finish(item, 'ambiguous', 'Multiple requests have identical message text.')
        }
      } else if (sourceKind && sourceKind !== 'user') {
        for (const item of active.filter((request) => request.status === 'running')) {
          recordDiagnostic(item, event, 'ignored-non-user-source', { exactTextMatch: text === item.message })
        }
      } else {
        for (const item of active.filter((request) => request.status === 'running')) {
          recordDiagnostic(item, event, messageId && messageId !== item.message_id && text === item.message
            ? 'same-text-different-id'
            : 'unmatched-user-message', { exactTextMatch: text === item.message })
          finish(item, 'ambiguous', 'Another user message arrived before this request completed.')
        }
      }
      return
    }

    for (const item of active.filter((request) => request.status === 'running')) {
      if (Number.isSafeInteger(item.start_seq) && Number.isSafeInteger(eventSeq) && eventSeq < item.start_seq) continue
      if (event.type === 'assistant/message') {
        const text = messageText(event)
        if (!text) {
          recordDiagnostic(item, event, 'assistant-empty')
          continue
        }
        const room = MAX_REPORT_BYTES - Buffer.byteLength(item.answer, 'utf8')
        if (room <= 0) {
          item.truncated = true
          continue
        }
        const addition = Buffer.from(text, 'utf8').subarray(0, room).toString('utf8')
        item.answer = item.answer + (item.answer ? '\n\n' : '') + addition
        if (Buffer.byteLength(text, 'utf8') > room) item.truncated = true
        item.updated_at = now()
        recordDiagnostic(item, event, 'assistant-text')
      } else if (event.type === 'turn/end') {
        const kind = event.data?.reason?.kind
        const status = kind === 'completed' ? 'completed'
          : kind === 'aborted' ? 'aborted'
            : ['error', 'max-tokens'].includes(kind) ? 'failed' : 'ambiguous'
        recordDiagnostic(item, event, 'turn-end', { reason: ['completed', 'aborted', 'error', 'max-tokens'].includes(kind) ? kind : 'other' })
        finish(item, status, status === 'failed' ? String(event.data?.reason?.error?.message ?? kind) : undefined)
      } else {
        recordDiagnostic(item, event, 'other-event')
      }
    }
    trimRequests()
  }

  const handler = async (request, response) => {
    if (!isLoopback(request.socket.remoteAddress)) return respond(response, 403, { error: 'loopback_only' })
    if (!hasBearerToken(request, token)) return respond(response, 401, { error: 'unauthorized' })
    if (request.method === 'GET' && request.url === '/v1/health') {
      return respond(response, 200, { ok: true, version: 1 })
    }
    if (request.method === 'GET') {
      if (request.url === '/v1/sessions') {
        const ids = liveSessionIds(agents).filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))
        return respond(response, 200, { sessions: [...new Set(ids)] })
      }
      trimRequests()
      const eventMatch = RESULT_EVENT_ROUTE.exec(new URL(request.url, 'http://127.0.0.1').pathname)
      if (eventMatch) {
        const item = requests.get(eventMatch[1])
        if (!item) return respond(response, 404, { error: 'request_not_found' })
        if (!['queued', 'running'].includes(item.status)) {
          response.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            connection: 'keep-alive',
          })
          response.end(`event: result\ndata: ${JSON.stringify(publicRequest(item))}\n\n`)
          return
        }
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          connection: 'keep-alive',
        })
        item.watchers ??= new Set()
        item.watchers.add(response)
        response.once('close', () => item.watchers?.delete(response))
        return
      }
      const resultMatch = RESULT_ROUTE.exec(new URL(request.url, 'http://127.0.0.1').pathname)
      if (resultMatch) {
        const result = requests.get(resultMatch[1])
        return result ? respond(response, 200, publicRequest(result)) : respond(response, 404, { error: 'request_not_found' })
      }
    }
    if (request.method !== 'POST') return respond(response, 405, { error: 'method_not_allowed' })

    const match = ROUTE.exec(new URL(request.url, 'http://127.0.0.1').pathname)
    if (!match) return respond(response, 404, { error: 'route_not_found' })
    let sessionId
    try {
      sessionId = decodeURIComponent(match[1])
    } catch {
      return respond(response, 400, { error: 'invalid_session_id' })
    }

    let body
    try {
      body = await readJson(request)
    } catch (error) {
      return respond(response, error.status || 400, { error: error.message || 'invalid_request' })
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        typeof body.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.request_id) ||
        typeof body.message !== 'string' || !body.message.trim()) {
      return respond(response, 400, { error: 'request_id_and_nonempty_message_required' })
    }

    const key = `${sessionId}\0${body.request_id}`
    const previous = accepted.get(key)
    if (previous) {
      const receipt = await previous
      return respond(response, receipt.accepted ? 202 : receipt.status, receipt.body)
    }

    const delivery = (async () => {
      const agent = agents.get(sessionId)
      if (!agent) return { accepted: false, status: 404, body: { error: 'session_not_live' } }
      if (typeof agent.followup !== 'function') {
        return { accepted: false, status: 503, body: { error: 'agent_followup_unavailable' } }
      }
      trimRequests()
      if ([...requests.values()].some((item) => item.session_id === sessionId && ['queued', 'running'].includes(item.status))) {
        return { accepted: false, status: 409, body: { error: 'session_request_in_progress' } }
      }
      if (requests.has(body.request_id)) {
        return { accepted: false, status: 409, body: { error: 'request_id_already_used' } }
      }
      if (requests.size >= MAX_REQUESTS) {
        return { accepted: false, status: 503, body: { error: 'request_store_full' } }
      }
      const messageId = randomUUID()
      const pending = {
        request_id: body.request_id,
        session_id: sessionId,
        message_id: messageId,
        message: body.message,
        answer: '',
        status: 'queued',
        watchers: new Set(),
        after_seq: Number.isSafeInteger(agent.session?.seq) ? agent.session.seq : undefined,
        created_at: now(),
        updated_at: now(),
      }
      requests.set(body.request_id, pending)
      try {
        await agent.followup({
          // DSH persists this as user/message; role and id are required to restore it safely.
          id: messageId,
          role: 'user',
          content: [{ type: 'text', text: body.message }],
          source: { kind: 'user' },
        })
      } catch {
        requests.delete(body.request_id)
        return { accepted: false, status: 409, body: { error: 'message_rejected_by_active_session' } }
      }
      return {
        accepted: true,
        status: 202,
        body: {
          accepted: true,
          session_id: sessionId,
          request_id: body.request_id,
          accepted_at: now(),
        },
      }
    })()
    accepted.set(key, delivery)
    while (accepted.size > 1024) accepted.delete(accepted.keys().next().value)
    const receipt = await delivery
    return respond(response, receipt.accepted ? 202 : receipt.status, receipt.body)
  }

  return {
    get stateFile() { return stateFile },
    observeEvent,
    async start() {
      if (started) return stateFile
      await mkdir(stateDir, { recursive: true, mode: 0o700 })
      server = createServer((request, response) => {
        void handler(request, response).catch(() => {
          if (!response.headersSent) respond(response, 500, { error: 'internal_error' })
          else response.destroy()
        })
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address()
      const state = {
        version: 1,
        host: '127.0.0.1',
        port: address.port,
        token,
        pid: process.pid,
        started_at: now(),
      }
      await writeState(stateFile, state)
      started = true
      return stateFile
    },
    async close() {
      for (const request of requests.values()) {
        for (const response of request.watchers || []) {
          if (!response.writableEnded && !response.destroyed) response.end()
        }
        request.watchers?.clear()
      }
      if (server) {
        await new Promise((resolve) => server.close(() => resolve()))
        server = undefined
      }
      if (started) {
        try {
          const state = JSON.parse(await readFile(stateFile, 'utf8'))
          if (state.pid === process.pid && state.token === token) await unlink(stateFile)
        } catch {
          // Another host instance may already own the published endpoint.
        }
      }
      started = false
    },
  }
}

function messageText(event) {
  const content = event?.data?.message?.content ?? event?.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('')
}

function publicRequest(request) {
  const { message, message_id, after_seq, start_seq, watchers, ...visible } = request
  return visible
}

export function apply(ctx) {
  ctx.inject(['agents'], (runtime) => {
    const host = createDesktopHostServer({ agents: runtime.agents })
    const disposeEvents = ctx.on('session/event', (session, event) => host.observeEvent(session, event))
    void host.start().catch(() => {})
    return () => { disposeEvents(); void host.close() }
  })
}

export default apply
