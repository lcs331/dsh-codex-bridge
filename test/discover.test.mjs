import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { defaultDshHome, findOnPath, probeDesktopRoot, rankInstalls } from '../src/discover.mjs'

/** Build the Desktop layout this platform probes, and return the expected app.asar path. */
function makeInstall(root) {
  const resources = process.platform === 'darwin'
    ? join(root, 'Contents', 'Resources')
    : join(root, 'resources')
  mkdirSync(resources, { recursive: true })
  const asar = join(resources, 'app.asar')
  writeFileSync(asar, 'fixture')
  const executable = process.platform === 'darwin'
    ? join(root, 'Contents', 'MacOS', 'DSH')
    : join(root, process.platform === 'win32' ? 'DSH NEXT.exe' : 'DSH NEXT')
  mkdirSync(dirname(executable), { recursive: true })
  writeFileSync(executable, 'fixture')
  return asar
}

test('probeDesktopRoot recognises a Desktop installation laid out for this platform', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-discover-'))
  try {
    const root = join(base, 'DSH NEXT')
    const asar = makeInstall(root)
    const found = probeDesktopRoot(root)
    assert.equal(found.length, 1)
    assert.equal(found[0].kind, 'desktop')
    assert.equal(found[0].asar, asar)
    assert.equal(found[0].env.ELECTRON_RUN_AS_NODE, '1')
    assert.ok(found[0].argsPrefix[0].endsWith(join('lib', 'bin.js')))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('probeDesktopRoot ignores directories without app.asar', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-discover-'))
  try {
    const root = join(base, 'not-a-harness')
    mkdirSync(root, { recursive: true })
    assert.deepEqual(probeDesktopRoot(root), [])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('findOnPath resolves an executable from a synthetic PATH', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-path-'))
  try {
    const name = process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
    writeFileSync(join(base, name), 'fixture')
    const found = findOnPath('dsh', { PATH: base, PATHEXT: '.EXE;.CMD' })
    assert.equal(found, join(base, name))
    assert.equal(findOnPath('dsh', { PATH: join(base, 'missing') }), null)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('defaultDshHome honours DSH_HOME', () => {
  assert.equal(defaultDshHome({ DSH_HOME: 'D:\\custom-home' }), 'D:\\custom-home')
  assert.ok(defaultDshHome({}).endsWith('.dsh'))
})

test('rankInstalls puts DSH-named products before other dsh-based wrappers', () => {
  const ranked = rankInstalls([
    { appRoot: 'C:\\fixture\\opencode-aidesktop' },
    { appRoot: 'D:\\dsh\\DSH NEXT' },
    { appRoot: 'C:\\Program Files\\NextCoWork' },
  ])
  assert.equal(ranked[0].appRoot, 'D:\\dsh\\DSH NEXT')
})

test('DSH_MCP_PREFER pins one installation', () => {
  const ranked = rankInstalls(
    [{ appRoot: 'D:\\dsh\\DSH NEXT' }, { appRoot: 'C:\\Program Files\\NextCoWork' }],
    { DSH_MCP_PREFER: 'nextcowork' },
  )
  assert.equal(ranked[0].appRoot, 'C:\\Program Files\\NextCoWork')
})
