/**
 * MCP tool surface: delegate one task to the local DSH agent, continue a DSH
 * session, and explain the local installation when something is missing.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { runAcp } from './acp.mjs'
import { DesktopBridgeError, getDesktopRequestResult, sendToDesktopSession } from './desktop-bridge.mjs'
import { defaultDshHome, discoverInstall, DiscoveryError } from './discover.mjs'
import { runHeadless } from './runner.mjs'
import { listDshSessions, listDshWorkspaces, resolveDshWorkspace, validateDshSession } from './workspaces.mjs'

const DEFAULT_TIMEOUT_SEC = 900
const MIN_TIMEOUT_SEC = 30
const MAX_TIMEOUT_SEC = 3600

const PERMISSION_MODES = ['read-only', 'workspace-write', 'danger-full-access', 'auto', 'plan']
const SESSION_TRANSPORTS = ['auto', 'desktop', 'acp']

const TASK_PROPERTIES = {
  task: {
    type: 'string',
    description:
      'The complete task for the DSH agent. Write it as a self-contained instruction: DSH starts a fresh ' +
      'session with no knowledge of this conversation, so include the goal, the constraints, and what a ' +
      'finished result looks like.',
  },
  cwd: {
    type: 'string',
    description:
      'Absolute working directory for the DSH session. Relative paths resolve against this MCP server\'s ' +
      'own working directory. Omit to use the directory Codex launched the server in.',
  },
  workspace_id: {
    type: 'string',
    description:
      'ID returned by dsh_list_workspaces. When supplied, the registered DSH workspace path is used as cwd.',
  },
  permission_mode: {
    type: 'string',
    enum: PERMISSION_MODES,
    description:
      'Permission preset for the DSH session. Default "workspace-write": DSH may edit files inside the ' +
      'working directory but not outside it. Use "read-only" for pure research. Existing-session ACP resumes ' +
      'keep the permission settings already stored in DSH and cannot change them.',
  },
  add_dirs: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Extra absolute directories granted to DSH under workspace-write, for example a shared .git ' +
      'directory. Each entry is an explicit grant, so list only what the task needs. Existing-session ACP ' +
      'resumes keep the directories already stored in DSH.',
  },
  timeout_sec: {
    type: 'number',
    description: `Wall-clock limit for this task in seconds (${MIN_TIMEOUT_SEC}-${MAX_TIMEOUT_SEC}, default ${DEFAULT_TIMEOUT_SEC}).`,
  },
}

export const TOOLS = [
  {
    name: 'dsh_list_workspaces',
    description:
      'List the project workspaces registered by DSH, including each workspace id, folder path, and session count. ' +
      'Use a returned workspace_id with dsh_task to start work in that folder or with dsh_list_sessions to choose a session.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'dsh_list_sessions',
    description:
      'List session ids and saved titles registered under one DSH workspace. This returns title metadata only, never conversation contents. ' +
      'Use the selected session_id together with the same workspace_id in dsh_continue.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string', description: 'Workspace id returned by dsh_list_workspaces.' },
      },
      required: ['workspace_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_task',
    description:
      'Delegate one task to the DeepSeek Harness (DSH) agent installed on this machine and return its final ' +
      'answer. DSH runs as a separate coding agent with its own tools, model route, workspace, and sandbox; ' +
      'this call blocks until it finishes. Use it to offload research, a scoped implementation, a test run, or ' +
      'a second opinion, and to reach tools or skills that exist only in DSH. Each call opens a fresh DSH ' +
      'session unless session_id is supplied; call dsh_continue to keep working in the same session. ' +
      'Call dsh_list_workspaces first to choose a registered project folder.',
    inputSchema: {
      type: 'object',
      properties: {
        ...TASK_PROPERTIES,
        session_id: {
          type: 'string',
          description: 'Continue this existing DSH session instead of starting a new one (same as dsh_continue).',
        },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_continue',
    description:
      'Continue an existing DSH session with another instruction. The session keeps its conversation, working ' +
      'directory, and file changes from earlier calls. Default transport "auto" sends only through the DSH Desktop ' +
      'companion, so the message appears in the UI. If the companion or target session is unavailable, it stops ' +
      'without trying ACP. Set transport to "acp" only when you know the session is closed in DSH Desktop; set ' +
      '"desktop" to require visible delivery. Desktop reports can be read with dsh_get_result if the wait limit expires. Resume ' +
      'requires the same working directory the session recorded. Select a project session with dsh_list_sessions ' +
      'and pass the matching workspace_id and session_id. ACP permission requests are rejected because this tool ' +
      'has no interactive approval UI; saved permissions remain in effect.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session id returned by an earlier dsh_task or dsh_continue call.',
        },
        transport: {
          type: 'string',
          enum: SESSION_TRANSPORTS,
          description:
            'Session routing: auto (default; use the Desktop companion and never fall back to ACP), desktop (require visible delivery), ' +
            'or acp (explicitly resume through ACP; use only after closing the session in DSH Desktop).',
        },
        ...TASK_PROPERTIES,
      },
      required: ['session_id', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_get_result',
    description:
      'Read the latest status and completion report for a request sent to an open DSH Desktop session. ' +
      'Use the request_id returned by dsh_continue when its polling period expires. Results are stored locally and expire after 30 minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Request id returned by dsh_continue.' },
      },
      required: ['request_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_doctor',
    description:
      'Diagnose the local DeepSeek Harness installation used by this MCP server: which dsh entry was found, ' +
      'the DSH home, and whether a model credential is reachable. Call it when a delegation fails or before ' +
      'the first delegation on a new machine.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

function clampTimeout(value) {
  const fallback = Number(process.env.DSH_MCP_TIMEOUT_SEC) > 0
    ? Number(process.env.DSH_MCP_TIMEOUT_SEC)
    : DEFAULT_TIMEOUT_SEC
  const raw = Number.isFinite(value) ? Number(value) : fallback
  return Math.min(MAX_TIMEOUT_SEC, Math.max(MIN_TIMEOUT_SEC, Math.round(raw)))
}

function describeInstall(install) {
  const label = install.kind === 'desktop'
    ? `DSH Desktop (${install.command})`
    : `dsh CLI (${install.command})`
  return `${label}${install.description ? ` — ${install.description}` : ''}`
}

function formatResult(result, install) {
  const seconds = (result.elapsedMs / 1000).toFixed(1)
  const lines = []

  if (result.desktopAccepted) {
    lines.push(result.reportStatus === 'completed'
      ? 'DSH Desktop completed the request.'
      : result.reportStatus === 'still processing'
        ? 'DSH Desktop accepted the request but it is still processing.'
        : 'DSH Desktop request status: ' + (result.reportStatus || 'unknown') + '.')
    if (result.sessionId) lines.push('session: ' + result.sessionId)
    if (result.requestId) lines.push('request: ' + result.requestId)
    if (result.reportError) lines.push('report status: ' + result.reportError)
    if (result.reportTruncated) lines.push('The returned report was truncated at 64 KiB.')
    if (result.answer) lines.push('', result.answer)
    return { text: lines.join('\n'), isError: Boolean(result.reportStatus && !['completed', 'still processing'].includes(result.reportStatus)) }
  }

  if (result.ok) {
    if (result.desktopAccepted) {
      lines.push(`DSH Desktop accepted the message in the active session (${seconds}s).`)
      if (result.sessionId) lines.push(`session: ${result.sessionId}`)
      lines.push('', result.answer)
      return { text: lines.join('\n'), isError: false }
    }
    lines.push(`DSH completed the task in ${seconds}s.`)
    if (result.sessionId) lines.push(`session: ${result.sessionId}`)
    lines.push('', result.answer.trim() || '(DSH finished without a text answer)')
    return { text: lines.join('\n'), isError: false }
  }

  lines.push(`DSH did not complete the task (${result.timedOut ? 'timeout' : (result.reason || 'failed')}) after ${seconds}s.`)
  if (result.sessionId) lines.push(`session: ${result.sessionId}`)
  if (result.exitCode !== null && result.exitCode !== undefined) lines.push(`exit code: ${result.exitCode}`)
  if (result.answer && result.answer.trim()) lines.push('', 'partial answer:', result.answer.trim())
  if (result.errorMessage) lines.push('', `error: ${result.errorMessage}`)
  if (result.errorMessage && /already owned by an active write handle/i.test(result.errorMessage)) {
    lines.push(
      '',
      'This session is still owned by DSH Desktop. For a message visible in the UI, use the default Desktop transport. ' +
        'For ACP continuation, close the session in DSH Desktop and retry with transport="acp".',
    )
  }
  if (result.stderr) lines.push('', 'diagnostics:', indent(result.stderr))
  lines.push('', `Installation: ${describeInstall(install)}`)
  if (result.timedOut) {
    lines.push(
      'The task hit the time limit and was stopped. Files DSH already changed are not rolled back. ' +
      'Resume the same session with a narrower instruction, or raise timeout_sec.',
    )
  }
  return { text: lines.join('\n'), isError: true }
}

async function waitForDesktopReport({ requestId, timeoutMs, home }) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const result = await getDesktopRequestResult({ requestId, home })
    if (!['queued', 'running'].includes(result.status)) return result
    if (Date.now() >= deadline) return result
    await new Promise((resolve) => setTimeout(resolve, Math.min(750, deadline - Date.now())))
  }
}

function indent(value) {
  return String(value)
    .split(/\r?\n/)
    .slice(-20)
    .map((line) => `  ${line}`)
    .join('\n')
}

function createQueue(limit) {
  let active = 0
  const waiting = []
  return {
    async run(fn) {
      if (active >= limit) await new Promise((resolve) => waiting.push(resolve))
      active += 1
      try {
        return await fn()
      } finally {
        active -= 1
        const next = waiting.shift()
        if (next) next()
      }
    },
  }
}

const maxConcurrency = Math.max(1, Number(process.env.DSH_MCP_MAX_CONCURRENCY) || 2)
const queue = createQueue(maxConcurrency)

function doctorReport() {
  const lines = []
  const add = (...items) => lines.push(...items)
  add('# dsh-mcp doctor', '')
  add(`node: ${process.version} (${process.platform}/${process.arch})`)
  add(`cwd: ${process.cwd()}`)

  const home = defaultDshHome()
  const envFile = join(home, '.env')
  add(`DSH_HOME: ${home}${existsSync(home) ? '' : ' (missing)'}`)
  add(`DSH_HOME/.env: ${existsSync(envFile) ? 'present' : 'absent'}`)

  const keys = ['DEEPSEEK_API_KEY', 'OPENCODE_GO_API_KEY']
  add('credential env:')
  for (const key of keys) {
    const value = process.env[key]
    add(`  ${key}: ${value && value.trim() ? `set (${value.trim().length} chars)` : 'not set'}`)
  }

  try {
    const install = discoverInstall()
    add('', 'installation: OK')
    add(`  kind: ${install.kind}`)
    add(`  command: ${install.command}`)
    if (install.argsPrefix.length) add(`  entry: ${install.argsPrefix.join(' ')}`)
    if (install.asar) add(`  asar: ${install.asar}`)
    if (install.alternatives && install.alternatives.length) {
      add(`  other installations found: ${install.alternatives.length}`)
      for (const alt of install.alternatives) add(`    - ${alt.appRoot || alt.command}`)
    }
  } catch (error) {
    add('', 'installation: NOT FOUND')
    add(`  ${error.message}`)
    if (error instanceof DiscoveryError && error.searches.length) {
      add('  searched:')
      for (const search of error.searches) add(`    - ${search}`)
    }
    add('', 'Fix: install DSH Desktop or `npm install -g @deepseek-ai/dsh`, or set DSH_MCP_DSH_BIN.')
    return lines.join('\n')
  }

  if (!process.env.DEEPSEEK_API_KEY && !process.env.OPENCODE_GO_API_KEY && !existsSync(envFile)) {
    add(
      '',
      'Heads up: no DeepSeek API key was found in the environment or DSH_HOME/.env. The headless profile ' +
        'disables DSH\'s credential store, so keys saved in the DSH Desktop UI are not used by a headless run. ' +
        'Set DEEPSEEK_API_KEY in the environment that launches Codex so it is available to this server. ' +
        'Avoid copying secrets out of DSH Desktop credential files.',
    )
  }
  return lines.join('\n')
}

async function runDelegation(args, forcedSessionId) {
  const sessionId = forcedSessionId || (typeof args.session_id === 'string' ? args.session_id.trim() : '')
  if (!args.task || typeof args.task !== 'string' || !args.task.trim()) {
    return { text: 'dsh-mcp: "task" must be a non-empty string.', isError: true }
  }
  if (!forcedSessionId && args.session_id !== undefined && !sessionId) {
    return { text: 'dsh-mcp: "session_id" was provided but is empty.', isError: true }
  }
  if (args.transport !== undefined && !SESSION_TRANSPORTS.includes(args.transport)) {
    return { text: 'dsh-mcp: "transport" must be one of: ' + SESSION_TRANSPORTS.join(', ') + '.', isError: true }
  }
  if (!sessionId && args.transport !== undefined) {
    return { text: 'dsh-mcp: "transport" applies only when continuing an existing session.', isError: true }
  }

  const addDirs = Array.isArray(args.add_dirs)
    ? args.add_dirs.filter((dir) => typeof dir === 'string' && dir.trim())
    : []
  if (sessionId && (args.permission_mode !== undefined || addDirs.length)) {
    return {
      text:
        'dsh-mcp: existing-session ACP resume preserves the permissions and directories already stored by DSH; ' +
        'permission_mode and add_dirs cannot be changed during resume. Omit them or update the session in DSH first.',
      isError: true,
    }
  }

  let cwd = args.cwd
  if (args.workspace_id !== undefined) {
    try {
      const workspace = resolveDshWorkspace(args.workspace_id, args.cwd)
      cwd = workspace.cwd
      if (sessionId) validateDshSession(workspace.workspaceId, sessionId)
    } catch (error) {
      return { text: `dsh-mcp: ${error.message}`, isError: true }
    }
  }

  let install
  try {
    install = discoverInstall()
  } catch (error) {
    return {
      text:
        `dsh-mcp: ${error.message}\n\nRun dsh_doctor for the full search report.\n` +
        (error.searches && error.searches.length ? `Searched:\n${error.searches.map((s) => `  - ${s}`).join('\n')}` : ''),
      isError: true,
    }
  }

  const options = {
    task: args.task,
    cwd,
    sessionId: sessionId || undefined,
    permissionMode: PERMISSION_MODES.includes(args.permission_mode) ? args.permission_mode : 'workspace-write',
    approvalPolicy: 'never',
    addDirs,
    patch: process.env.DSH_MCP_PATCH || undefined,
    timeoutMs: clampTimeout(args.timeout_sec) * 1000,
  }

  const result = await queue.run(async () => {
    if (!sessionId) return runHeadless(install, options)
    const transport = args.transport || 'auto'
    if (transport === 'acp') return runAcp(install, options)
    let delivery
    try {
      delivery = await sendToDesktopSession({ sessionId, message: options.task })
    } catch (error) {
      if (!(error instanceof DesktopBridgeError)) throw error
      return {
        ok: false,
        sessionId,
        reason: error.code,
        errorMessage: error.message,
        exitCode: null,
        timedOut: false,
        elapsedMs: 0,
      }
    }
    if (delivery?.accepted) {
      let report
      try {
        report = await waitForDesktopReport({ requestId: delivery.requestId, timeoutMs: options.timeoutMs })
      } catch (error) {
        return { ok: false, sessionId, reason: error.code || 'desktop_report_unavailable', errorMessage: error.message, exitCode: null, timedOut: false, elapsedMs: 0 }
      }
      const pending = ['queued', 'running'].includes(report.status)
      return {
        ok: report.status === 'completed' || pending,
        desktopAccepted: true,
        requestId: delivery.requestId,
        sessionId,
        reportStatus: pending ? 'still processing' : report.status,
        reportError: report.error || (pending ? 'Use dsh_get_result with this request id to retrieve the eventual report.' : undefined),
        reportTruncated: report.truncated === true,
        answer: report.answer || (pending
          ? 'DSH has not finished yet. Use dsh_get_result with this request id to retrieve its eventual report.'
          : report.status === 'completed' ? '(DSH finished without a text report)' : '(No reliable completion report is available.)'),
        exitCode: report.status === 'completed' ? 0 : null,
        timedOut: pending,
        elapsedMs: 0,
      }
      /* legacy queued-only response retained below for source history */
      return {
        ok: true,
        desktopAccepted: true,
        sessionId,
        answer: `Request ${delivery.requestId} was queued as a user message in the open DSH Desktop conversation.`,
        exitCode: 0,
        timedOut: false,
        elapsedMs: 0,
      }
    }
    if (!delivery) {
      return {
        ok: false,
        sessionId,
        reason: 'desktop_bridge_unavailable',
        errorMessage:
          'The DSH Desktop companion is unavailable. ACP fallback was not attempted because the session may still be open and locked in the UI. ' +
          'Enable the desktop-host companion and restart DSH Desktop, or set transport="acp" only after closing this session in DSH Desktop.',
        exitCode: null,
        timedOut: false,
        elapsedMs: 0,
      }
    }
    return {
      ok: false,
      sessionId,
      reason: 'session_not_live',
      errorMessage: 'The session is not open in DSH Desktop, so visible delivery is unavailable. If it is closed in the UI, retry with transport="acp" to resume through ACP.',
      exitCode: null,
      timedOut: false,
      elapsedMs: 0,
    }
  })
  return formatResult(result, install)
}

