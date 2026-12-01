/** Read workspace and session identifiers from DSH's own workspace index. */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { defaultDshHome } from './discover.mjs'

function readIndex(env = process.env) {
  const file = join(defaultDshHome(env), 'storages', 'workspace.json')
  if (!existsSync(file)) {
    throw new Error(`DSH workspace index was not found: ${file}`)
  }

  let index
  try {
    index = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`Could not read the DSH workspace index: ${error.message}`)
  }

  const ids = index?.global?.workspaceIds
  const records = index?.tables?.workspaces
  if (!Array.isArray(ids) || !records || typeof records !== 'object' || Array.isArray(records)) {
    throw new Error('The DSH workspace index has an unsupported format.')
  }

  return { index, ids, records }
}

function workspaceRecord(workspaceId, env = process.env) {
  if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
    throw new Error('"workspace_id" must be a non-empty DSH workspace id.')
  }
  const { index, ids, records } = readIndex(env)
  const id = workspaceId.trim()
  if (!ids.includes(id) || !Object.hasOwn(records, id) || !records[id]) {
    throw new Error(`DSH workspace "${id}" is not registered.`)
  }
  const record = records[id]
  if (typeof record.path !== 'string' || !record.path.trim() || !isAbsolute(record.path)) {
    throw new Error(`DSH workspace "${id}" has no valid absolute path.`)
  }
  return { index, ids, records, id, record, path: resolve(record.path) }
}

function directoryExists(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function samePath(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function readSessionTitle(sessionId, env = process.env) {
  // DSH maintains a compact session projection cache; its title row is separate
  // from the compressed conversation log. Read only that field and never return
  // any of the projection's other rows.
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null
  const file = join(defaultDshHome(env), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  try {
    if (statSync(file).size > 1024 * 1024) return null
    const projection = JSON.parse(readFileSync(file, 'utf8'))
    const title = projection?.record?.rows?.title?.val
    return typeof title === 'string' && title.trim() ? title.trim().slice(0, 240) : null
  } catch {
    return null
  }
}

export function listDshWorkspaces(env = process.env) {
  const { ids, records } = readIndex(env)
  return ids.flatMap((id) => {
    const record = records[id]
    if (!record || typeof record.path !== 'string') return []
    const path = resolve(record.path)
    return [{
      workspace_id: id,
      title: typeof record.title === 'string' && record.title.trim() ? record.title : path,
      path,
      available: directoryExists(path),
      session_count: Array.isArray(record.sessionIds) ? record.sessionIds.length : 0,
    }]
  })
}

export function listDshSessions(workspaceId, env = process.env) {
  const { index, record, path } = workspaceRecord(workspaceId, env)
  if (!directoryExists(path)) throw new Error(`The selected DSH workspace directory is unavailable: ${path}`)
  const archived = new Set(Array.isArray(index.global.archivedSessionIds) ? index.global.archivedSessionIds : [])
  const sessionIds = Array.isArray(record.sessionIds) ? record.sessionIds : []
  return sessionIds
    .filter((id) => typeof id === 'string' && id.trim())
    .map((id) => ({ session_id: id, title: readSessionTitle(id, env), archived: archived.has(id) }))
}

/** Resolve a registered workspace and reject a conflicting caller-supplied cwd. */
export function resolveDshWorkspace(workspaceId, cwd, env = process.env) {
  const selected = workspaceRecord(workspaceId, env)
  if (!directoryExists(selected.path)) {
    throw new Error(`The selected DSH workspace directory is unavailable: ${selected.path}`)
  }
  if (typeof cwd === 'string' && cwd.trim() && !samePath(selected.path, cwd)) {
    throw new Error('"cwd" does not match the selected DSH workspace. Omit cwd or choose the matching workspace.')
  }
  return { workspaceId: selected.id, cwd: selected.path, sessionIds: selected.record.sessionIds || [] }
}

/** Ensure a session selected from a workspace belongs to that exact workspace. */
export function validateDshSession(workspaceId, sessionId, env = process.env) {
  const selected = workspaceRecord(workspaceId, env)
  if (!Array.isArray(selected.record.sessionIds) || !selected.record.sessionIds.includes(sessionId)) {
    throw new Error(`DSH session "${sessionId}" is not listed in workspace "${selected.id}".`)
  }
  return selected.path
}
