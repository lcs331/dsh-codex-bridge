import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listDshSessions, listDshWorkspaces, resolveDshWorkspace, validateDshSession } from '../src/workspaces.mjs'

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-workspaces-test-'))
  const home = join(root, 'dsh-home')
  const alpha = join(root, 'alpha-project')
  const beta = join(root, 'beta-project')
  mkdirSync(join(home, 'storages'), { recursive: true })
  const projections = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(projections, { recursive: true })
  mkdirSync(alpha)
  mkdirSync(beta)
  writeFileSync(join(projections, 'session-a.json'), JSON.stringify({
    record: { rows: { title: { val: '  Alpha discussion  ' }, conversation: { val: 'private conversation text' } } },
  }))
  writeFileSync(join(projections, 'session-archived.json'), JSON.stringify({ record: { rows: {} } }))
  writeFileSync(join(projections, 'session-b.json'), '{invalid json')
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: {
      workspaceIds: ['workspace-alpha', 'workspace-beta'],
      defaultWorkspaceId: 'workspace-alpha',
      archivedSessionIds: ['session-archived'],
    },
    tables: {
      workspaces: {
        'workspace-alpha': { path: alpha, title: 'Alpha', sessionIds: ['session-a', 'session-archived'] },
        'workspace-beta': { path: beta, title: 'Beta', sessionIds: ['session-b'] },
      },
    },
  }))
  return { root, home, alpha, beta, env: { DSH_HOME: home } }
}

test('lists only DSH-registered workspaces and their session counts', (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  assert.deepEqual(listDshWorkspaces(fixture.env), [
    { workspace_id: 'workspace-alpha', title: 'Alpha', path: fixture.alpha, available: true, session_count: 2 },
    { workspace_id: 'workspace-beta', title: 'Beta', path: fixture.beta, available: true, session_count: 1 },
  ])
})

test('lists session identifiers and archive state without opening session files', (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  assert.deepEqual(listDshSessions('workspace-alpha', fixture.env), [
    { session_id: 'session-a', title: 'Alpha discussion', archived: false },
    { session_id: 'session-archived', title: null, archived: true },
  ])
  assert.deepEqual(listDshSessions('workspace-beta', fixture.env), [
    { session_id: 'session-b', title: null, archived: false },
  ])
})

test('selects the registered path and rejects a conflicting cwd', (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  assert.equal(resolveDshWorkspace('workspace-beta', undefined, fixture.env).cwd, fixture.beta)
  assert.throws(
    () => resolveDshWorkspace('workspace-beta', fixture.alpha, fixture.env),
    /does not match the selected DSH workspace/,
  )
})

test('rejects sessions that do not belong to the selected workspace', (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  assert.equal(validateDshSession('workspace-alpha', 'session-a', fixture.env), fixture.alpha)
  assert.throws(
    () => validateDshSession('workspace-alpha', 'session-b', fixture.env),
    /is not listed in workspace/,
  )
})
