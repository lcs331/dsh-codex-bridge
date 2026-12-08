/**
 * Minimal MCP server over stdio: initialize, tools/list, tools/call, ping.
 * No dependencies, so `npx -y dsh-mcp` starts without an install step.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTransport } from './protocol.mjs'
import { codexThreadIdFromCallMeta } from './auto-wake.mjs'
import { TOOLS, callTool } from './tools.mjs'

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

function serverVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const manifest = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
    return manifest.version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const INSTRUCTIONS = [
  'This server connects you to the DeepSeek Harness (DSH) agent installed on this machine.',
  'Use dsh_task to hand one self-contained task to DSH and read its final answer back.',
  'DSH starts a fresh session each call: restate everything the task needs, including paths and constraints.',
  'Use the returned session id with dsh_continue for follow-ups in the same session.',
  'When automatic follow-up is authorized, set auto_resume=true for a long-running Desktop request. If the tool returns pending and explicitly confirms automatic resume is armed, tell the user the task was delegated and end the turn to await the completion prompt; do not keep the turn open with sleeps or repeated dsh_get_result polling.',
  'On a DSH completion prompt, call dsh_get_result once for that request id, then continue the original task within its authorized scope. A pending response alone does not prove that automatic resume is armed; if it could not be armed, explain the fallback and never claim an automatic reply is guaranteed.',
  'Call dsh_doctor when a delegation fails, before retrying.',
].join(' ')

export function createServer({ input = process.stdin, output = process.stdout, onIdle = null, callToolImpl = callTool } = {}) {
  const transport = createTransport(input, output)
  const version = serverVersion()
  const inFlight = new Set()
  let inputEnded = false

  const reply = (id, result) => transport.send({ jsonrpc: '2.0', id, result })
  const fail = (id, code, message) => transport.send({ jsonrpc: '2.0', id, error: { code, message } })

  function maybeIdle() {
    if (!inputEnded || inFlight.size) return
    if (onIdle) onIdle()
  }

  // A closed client stdin ends the session, but only after the work already
  // requested has settled: a caller may legitimately close stdin while a long
  // dsh_task is still running.
  input.on('end', () => {
    inputEnded = true
    maybeIdle()
  })
  input.on('close', () => {
    inputEnded = true
    maybeIdle()
  })

  async function handle(message) {
    const { id, method, params } = message

    // Notifications carry no id and never get a response.
    if (id === undefined || id === null) return

    switch (method) {
      case 'initialize': {
        const requested = params && params.protocolVersion
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0]
        reply(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'dsh-mcp', version },
          instructions: INSTRUCTIONS,
        })
        return
      }
      case 'ping':
        reply(id, {})
        return
      case 'tools/list':
        reply(id, { tools: TOOLS })
        return
      case 'tools/call': {
        const name = params && params.name
        const args = params && params.arguments
        if (typeof name !== 'string') {
          fail(id, -32602, 'tools/call requires a tool name')
          return
        }
        const context = { codexThreadId: codexThreadIdFromCallMeta(params?._meta) || codexThreadIdFromCallMeta(params) }
        const result = await callToolImpl(name, args, context)
        reply(id, { content: [{ type: 'text', text: result.text }], isError: Boolean(result.isError) })
        return
      }
      default:
        fail(id, -32601, `Method not found: ${method}`)
    }
  }

  transport.onMessage((message) => {
    if (!message || typeof message !== 'object') return
    const work = handle(message)
      .catch((error) => {
        const id = message.id
        if (id !== undefined && id !== null) {
          fail(id, -32603, error && error.message ? error.message : 'Internal error')
        }
      })
      .finally(() => {
        inFlight.delete(work)
        maybeIdle()
      })
    inFlight.add(work)
  })

  return transport
}

export function startServer() {
  if (process.env.DSH_MCP_DEBUG) {
    process.stderr.write('dsh-mcp: starting stdio server\n')
  }
  createServer({ onIdle: () => process.exit(0) })
  return new Promise(() => {
    // The transport keeps the process alive through stdin; nothing else to await.
  })
}
