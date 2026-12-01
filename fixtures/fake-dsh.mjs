#!/usr/bin/env node
console.error('diagnostic-marker')
process.stdout.write(`${JSON.stringify({
  type: 'final',
  sessionId: 'test-session',
  reason: { kind: 'completed' },
  text: `unrelated-env-present=${Boolean(process.env.DSH_TEST_SECRET)}`,
})}\n`)
