/**
 * Resume an existing DSH session through its Agent Client Protocol profile.
 * The headless one-shot runner can only adopt sessions whose agent preset is
 * composed by that profile; ACP can resume the regular Desktop sessions too.
 */
import { spawn } from 'node:child_process'
import { buildChildEnv } from './runner.mjs'

const STDERR_LIMIT = 8192
const REQUEST_TIMEOUT_MS = 30_000

export function buildAcpArgs(install, options = {}) {
  const args = [...install.argsPrefix, '--profile', 'acp']
  if (options.patch) args.push('--patch', options.patch)
  return args
}

function killTree(child) {
  if (!child || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    // best effort; the timeout result is still returned to the caller
  }
}

function errorText(error) {
  if (!error || typeof error !== 'object') return String(error || 'ACP request failed')
  const details = error.data && typeof error.data.details === 'string' ? error.data.details : ''
  const message = typeof error.message === 'string' ? error.message : ''
  return (details || message || 'ACP request failed').slice(0, 2000)
}

function textFromUpdate(update) {
  if (!update || typeof update !== 'object') return ''
  if (update.sessionUpdate !== 'agent_message_chunk') return ''
  const content = update.content
  if (content && content.type === 'text' && typeof content.text === 'string') return content.text
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
  }
  return ''
}

/**
 * @param install launch spec from discover.mjs
 * @param options { task, cwd, sessionId, patch, timeoutMs, env, parentEnv }
 */
