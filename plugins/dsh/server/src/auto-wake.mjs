import { waitForDesktopRequestEvent } from './desktop-bridge.mjs'
import { codexThreadIdFromMeta, queueCodexWake, resolveCodexCli } from './codex-wake.mjs'

const scheduled = new Set()
const queued = new Set()
const TERMINAL = new Set(['completed', 'failed', 'aborted', 'ambiguous'])

export function codexThreadIdFromCallMeta(meta) {
  return codexThreadIdFromMeta(meta)
}

/** Watch one DSH completion event, then enqueue a result lookup in its originating Codex thread. */
export function scheduleCodexWakeOnCompletion({
  enabled = false,
  requestId,
  threadId,
  waitForResult = waitForDesktopRequestEvent,
  queueWake = queueCodexWake,
  canQueue = () => Boolean(resolveCodexCli()),
}) {
  if (enabled !== true || !requestId || !threadId || !canQueue()) return false
  const key = `${threadId}\0${requestId}`
  if (scheduled.has(key) || queued.has(key)) return false
  scheduled.add(key)
  void waitForResult({ requestId }).then(async (result) => {
    if (TERMINAL.has(result?.status)) {
      queued.add(key)
      while (queued.size > 512) queued.delete(queued.values().next().value)
      await queueWake({ threadId, requestId })
    }
  }).catch(() => {
    // The regular dsh_get_result path remains available when the event stream closes.
  }).finally(() => scheduled.delete(key))
  return true
}
