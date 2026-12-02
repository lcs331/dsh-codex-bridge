import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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

test('dsh_task routes by default to the only live DSH Desktop session', async () => {
  const previousHome = process.env.DSH_HOME
  const previousBin = process.env.DSH_MCP_DSH_BIN
  const previousExe = process.env.DSH_MCP_EXE
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  const host = createDesktopHostServer({
    agents: new Map([['session-visible', {
      session: { seq: 4 },
      followup: async (message) => {
        deliveries.push(message)
        host.observeEvent({ id: 'session-visible' }, { seq: 4, type: 'user/message', data: message })
        host.observeEvent({ id: 'session-visible' }, { seq: 5, type: 'assistant/message', data: { content: 'Visible UI result.' } })
        host.observeEvent({ id: 'session-visible' }, { seq: 6, type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
    }]]),
    home,
  })
  process.env.DSH_HOME = home
  process.env.DSH_MCP_DSH_BIN = fakeAcp
  process.env.DSH_MCP_EXE = process.execPath
  try {
    await host.start()
    const result = await callTool('dsh_task', { task: 'SYNTHETIC_DEFAULT_VISIBLE_TASK' })
    assert.equal(result.isError, false)
    assert.match(result.text, /DSH Desktop completed the request/)
    assert.match(result.text, /session-visible/)
    assert.match(result.text, /Visible UI result/)
    assert.equal(deliveries.length, 1)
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

test('dsh_task never falls back to headless when no visible UI session is available', async () => {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  process.env.DSH_HOME = home
  try {
    const result = await callTool('dsh_task', { task: 'SYNTHETIC_TASK_WITHOUT_DESKTOP_SESSION' })
    assert.equal(result.isError, true)
    assert.match(result.text, /Desktop companion is unavailable/i)
    assert.doesNotMatch(result.text, /DSH completed the task/)
  } finally {
    await rm(home, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('dsh_task requires an explicit session when multiple Desktop sessions are live', async () => {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  const agents = new Map(['session-one', 'session-two'].map((id) => [id, {
    followup: async (message) => deliveries.push(message),
  }]))
  const host = createDesktopHostServer({ agents, home })
  process.env.DSH_HOME = home
  try {
    await host.start()
    const result = await callTool('dsh_task', { task: 'SYNTHETIC_AMBIGUOUS_UI_TASK' })
    assert.equal(result.isError, true)
    assert.match(result.text, /multiple live DSH Desktop sessions/i)
    assert.match(result.text, /dsh_list_live_sessions/)
    assert.equal(deliveries.length, 0)
    const listed = await callTool('dsh_list_live_sessions', {})
    assert.equal(listed.isError, false)
    assert.deepEqual(JSON.parse(listed.text).map((item) => item.session_id), ['session-one', 'session-two'])
    assert.doesNotMatch(listed.text, /SYNTHETIC_AMBIGUOUS_UI_TASK/)
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('dsh_task workspace_id routes only to a live session registered in that workspace', async () => {
  const previousHome = process.env.DSH_HOME
  const previousBin = process.env.DSH_MCP_DSH_BIN
  const previousExe = process.env.DSH_MCP_EXE
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const alphaPath = join(home, 'projects', 'alpha')
  const betaPath = join(home, 'projects', 'beta')
  await Promise.all([mkdir(alphaPath, { recursive: true }), mkdir(betaPath, { recursive: true })])
  await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['workspace-alpha', 'workspace-beta'] },
    tables: { workspaces: {
      'workspace-alpha': { path: alphaPath, title: 'Alpha', sessionIds: ['session-alpha'] },
      'workspace-beta': { path: betaPath, title: 'Beta', sessionIds: ['session-beta'] },
    } },
  }))
  const deliveries = []
  let host
  const agents = new Map(['session-alpha', 'session-beta'].map((id) => [id, {
    session: { seq: 0 },
    followup: async (message) => {
      deliveries.push({ id, message })
      host.observeEvent({ id }, { seq: 1, type: 'user/message', data: message })
      host.observeEvent({ id }, { seq: 2, type: 'assistant/message', data: { content: `${id} report` } })
      host.observeEvent({ id }, { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } })
    },
  }]))
  host = createDesktopHostServer({ agents, home })
  process.env.DSH_HOME = home
  process.env.DSH_MCP_DSH_BIN = fakeAcp
  process.env.DSH_MCP_EXE = process.execPath
  try {
    await host.start()
    const result = await callTool('dsh_task', {
      task: 'SYNTHETIC_ALPHA_WORKSPACE_TASK',
      workspace_id: 'workspace-alpha',
    })
    assert.equal(result.isError, false)
    assert.match(result.text, /session-alpha/)
    assert.match(result.text, /session-alpha report/)
    assert.deepEqual(deliveries.map(({ id }) => id), ['session-alpha'])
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

test('Desktop-visible tasks reject headless-only permission and directory overrides', async () => {
  const result = await callTool('dsh_task', {
    task: 'SYNTHETIC_PERMISSION_OVERRIDE_TASK',
    permission_mode: 'read-only',
  })
  assert.equal(result.isError, true)
  assert.match(result.text, /inherit permissions and directories from the selected DSH session/)
})

test('headless work is available only when dsh_task explicitly requests it', async () => {
  const previousBin = process.env.DSH_MCP_DSH_BIN
  process.env.DSH_MCP_DSH_BIN = fileURLToPath(new URL('../fixtures/fake-dsh.mjs', import.meta.url))
  try {
    const result = await callTool('dsh_task', { task: 'SYNTHETIC_EXPLICIT_HEADLESS_TASK', transport: 'headless' })
    assert.equal(result.isError, false)
    assert.match(result.text, /DSH completed the task/)
  } finally {
    if (previousBin === undefined) delete process.env.DSH_MCP_DSH_BIN
    else process.env.DSH_MCP_DSH_BIN = previousBin
  }
})