export async function callTool(name, args) {
  const input = args && typeof args === 'object' ? args : {}
  try {
    switch (name) {
      case 'dsh_task':
        return await runDelegation(input, null)
      case 'dsh_continue':
        if (!input.session_id || typeof input.session_id !== 'string') {
          return { text: 'dsh-mcp: "session_id" is required for dsh_continue.', isError: true }
        }
        return await runDelegation(input, input.session_id.trim())
      case 'dsh_doctor':
        return { text: doctorReport(), isError: false }
      case 'dsh_get_result': {
        if (typeof input.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.request_id)) {
          return { text: 'dsh-mcp: a valid "request_id" is required for dsh_get_result.', isError: true }
        }
        const result = await getDesktopRequestResult({ requestId: input.request_id })
        const lines = ['DSH Desktop request status: ' + result.status, 'request: ' + result.request_id]
        if (result.error) lines.push('error: ' + result.error)
        if (result.truncated) lines.push('The returned report was truncated at 64 KiB.')
        if (result.answer) lines.push('', result.answer)
        return { text: lines.join('\n'), isError: !['completed', 'queued', 'running'].includes(result.status) }
      }
      case 'dsh_list_workspaces': {
        const workspaces = listDshWorkspaces()
        return { text: JSON.stringify(workspaces, null, 2), isError: false }
      }
      case 'dsh_list_sessions': {
        const sessions = listDshSessions(input.workspace_id)
        return { text: JSON.stringify(sessions, null, 2), isError: false }
      }
      default:
        return { text: `dsh-mcp: unknown tool "${name}".`, isError: true }
    }
  } catch (error) {
    return { text: `dsh-mcp: ${error && error.stack ? error.stack : String(error)}`, isError: true }
  }
}
