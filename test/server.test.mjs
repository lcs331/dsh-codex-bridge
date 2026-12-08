import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from '../src/main.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const entry = join(here, '..', 'bin', 'dsh-mcp.mjs')

/** Spawn the server and drive it over the same stdio contract a client uses. */
function openServer() {
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  let buffer = ''
  let nextId = 1

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      const message = JSON.parse(line)
      const resolve = pending.get(message.id)
      if (resolve) {
        pending.delete(message.id)
        resolve(message)
      }
    }
  })

  return {
    request(method, params) {
      const id = nextId++
      const payload = { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }
      child.stdin.write(`${JSON.stringify(payload)}\n`)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 30_000)
        pending.set(id, (message) => {
          clearTimeout(timer)
          resolve(message)
        })
      })
    },
    close() {
      child.kill()
    },
  }
}

test('server answers initialize, lists tools, and runs dsh_doctor', async (t) => {
  const server = openServer()
  t.after(() => server.close())

  const init = await server.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0.0.0' },
  })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.equal(init.result.serverInfo.name, 'dsh-mcp')
  assert.ok(init.result.capabilities.tools)

  const ping = await server.request('ping')
  assert.deepEqual(ping.result, {})

  const list = await server.request('tools/list')
  const names = list.result.tools.map((tool) => tool.name)
  assert.deepEqual(names, ['dsh_list_workspaces', 'dsh_list_sessions', 'dsh_list_live_sessions', 'dsh_task', 'dsh_continue', 'dsh_get_result', 'dsh_doctor'])
  for (const tool of list.result.tools) {
    assert.equal(tool.inputSchema.type, 'object')
    assert.ok(tool.description.length > 40)
  }
  const continuation = list.result.tools.find((tool) => tool.name === 'dsh_continue')
  assert.deepEqual(continuation.inputSchema.properties.transport.enum, ['auto', 'desktop', 'acp'])
  const task = list.result.tools.find((tool) => tool.name === 'dsh_task')
  assert.deepEqual(task.inputSchema.properties.transport.enum, ['desktop', 'headless'])
  assert.equal(task.inputSchema.properties.auto_resume.type, 'boolean')
  assert.match(task.inputSchema.properties.auto_resume.description, /off by default/i)
  assert.equal(continuation.inputSchema.properties.auto_resume.type, 'boolean')
  assert.match(continuation.inputSchema.properties.auto_resume.description, /off by default/i)
  assert.match(task.description, /never silently starts a headless agent/i)

  const doctor = await server.request('tools/call', { name: 'dsh_doctor', arguments: {} })
  const text = doctor.result.content[0].text
  assert.match(text, /dsh-mcp doctor/)
  assert.match(text, /installation:/)
  assert.equal(doctor.result.isError, false)
})

test('server rejects an unknown method without dying', async (t) => {
  const server = openServer()
  t.after(() => server.close())

  const unknown = await server.request('does/not/exist')
  assert.equal(unknown.error.code, -32601)

  const ping = await server.request('ping')
  assert.deepEqual(ping.result, {})
})

test('server reports an empty task as a tool error', async (t) => {
  const server = openServer()
  t.after(() => server.close())

  const result = await server.request('tools/call', { name: 'dsh_task', arguments: { task: '   ' } })
  assert.equal(result.result.isError, true)
  assert.match(result.result.content[0].text, /non-empty/)
})

test('server rejects a non-boolean auto_resume before any DSH delivery', async (t) => {
  const server = openServer()
  t.after(() => server.close())

  const result = await server.request('tools/call', {
    name: 'dsh_task',
    arguments: { task: 'synthetic task', auto_resume: 'true' },
  })
  assert.equal(result.result.isError, true)
  assert.match(result.result.content[0].text, /auto_resume.*boolean/)
})

test('server passes only the originating Codex thread id to tool context', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const threadId = '8fbade06-a5ab-4dbd-bb9b-d9eb7b5a5ef4'
  let captured
  const response = new Promise((resolve) => {
    let buffer = ''
    output.setEncoding('utf8')
    output.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline >= 0) resolve(JSON.parse(buffer.slice(0, newline)))
    })
  })
  createServer({
    input,
    output,
    callToolImpl: async (_name, _args, context) => {
      captured = context
      return { text: 'synthetic result', isError: false }
    },
  })
  input.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dsh_continue', arguments: {}, _meta: { threadId } },
  })}\n`)
  const result = await response
  assert.equal(result.result.content[0].text, 'synthetic result')
  assert.deepEqual(captured, { codexThreadId: threadId })
})
