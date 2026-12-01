import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { buildAcpArgs, runAcp } from '../src/acp.mjs'

const fakeAcp = fileURLToPath(new URL('../fixtures/fake-acp.mjs', import.meta.url))

test('buildAcpArgs selects the DSH ACP profile', () => {
  const args = buildAcpArgs({
    argsPrefix: ['C:\\dsh\\resources\\app.asar\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'],
  })
  assert.deepEqual(args, [
    'C:\\dsh\\resources\\app.asar\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js',
    '--profile',
    'acp',
  ])
})

test('buildAcpArgs applies a configured patch overlay to the ACP profile', () => {
  const args = buildAcpArgs(
    { argsPrefix: ['dsh-bin.js'] },
    { patch: 'D:\\workspace\\tools\\provider.patch.yml' },
  )

  assert.deepEqual(args, [
    'dsh-bin.js',
    '--profile',
    'acp',
    '--patch',
    'D:\\workspace\\tools\\provider.patch.yml',
  ])
})

test('runAcp resumes a session, returns agent text, and closes it', async () => {
  const result = await runAcp(
    { command: process.execPath, argsPrefix: [fakeAcp], env: {} },
    {
      task: 'continue safely',
      cwd: process.cwd(),
      sessionId: 'session-test',
      timeoutMs: 3000,
      parentEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    },
  )

  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'session-test')
  assert.equal(result.answer, 'resumed:continue safely')
  assert.equal(result.reason, 'end_turn')
  assert.equal(result.errorMessage, null)
})

test('runAcp returns resume errors without leaking partial answers', async () => {
  const failingAcp = fileURLToPath(new URL('../fixtures/fake-acp.mjs', import.meta.url))
  const result = await runAcp(
    { command: process.execPath, argsPrefix: [failingAcp, '--fail-resume'], env: {} },
    {
      task: 'continue safely',
      cwd: process.cwd(),
      sessionId: 'session-test',
      timeoutMs: 3000,
      parentEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    },
  )

  assert.equal(result.ok, false)
  assert.match(result.errorMessage, /synthetic resume rejection/)
})

test('runAcp rejects permission requests when there is no approval UI', async () => {
  const result = await runAcp(
    { command: process.execPath, argsPrefix: [fakeAcp, '--ask-permission'], env: {} },
    {
      task: 'continue safely',
      cwd: process.cwd(),
      sessionId: 'session-test',
      timeoutMs: 3000,
      parentEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    },
  )

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'cancelled')
})

test('runAcp applies the overall task timeout while a prompt is running', async () => {
  const result = await runAcp(
    { command: process.execPath, argsPrefix: [fakeAcp, '--hang-prompt'], env: {} },
    {
      task: 'continue safely',
      cwd: process.cwd(),
      sessionId: 'session-test',
      timeoutMs: 150,
      parentEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    },
  )

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'timeout')
  assert.equal(result.timedOut, true)
})
