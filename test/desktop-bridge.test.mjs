import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDesktopHostServer } from '../desktop-host/src/index.mjs'
import { getDesktopRequestResult, listDesktopSessions, sendToDesktopSession, waitForDesktopRequestEvent } from '../src/desktop-bridge.mjs'

test('desktop bridge delivers a user message to the active DSH agent and deduplicates retries', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  const agents = {
    get(sessionId) {
      return sessionId === 'session-test'
        ? { async followup(message) { deliveries.push(message) } }
        : undefined
    },
  }
  const host = createDesktopHostServer({ agents, home })
  try {
    const stateFile = await host.start()
    const state = JSON.parse(await readFile(stateFile, 'utf8'))
    assert.equal(state.host, '127.0.0.1')
    assert.ok(state.token.length >= 40)

    const first = await sendToDesktopSession({
      sessionId: 'session-test',
      message: 'SYNTHETIC_UI_ROUTE_CHECK_20261201',
      requestId: 'test-request-1',
      home,
    })
    const retry = await sendToDesktopSession({
      sessionId: 'session-test',
      message: 'SYNTHETIC_UI_ROUTE_CHECK_20261201',
      requestId: 'test-request-1',
      home,
    })

    assert.equal(first.accepted, true)
    assert.equal(retry.accepted, true)
    assert.equal(first.sessionId, 'session-test')
    assert.equal(deliveries.length, 1)
    assert.match(deliveries[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    const { id: _identifiedMessageId, ...followup } = deliveries[0]
    assert.deepEqual(followup, {
      role: 'user',
      content: [{ type: 'text', text: 'SYNTHETIC_UI_ROUTE_CHECK_20261201' }],
      source: { kind: 'user' },
    })
    host.observeEvent({ id: 'session-test' }, {
      type: 'user/message',
      data: deliveries[0],
    })
    host.observeEvent({ id: 'session-test' }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Synthetic completion report.' }] } },
    })
    host.observeEvent({ id: 'session-test' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const report = await getDesktopRequestResult({ requestId: first.requestId, home })
    assert.equal(report.status, 'completed')
    assert.equal(report.answer, 'Synthetic completion report.')
    assert.equal('message' in report, false)
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('desktop bridge marks a request ambiguous when another user message arrives during its turn', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  const host = createDesktopHostServer({
    agents: { get: () => ({ session: { seq: 20 }, followup: async (message) => deliveries.push(message) }) },
    home,
  })
  try {
    await host.start()
    const accepted = await sendToDesktopSession({ sessionId: 'session-test', message: 'unique request text', requestId: 'ambiguous-request', home })
    host.observeEvent({ id: 'session-test' }, {
      seq: 20,
      type: 'user/message',
      data: deliveries[0],
    })
    host.observeEvent({ id: 'session-test' }, {
      seq: 21,
      type: 'user/message',
      data: { id: 'manual-message', role: 'user', content: [{ type: 'text', text: 'unique request text' }] },
    })
    const report = await getDesktopRequestResult({ requestId: accepted.requestId, home })
    assert.equal(report.status, 'ambiguous')
    assert.match(report.error, /Another user message/)
    assert.equal(report.diagnostics.at(-1).classification, 'same-text-different-id')
    assert.equal(report.diagnostics.at(-1).exactTextMatch, true)
    assert.equal(report.diagnostics.at(-1).hasId, true)
    assert.equal(JSON.stringify(report.diagnostics).includes('unique request text'), false)
    assert.equal('message' in report.diagnostics.at(-1), false)
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('desktop bridge wakes a waiter with one pushed completion event', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  const host = createDesktopHostServer({
    agents: { get: () => ({ session: { seq: 2 }, followup: async (message) => deliveries.push(message) }) },
    home,
  })
  try {
    await host.start()
    const accepted = await sendToDesktopSession({ sessionId: 'session-push', message: 'SYNTHETIC_PUSH_EVENT_TEST', requestId: 'push-event-test', home })
    const completed = waitForDesktopRequestEvent({ requestId: accepted.requestId, home })
    host.observeEvent({ id: 'session-push' }, { seq: 3, type: 'user/message', data: deliveries[0] })
    host.observeEvent({ id: 'session-push' }, { seq: 4, type: 'assistant/message', data: { content: 'Synthetic pushed report.' } })
    host.observeEvent({ id: 'session-push' }, { seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } })

    const report = await completed
    assert.equal(report.status, 'completed')
    assert.equal(report.request_id, accepted.requestId)
    assert.equal(report.answer, 'Synthetic pushed report.')
    assert.equal('message' in report, false)

    const afterCompletion = await waitForDesktopRequestEvent({ requestId: accepted.requestId, home })
    assert.equal(afterCompletion.status, 'completed')
    assert.equal(afterCompletion.answer, 'Synthetic pushed report.')
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('desktop bridge ignores DSH-injected user messages whose source is not the human user', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  const host = createDesktopHostServer({
    agents: { get: () => ({ session: { seq: 20 }, followup: async (message) => deliveries.push(message) }) },
    home,
  })
  try {
    await host.start()
    const accepted = await sendToDesktopSession({ sessionId: 'session-test', message: 'bridge request', requestId: 'injected-message-request', home })
    host.observeEvent({ id: 'session-test' }, {
      seq: 20,
      type: 'user/message',
      data: deliveries[0],
    })
    host.observeEvent({ id: 'session-test' }, {
      seq: 21,
      type: 'user/message',
      data: {
        id: 'agent-instructions-message',
        role: 'user',
        content: [{ type: 'text', text: 'Synthetic injected context.' }],
        source: { kind: 'agent-instructions' },
      },
    })
    host.observeEvent({ id: 'session-test' }, {
      seq: 22,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Synthetic completion report.' }] } },
    })
    host.observeEvent({ id: 'session-test' }, { seq: 23, type: 'turn/end', data: { reason: { kind: 'completed' } } })

    const report = await getDesktopRequestResult({ requestId: accepted.requestId, home })
    assert.equal(report.status, 'completed')
    assert.equal(report.answer, 'Synthetic completion report.')
    assert.equal(report.diagnostics[1].classification, 'ignored-non-user-source')
    assert.equal(JSON.stringify(report.diagnostics).includes('Synthetic injected context.'), false)
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('desktop bridge ignores a duplicate echo of its own user message while running', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  const host = createDesktopHostServer({
    agents: { get: () => ({ session: { seq: 20 }, followup: async (message) => deliveries.push(message) }) },
    home,
  })
  try {
    await host.start()
    const accepted = await sendToDesktopSession({ sessionId: 'session-test', message: 'bridge hello', requestId: 'duplicate-echo-request', home })
    const ownMessageEvent = {
      seq: 20,
      type: 'user/message',
      data: deliveries[0],
    }
    host.observeEvent({ id: 'session-test' }, ownMessageEvent)
    // Some event paths echo the accepted message again without preserving its ID.
    host.observeEvent({ id: 'session-test' }, {
      seq: 20,
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: 'bridge hello' }], source: { kind: 'user' } },
    })
    host.observeEvent({ id: 'session-test' }, {
      seq: 21,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'received' }] } },
    })
    host.observeEvent({ id: 'session-test' }, { seq: 22, type: 'turn/end', data: { reason: { kind: 'completed' } } })

    const report = await getDesktopRequestResult({ requestId: accepted.requestId, home })
    assert.equal(report.status, 'completed')
    assert.equal(report.answer, 'received')
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('desktop bridge ignores delayed events from before the request and scopes the report to its own turn', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  const host = createDesktopHostServer({
    agents: { get: () => ({ session: { seq: 42 }, followup: async (message) => deliveries.push(message) }) },
    home,
  })
  try {
    await host.start()
    const accepted = await sendToDesktopSession({ sessionId: 'session-test', message: 'bridge request', requestId: 'sequenced-request', home })

    host.observeEvent({ id: 'session-test' }, {
      seq: 42,
      type: 'user/message',
      data: deliveries[0],
    })
    // A previous conversation starter is delivered late by the event bus.
    host.observeEvent({ id: 'session-test' }, {
      seq: 41,
      type: 'user/message',
      data: { message: { content: [{ type: 'text', text: 'old conversation starter' }] } },
    })
    host.observeEvent({ id: 'session-test' }, {
      seq: 41,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'old answer' }] } },
    })
    host.observeEvent({ id: 'session-test' }, {
      seq: 41,
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
    host.observeEvent({ id: 'session-test' }, {
      seq: 43,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'bridge answer' }] } },
    })
    host.observeEvent({ id: 'session-test' }, {
      seq: 44,
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })

    const report = await getDesktopRequestResult({ requestId: accepted.requestId, home })
    assert.equal(report.status, 'completed')
    assert.equal(report.answer, 'bridge answer')
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('desktop bridge does not accept unauthenticated messages or unknown sessions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const deliveries = []
  const host = createDesktopHostServer({
    agents: {
      get: (sessionId) => sessionId === 'session-test'
        ? { followup: async (message) => deliveries.push(message) }
        : undefined,
    },
    home,
  })
  try {
    await host.start()
    const state = JSON.parse(await readFile(host.stateFile, 'utf8'))
    const url = `http://${state.host}:${state.port}/v1/sessions/session-test/messages`
    const body = JSON.stringify({ request_id: 'unauthorized', message: 'must not be delivered' })
    const unauthorized = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    assert.equal(unauthorized.status, 401)
    assert.equal(deliveries.length, 0)

    const noSession = await sendToDesktopSession({
      sessionId: 'session-not-live',
      message: 'must not be delivered',
      home,
    })
    assert.equal(noSession.sessionNotLive, true)
    assert.equal(deliveries.length, 0)
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('desktop host lists live sessions from the Agent registry list() API and hides subagents', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const registryCalls = []
  const agents = {
    // The live DSH Agent registry exposes get()/list(), not Map#keys().
    list() {
      registryCalls.push('list')
      return [
        { id: 'session-visible', session: { header: { origin: undefined } } },
        { id: 'session-visible', session: { header: {} } },
        { id: 'session-subagent', session: { header: { origin: 'subagent' } } },
        { id: 'not a session id', session: { header: {} } },
      ]
    },
    get: () => undefined,
  }
  const host = createDesktopHostServer({ agents, home })
  try {
    await host.start()
    const sessions = await listDesktopSessions({ home })
    assert.deepEqual(sessions, ['session-visible'])
    assert.deepEqual(registryCalls, ['list'])
  } finally {
    await host.close()
  }

  const withoutEnumeration = createDesktopHostServer({ agents: { get: () => undefined }, home })
  try {
    await withoutEnumeration.start()
    assert.deepEqual(await listDesktopSessions({ home }), [])
  } finally {
    await withoutEnumeration.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('desktop host removes its endpoint on shutdown', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-'))
  const host = createDesktopHostServer({ agents: { get: () => undefined }, home })
  try {
    const stateFile = await host.start()
    await stat(stateFile)
    await host.close()
    await assert.rejects(stat(stateFile), { code: 'ENOENT' })
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})
