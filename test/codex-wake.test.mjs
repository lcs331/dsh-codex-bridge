import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexThreadIdFromMeta, codexQueueMessage, queueCodexWake } from '../src/codex-wake.mjs'
import { scheduleCodexWakeOnCompletion } from '../src/auto-wake.mjs'

const threadId = '8fbade06-a5ab-4dbd-bb9b-d9eb7b5a5ef4'

test('reads only a valid originating Codex thread id from MCP host metadata', () => {
  assert.equal(codexThreadIdFromMeta({ threadId }), threadId)
  assert.equal(codexThreadIdFromMeta({ threadId: 'not-a-thread' }), undefined)
  assert.equal(codexThreadIdFromMeta({ thread_id: threadId }), undefined)
  assert.equal(codexThreadIdFromMeta(null), undefined)
})

test('Codex wake message contains a request id, not the DSH report', () => {
  const message = codexQueueMessage('request-123')
  assert.match(message, /dsh_get_result/)
  assert.match(message, /request-123/)
  assert.doesNotMatch(message, /private report text/i)
  assert.equal(codexQueueMessage('bad request id'), null)
})

test('queues a resume message in the originating thread without forwarding unrelated secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-wake-test-'))
  const binary = join(root, 'codex.exe')
  await writeFile(binary, 'synthetic executable marker')
  const env = {
    DSH_MCP_CODEX_BIN: binary,
    PATH: root,
    CODEX_HOME: join(root, 'codex-home'),
    DEEPSEEK_API_KEY: 'synthetic-secret-must-not-forward',
  }
  let invocation
  const spawnImpl = (file, args, options) => {
    invocation = { file, args, options }
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => {}
    setImmediate(() => child.emit('close', 0))
    return child
  }

  try {
    const result = await queueCodexWake({ threadId, requestId: 'request-123', env, spawnImpl })
    assert.equal(result.ok, true)
    assert.equal(invocation.file, binary)
    assert.deepEqual(invocation.args.slice(0, 4), ['queue', '--thread', threadId, '--message'])
    assert.match(invocation.args[4], /request-123/)
    assert.equal(invocation.args[5], '--resume')
    assert.equal(invocation.options.env.CODEX_HOME, env.CODEX_HOME)
    assert.equal('DEEPSEEK_API_KEY' in invocation.options.env, false)
    assert.deepEqual(invocation.options.stdio, ['ignore', 'pipe', 'pipe'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('completion events queue exactly one Codex wake for an eligible request', async () => {
  let resolveResult
  const waitForResult = () => new Promise((resolve) => { resolveResult = resolve })
  const queued = []
  const options = {
    enabled: true,
    requestId: 'synthetic-wake-dedupe-test',
    threadId,
    waitForResult,
    queueWake: async (args) => queued.push(args),
    canQueue: () => true,
  }
  assert.equal(scheduleCodexWakeOnCompletion(options), true)
  assert.equal(scheduleCodexWakeOnCompletion(options), false)
  assert.equal(queued.length, 0)
  resolveResult({ request_id: options.requestId, status: 'completed' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(queued, [{ threadId, requestId: options.requestId }])
})

test('auto resume stays off unless explicitly enabled', () => {
  let watched = false
  const common = {
    requestId: 'request-default-off',
    threadId,
    waitForResult: () => { watched = true; return Promise.resolve({ status: 'completed' }) },
    canQueue: () => true,
  }
  assert.equal(scheduleCodexWakeOnCompletion(common), false)
  assert.equal(scheduleCodexWakeOnCompletion({ ...common, enabled: false }), false)
  assert.equal(scheduleCodexWakeOnCompletion({ ...common, enabled: 'true' }), false)
  assert.equal(watched, false)
})

test('does not watch or queue Codex work without the originating thread id or CLI', () => {
  let watched = false
  assert.equal(scheduleCodexWakeOnCompletion({
    enabled: true,
    requestId: 'request-456',
    threadId,
    waitForResult: () => { watched = true; return Promise.resolve({ status: 'completed' }) },
    canQueue: () => false,
  }), false)
  assert.equal(watched, false)

  assert.equal(scheduleCodexWakeOnCompletion({
    enabled: true,
    requestId: 'request-789',
    waitForResult: () => { watched = true; return Promise.resolve({ status: 'completed' }) },
    canQueue: () => true,
  }), false)
  assert.equal(watched, false)
})
