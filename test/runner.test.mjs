import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { buildArgs, buildChildEnv, foldEvents, runHeadless } from '../src/runner.mjs'

const fakeDsh = fileURLToPath(new URL('../fixtures/fake-dsh.mjs', import.meta.url))

test('buildChildEnv forwards runtime and credential variables but drops unrelated secrets', () => {
  const env = buildChildEnv(
    {
      Path: 'C:\\Windows\\System32',
      USERPROFILE: 'C:\\Users\\test',
      DSH_HOME: 'C:\\Users\\test\\.dsh',
      DEEPSEEK_API_KEY: 'test-key',
      CLOUD_ACCESS_TOKEN: 'must-not-leak',
      DSH_MCP_DEBUG: '1',
    },
    { ELECTRON_RUN_AS_NODE: '1' },
  )

  assert.deepEqual(env, {
    Path: 'C:\\Windows\\System32',
    USERPROFILE: 'C:\\Users\\test',
    DSH_HOME: 'C:\\Users\\test\\.dsh',
    DEEPSEEK_API_KEY: 'test-key',
    ELECTRON_RUN_AS_NODE: '1',
  })
})

test('runHeadless hides stderr by default and includes it only in debug mode', async () => {
  const originalDebug = process.env.DSH_MCP_DEBUG
  const options = {
    task: 'test task',
    permissionMode: 'read-only',
    approvalPolicy: 'never',
    timeoutMs: 3000,
    parentEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DSH_TEST_SECRET: 'synthetic-only' },
  }
  try {
    delete process.env.DSH_MCP_DEBUG
    const normal = await runHeadless({ command: process.execPath, argsPrefix: [fakeDsh], env: {} }, options)
    assert.equal(normal.ok, true)
    assert.equal(normal.stderr, '')
    assert.match(normal.answer, /unrelated-env-present=false/)

    process.env.DSH_MCP_DEBUG = '1'
    const debug = await runHeadless({ command: process.execPath, argsPrefix: [fakeDsh], env: {} }, options)
    assert.equal(debug.ok, true)
    assert.match(debug.stderr, /diagnostic-marker/)
  } finally {
    if (originalDebug === undefined) delete process.env.DSH_MCP_DEBUG
    else process.env.DSH_MCP_DEBUG = originalDebug
  }
})

test('foldEvents prefers the final event answer and reason', () => {
  const folded = foldEvents([
    { type: 'session', sessionId: 'session-1' },
    { type: 'text', text: 'working' },
    { type: 'final', sessionId: 'session-1', text: 'done', reason: { kind: 'completed' } },
  ])
  assert.equal(folded.sessionId, 'session-1')
  assert.equal(folded.answer, 'done')
  assert.equal(folded.reason, 'completed')
  assert.equal(folded.errorMessage, null)
})

test('foldEvents falls back to accumulated text events', () => {
  const folded = foldEvents([
    { type: 'session', sessionId: 'session-2' },
    { type: 'text', text: 'part one' },
    { type: 'text', text: 'part two' },
  ])
  assert.equal(folded.answer, 'part one\n\npart two')
  assert.equal(folded.reason, null)
  assert.equal(folded.sawFinal, false)
})

test('foldEvents reports an error event without a final event', () => {
  const folded = foldEvents([
    { type: 'error', message: 'MISSING_CREDENTIAL: no API key' },
  ])
  assert.equal(folded.errorMessage, 'MISSING_CREDENTIAL: no API key')
  assert.equal(folded.sawFinal, false)
})

test('foldEvents tolerates unknown and malformed entries', () => {
  const folded = foldEvents([null, 42, { type: 'status' }, { type: 'raw', text: 'noise' }])
  assert.equal(folded.answer, '')
  assert.equal(folded.sessionId, null)
})

test('buildArgs places launcher flags before the task marker', () => {
  const install = { argsPrefix: ['C:\\dsh\\resources\\app.asar\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'] }
  const args = buildArgs(install, {
    sessionId: 'session-9',
    permissionMode: 'read-only',
    approvalPolicy: 'never',
    addDirs: ['C:\\repo\\.git'],
  })
  assert.deepEqual(args, [
    install.argsPrefix[0],
    '--profile', 'headless',
    '--permission-mode', 'read-only',
    '--approval-policy', 'never',
    '--json',
    '--session-id', 'session-9',
    '--add-dir', 'C:\\repo\\.git',
    '-',
  ])
})

test('buildArgs injects a patch overlay right after the profile', () => {
  const args = buildArgs({ argsPrefix: [] }, {
    patch: 'D:\\bridge\\overlay.yml',
    permissionMode: 'workspace-write',
    approvalPolicy: 'never',
  })
  assert.deepEqual(args.slice(0, 4), ['--profile', 'headless', '--patch', 'D:\\bridge\\overlay.yml'])
})
