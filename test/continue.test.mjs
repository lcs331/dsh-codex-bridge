import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { callTool } from '../src/tools.mjs'
import { createDesktopHostServer } from '../desktop-host/src/index.mjs'

const fakeAcp = fileURLToPath(new URL('../fixtures/fake-acp.mjs', import.meta.url))

test('dsh_continue does not fall back to ACP when the Desktop bridge is unavailable', async () => {
  const previousHome = process.env.DSH_HOME
  const previousBin = process.env.DSH_MCP_DSH_BIN
  const previousExe = process.env.DSH_MCP_EXE
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  process.env.DSH_HOME = home
  process.env.DSH_MCP_DSH_BIN = fakeAcp
  process.env.DSH_MCP_EXE = process.execPath
  try {
    const result = await callTool('dsh_continue', {
      session_id: 'session-test',
      task: 'continue safely',
      cwd: process.cwd(),
    })
    assert.equal(result.isError, true)
    assert.match(result.text, /companion is unavailable/i)
    assert.match(result.text, /ACP fallback was not attempted/i)

    const explicitAcp = await callTool('dsh_continue', {
      session_id: 'session-test',
      task: 'continue safely',
      cwd: process.cwd(),
      transport: 'acp',
    })
    assert.equal(explicitAcp.isError, false)
    assert.match(explicitAcp.text, /resumed:continue safely/)
  } finally {
    await rm(home, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousBin === undefined) delete process.env.DSH_MCP_DSH_BIN
    else process.env.DSH_MCP_DSH_BIN = previousBin
    if (previousExe === undefined) delete process.env.DSH_MCP_EXE
    else process.env.DSH_MCP_EXE = previousExe
  }
})

test('dsh_continue does not use ACP automatically when the companion confirms the session is not live', async () => {
  const previousHome = process.env.DSH_HOME
  const previousBin = process.env.DSH_MCP_DSH_BIN
  const previousExe = process.env.DSH_MCP_EXE
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const host = createDesktopHostServer({ agents: { get: () => undefined }, home })
  process.env.DSH_HOME = home
  process.env.DSH_MCP_DSH_BIN = fakeAcp
  process.env.DSH_MCP_EXE = process.execPath
  try {
    await host.start()
    const result = await callTool('dsh_continue', {
      session_id: 'session-closed',
      task: 'continue safely',
      cwd: process.cwd(),
    })
    assert.equal(result.isError, true)
    assert.match(result.text, /session is not open/i)
    assert.match(result.text, /transport="acp"/)

    const explicitAcp = await callTool('dsh_continue', {
      session_id: 'session-closed',
      task: 'continue safely',
      cwd: process.cwd(),
      transport: 'acp',
    })
    assert.equal(explicitAcp.isError, false)
    assert.match(explicitAcp.text, /resumed:continue safely/)
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousBin === undefined) delete process.env.DSH_MCP_DSH_BIN
    else process.env.DSH_MCP_DSH_BIN = previousBin
    if (previousExe === undefined) delete process.env.DSH_MCP_EXE
    else process.env.DSH_MCP_EXE = previousExe
  }
})

test('dsh_continue routes an open Desktop session through the in-process bridge', async () => {
  const previousHome = process.env.DSH_HOME
  const previousBin = process.env.DSH_MCP_DSH_BIN
  const previousExe = process.env.DSH_MCP_EXE
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  let host
  host = createDesktopHostServer({
    agents: {
      get: (id) => id === 'session-open'
        ? {
            followup: async (message) => {
              deliveries.push(message)
              host.observeEvent({ id }, { type: 'user/message', data: message })
              host.observeEvent({ id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Synthetic DSH completion report.' }] } } })
              host.observeEvent({ id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
            },
          }
        : undefined,
    },
    home,
  })
  process.env.DSH_HOME = home
  process.env.DSH_MCP_DSH_BIN = fakeAcp
  process.env.DSH_MCP_EXE = process.execPath
  try {
    await host.start()
    const result = await callTool('dsh_continue', {
      session_id: 'session-open',
      task: 'SYNTHETIC_OPEN_UI_TEST_20261201',
    })
    assert.equal(result.isError, false)
    assert.match(result.text, /completed the request/)
    assert.match(result.text, /Synthetic DSH completion report/)
    assert.match(result.text, /session-open/)
    assert.equal(deliveries.length, 1)
    assert.match(deliveries[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    assert.deepEqual({ ...deliveries[0], id: undefined }, {
      id: undefined,
      role: 'user',
      content: [{ type: 'text', text: 'SYNTHETIC_OPEN_UI_TEST_20261201' }],
      source: { kind: 'user' },
    })
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousBin === undefined) delete process.env.DSH_MCP_DSH_BIN
    else process.env.DSH_MCP_DSH_BIN = previousBin
    if (previousExe === undefined) delete process.env.DSH_MCP_EXE
    else process.env.DSH_MCP_EXE = previousExe
  }
})

test('dsh_continue refuses permission overrides it cannot apply to a saved session', async () => {
  const result = await callTool('dsh_continue', {
    session_id: 'session-test',
    task: 'continue safely',
    permission_mode: 'read-only',
  })
  assert.equal(result.isError, true)
  assert.match(result.text, /cannot be changed during resume/)
})
