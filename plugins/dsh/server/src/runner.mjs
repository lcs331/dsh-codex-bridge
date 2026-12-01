/**
 * Run exactly one headless DSH task and fold the --json event stream into a
 * single result. The child contract is the one documented by @deepseek-ai/dsh-headless:
 * the stream opens with `session`, ends with `final`, and a completed run has
 * exit code 0 together with `final.reason.kind === "completed"`.
 */
import { spawn } from 'node:child_process'

const STDERR_LIMIT = 8192
const CHILD_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'DSH_HOME', 'DEEPSEEK_API_KEY', 'OPENCODE_GO_API_KEY',
])

/** Keep the agent process environment limited to runtime essentials and its configured model credentials. */
export function buildChildEnv(parentEnv = process.env, installEnv = {}, explicitEnv = {}) {
  const selected = new Map()
  for (const source of [parentEnv, explicitEnv]) {
    for (const [key, value] of Object.entries(source || {})) {
      const normalized = key.toUpperCase()
      if (!CHILD_ENV_KEYS.has(normalized) || value === undefined) continue
      selected.set(normalized, [key, value])
    }
  }
  const env = Object.fromEntries([...selected.values()])
  return { ...env, ...installEnv }
}

/** Fold the NDJSON projection into the fields callers care about. */
export function foldEvents(events) {
  let sessionId = null
  let finalEvent = null
  let errorEvent = null
  const textParts = []

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    switch (event.type) {
      case 'session':
        sessionId = event.sessionId || event.session_id || sessionId
        break
      case 'text':
        if (typeof event.text === 'string' && event.text) textParts.push(event.text)
        break
      case 'final':
        finalEvent = event
        break
      case 'error':
        errorEvent = event
        break
      default:
        break
    }
  }

  if (finalEvent) {
    sessionId = finalEvent.sessionId || finalEvent.session_id || sessionId
  }

  const finalAnswer = pickText(finalEvent, ['text', 'answer', 'message', 'finalResponse'])
  const answer = finalAnswer || textParts.join('\n\n')
  const reason = finalEvent && finalEvent.reason && typeof finalEvent.reason.kind === 'string'
    ? finalEvent.reason.kind
    : null
  const errorMessage = errorEvent
    ? pickText(errorEvent, ['message', 'text', 'error']) || 'runner error'
    : null

  return { sessionId, answer, reason, errorMessage, sawFinal: Boolean(finalEvent), textParts }
}

function pickText(source, keys) {
  if (!source) return ''
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim()) return value
    if (value && typeof value === 'object' && typeof value.message === 'string') return value.message
  }
  return ''
}

export function buildArgs(install, options) {
  const args = [...install.argsPrefix, '--profile', 'headless']
  if (options.patch) args.push('--patch', options.patch)
  args.push('--permission-mode', options.permissionMode, '--approval-policy', options.approvalPolicy, '--json')
  if (options.sessionId) args.push('--session-id', options.sessionId)
  for (const dir of options.addDirs || []) args.push('--add-dir', dir)
  args.push('-')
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
    // best effort: the caller still gets a timeout result
  }
}

/**
 * @param install  launch spec from discover.mjs
 * @param options  { task, cwd, sessionId, permissionMode, approvalPolicy, addDirs, patch, timeoutMs, env, parentEnv }
 */
export function runHeadless(install, options) {
  return new Promise((resolve) => {
    const args = buildArgs(install, options)
    const startedAt = Date.now()
    const events = []
    let stdoutBuffer = ''
    let stderr = ''
    const includeStderr = Boolean(process.env.DSH_MCP_DEBUG)
    let timedOut = false
    let settled = false

    const child = spawn(install.command, args, {
      cwd: options.cwd || process.cwd(),
      env: buildChildEnv(options.parentEnv || process.env, install.env, options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const timer = options.timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true
        killTree(child)
      }, options.timeoutMs)
      : null

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk
      let index
      while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, index).trim()
        stdoutBuffer = stdoutBuffer.slice(index + 1)
        if (!line) continue
        try {
          events.push(JSON.parse(line))
        } catch {
          events.push({ type: 'raw', text: line })
        }
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (includeStderr) stderr = (stderr + chunk).slice(-STDERR_LIMIT)
    })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({
        ok: false,
        sessionId: null,
        answer: '',
        reason: 'spawn-failed',
        errorMessage: error.message,
        exitCode: null,
        timedOut: false,
        elapsedMs: Date.now() - startedAt,
        stderr: '',
        events: [],
      })
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (stdoutBuffer.trim()) {
        try {
          events.push(JSON.parse(stdoutBuffer.trim()))
        } catch {
          events.push({ type: 'raw', text: stdoutBuffer.trim() })
        }
      }
      const folded = foldEvents(events)
      const ok = !timedOut && code === 0 && folded.reason === 'completed'
      resolve({
        ok,
        sessionId: folded.sessionId,
        answer: folded.answer,
        reason: timedOut ? 'timeout' : folded.reason,
        errorMessage: folded.errorMessage,
        exitCode: code,
        timedOut,
        elapsedMs: Date.now() - startedAt,
        stderr: includeStderr ? trimStderr(stderr) : '',
        events,
      })
    })

    child.stdin.end(options.task)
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