export function runAcp(install, options) {
  return new Promise((resolve) => {
    const args = buildAcpArgs(install, options)
    const startedAt = Date.now()
    const answerParts = []
    const pending = new Map()
    let stdoutBuffer = ''
    let stderr = ''
    let nextRequestId = 1
    let child
    let settled = false
    let timedOut = false
    let sessionOpened = false
    let closeRequested = false
    let exitCode = null
    let protocolError = null
    let stopReason = null
    let finishTimer = null
    const includeStderr = Boolean(process.env.DSH_MCP_DEBUG)

    const finish = (overrides = {}) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (finishTimer) clearTimeout(finishTimer)
      for (const { reject } of pending.values()) reject(new Error('ACP process ended'))
      pending.clear()
      const ok = !timedOut && !protocolError && exitCode === 0 && stopReason === 'end_turn'
      resolve({
        ok,
        sessionId: options.sessionId || null,
        answer: answerParts.join(''),
        reason: timedOut ? 'timeout' : (protocolError ? 'acp-error' : stopReason),
        errorMessage: protocolError,
        exitCode,
        timedOut,
        elapsedMs: Date.now() - startedAt,
        stderr: includeStderr ? trimStderr(stderr) : '',
        events: [],
        ...overrides,
      })
    }

    const timer = options.timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true
        killTree(child)
      }, options.timeoutMs)
      : null

    const send = (message) => {
      if (!child || child.stdin.destroyed || !child.stdin.writable) return false
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`)
        return true
      } catch {
        return false
      }
    }

    const request = (method, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) => new Promise((resolveRequest, rejectRequest) => {
      const id = nextRequestId++
      const requestTimer = timeoutMs > 0
        ? setTimeout(() => {
          pending.delete(id)
          rejectRequest(new Error(`ACP request timed out: ${method}`))
        }, timeoutMs)
        : null
      pending.set(id, {
        resolve(value) {
          if (requestTimer) clearTimeout(requestTimer)
          resolveRequest(value)
        },
        reject(error) {
          if (requestTimer) clearTimeout(requestTimer)
          rejectRequest(error)
        },
      })
      if (!send({ jsonrpc: '2.0', id, method, params })) {
        pending.delete(id)
        if (requestTimer) clearTimeout(requestTimer)
        rejectRequest(new Error('ACP process closed its input'))
      }
    })

    const onMessage = (message) => {
      if (message && message.id !== undefined && pending.has(message.id)) {
        const item = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) item.reject(new Error(errorText(message.error)))
        else item.resolve(message.result || {})
        return
      }

      if (!message || typeof message.method !== 'string') return
      if (message.method === 'session/update') {
        const chunk = textFromUpdate(message.params && message.params.update)
        if (chunk) answerParts.push(chunk)
        return
      }

      // There is no MCP approval UI on this connection. Reject ACP permission
      // requests instead of silently granting actions the user cannot review.
      if (message.method === 'session/request_permission' && message.id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: { outcome: { outcome: 'cancelled' } },
        })
        return
      }

      if (message.id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Unsupported ACP client request: ${message.method}` },
        })
      }
    }

    const onStdout = (chunk) => {
      stdoutBuffer += chunk
      let newline
      while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim()
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        if (!line) continue
        try {
          onMessage(JSON.parse(line))
        } catch {
          // ACP stdout is JSON-RPC; ignore malformed lines so a stray startup
          // banner cannot terminate a resumable session.
        }
      }
    }

    const closeInput = () => {
      if (child && child.stdin && !child.stdin.destroyed) child.stdin.end()
    }

    const closeSession = async () => {
      if (!sessionOpened || closeRequested) return
      closeRequested = true
      try {
        await request('session/close', { sessionId: options.sessionId }, 1000)
      } catch {
        // Closing is best effort; the completed prompt result remains usable.
      }
    }

    const run = async () => {
      const initialize = await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'dsh-codex-bridge', version: '0.1.9' },
      })
      const capabilities = initialize.agentCapabilities || {}
      const sessionCapabilities = capabilities.sessionCapabilities || {}
      const resumeMethod = sessionCapabilities.resume
        ? 'session/resume'
        : capabilities.loadSession
          ? 'session/load'
          : null
      if (!resumeMethod) throw new Error('DSH ACP profile does not advertise session resume/load support')

      await request(resumeMethod, {
        sessionId: options.sessionId,
        cwd: options.cwd || process.cwd(),
        mcpServers: [],
      })
      sessionOpened = true

      const promptResult = await request('session/prompt', {
        sessionId: options.sessionId,
        prompt: [{ type: 'text', text: options.task }],
      }, 0)
      stopReason = promptResult && typeof promptResult.stopReason === 'string'
        ? promptResult.stopReason
        : null
      await closeSession()
      closeInput()
      finishTimer = setTimeout(() => {
        if (exitCode === null) killTree(child)
        else finish()
      }, 2000)
    }

    try {
      child = spawn(install.command, args, {
        cwd: options.cwd || process.cwd(),
        env: buildChildEnv(options.parentEnv || process.env, install.env, options.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      protocolError = error.message
      finish()
      return
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', onStdout)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (includeStderr) stderr = (stderr + chunk).slice(-STDERR_LIMIT)
    })
    child.on('error', (error) => {
      protocolError = error.message
      finish()
    })
    child.on('close', (code) => {
      exitCode = code
      if (stdoutBuffer.trim()) {
        try {
          onMessage(JSON.parse(stdoutBuffer.trim()))
        } catch {
          // ignore the final partial line
        }
      }
      if (timedOut) {
        finish()
      } else if (!settled) {
        if (!protocolError && !stopReason) {
          protocolError = 'ACP process exited before completing the prompt'
        }
        finish()
      }
    })

    run().catch(async (error) => {
      protocolError = errorText(error)
      await closeSession()
      closeInput()
      finishTimer = setTimeout(() => {
        if (exitCode === null) killTree(child)
        else finish()
      }, 2000)
    })
  })
}

function trimStderr(value) {
  const noise = /crashpad|CreateFile: 拒绝访问|ERROR:(gpu|locale|net|disk_cache)|DevTools listening/i
  return (value || '')
    .split(/\r?\n/)
    .filter((line) => line && !noise.test(line))
    .join('\n')
    .slice(-STDERR_LIMIT)
}
