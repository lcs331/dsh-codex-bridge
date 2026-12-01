/**
 * Locate a usable DeepSeek Harness entry point on this machine.
 *
 * Two supported shapes:
 *  - "cli":     a `dsh` executable on PATH (npm install -g @deepseek-ai/dsh)
 *  - "desktop": a DSH Desktop installation, whose bundled CLI lives inside
 *               app.asar and is run through the app's own Electron binary with
 *               ELECTRON_RUN_AS_NODE=1
 *
 * Nothing here mutates the installation; a failed discovery always explains
 * exactly what was searched and how to override it.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { delimiter, dirname, join, sep } from 'node:path'
import { homedir, platform } from 'node:os'

/** Path (inside the asar archive) of the packaged dsh CLI entry. */
const ASAR_BIN_REL = ['node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'].join(sep)

export class DiscoveryError extends Error {
  constructor(message, searches) {
    super(message)
    this.name = 'DiscoveryError'
    this.searches = searches || []
  }
}

export function defaultDshHome(env = process.env) {
  const configured = (env.DSH_HOME || '').trim()
  return configured || join(homedir(), '.dsh')
}

function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isDir(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve an executable name against PATH without spawning a shell.
 * @returns {string|null} absolute path when found
 */
export function findOnPath(name, env = process.env) {
  const pathValue = env.PATH || env.Path || ''
  if (!pathValue) return null
  const suffixes = platform() === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix)
      if (isFile(candidate)) return candidate
    }
  }
  return null
}

/**
 * Candidate roots that may contain a Desktop installation.
 * Extra roots come from DSH_MCP_SEARCH_ROOTS (path-delimiter separated).
 */
export function desktopSearchRoots(env = process.env) {
  const roots = []
  const extra = (env.DSH_MCP_SEARCH_ROOTS || '').split(delimiter).filter(Boolean)
  roots.push(...extra)

  const home = homedir()
  if (platform() === 'win32') {
    if (env.LOCALAPPDATA) roots.push(join(env.LOCALAPPDATA, 'Programs'))
    for (const key of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
      if (env[key]) roots.push(env[key])
    }
  } else if (platform() === 'darwin') {
    roots.push('/Applications', join(home, 'Applications'))
  } else {
    roots.push('/opt', '/usr/lib', join(home, 'Applications'), join(home, '.local', 'share'))
  }
  return [...new Set(roots)].filter(isDir)
}

/** The Electron binary that belongs to one Desktop installation. */
function findAppExecutable(appRoot) {
  if (platform() === 'darwin') {
    const macos = join(appRoot, 'Contents', 'MacOS')
    if (isDir(macos)) {
      const entries = readdirSync(macos).filter((name) => isFile(join(macos, name)))
      if (entries.length) return join(macos, entries[0])
    }
    return null
  }

  const base = appRoot.split(/[\\/]/).filter(Boolean).pop() || ''
  let entries = []
  try {
    entries = readdirSync(appRoot).filter((name) => isFile(join(appRoot, name)))
  } catch {
    return null
  }

  const candidates = entries.filter((name) => {
    if (platform() === 'win32') {
      const lower = name.toLowerCase()
      if (!lower.endsWith('.exe')) return false
      return !lower.startsWith('uninstall') && lower !== 'elevate.exe'
    }
    return !name.includes('.')
  })
  if (!candidates.length) return null

  const preferred = candidates.find((name) => name.toLowerCase().startsWith(base.toLowerCase()))
  return join(appRoot, preferred || candidates[0])
}

/**
 * Turn one directory into a Desktop install candidate, if it looks like one.
 * Windows/Linux layout: <root>/resources/app.asar
 * macOS layout:         <root>/Contents/Resources/app.asar
 */
export function probeDesktopRoot(root) {
  const layouts = platform() === 'darwin'
    ? [{ resources: join(root, 'Contents', 'Resources'), appRoot: root }]
    : [{ resources: join(root, 'resources'), appRoot: root }]

  const found = []
  for (const layout of layouts) {
    const asar = join(layout.resources, 'app.asar')
    if (!isFile(asar)) continue
    const executable = findAppExecutable(layout.appRoot)
    if (!executable) continue
    found.push({
      kind: 'desktop',
      appRoot: layout.appRoot,
      asar,
      command: executable,
      argsPrefix: [join(asar, ASAR_BIN_REL)],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      description: `DSH Desktop at ${layout.appRoot}`,
    })
  }
  return found
}

/**
 * Windows installers register an uninstall entry whose UninstallString or
 * DisplayIcon names the installation directory. This finds Desktop builds that
 * live outside the usual Program Files roots.
 */
export function registryInstallRoots() {
  if (platform() !== 'win32') return []
  const keys = [
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ]
  const roots = []
  for (const key of keys) {
    for (const filter of ['DSH', 'DeepSeek Harness']) {
      let stdout = ''
      try {
        const result = spawnSync('reg', ['query', key, '/s', '/f', filter], {
          encoding: 'utf8',
          windowsHide: true,
        })
        stdout = result.stdout || ''
      } catch {
        continue
      }
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim()
        const match = /^(UninstallString|DisplayIcon|InstallLocation)\s+REG_\w+\s+(.+)$/.exec(trimmed)
        if (!match) continue
        const raw = match[2].trim()
        const quoted = /^"([^"]+)"/.exec(raw)
        const target = quoted ? quoted[1] : raw
        if (!target) continue
        roots.push(dirname(target))
      }
    }
  }
  return [...new Set(roots)].filter(isDir)
}

/** Every Desktop installation visible under the candidate roots (one level deep). */
export function scanDesktopInstalls(env = process.env) {
  const results = []
  for (const root of desktopSearchRoots(env)) {
    if (probeDesktopRoot(root).length) {
      results.push(...probeDesktopRoot(root))
      continue
    }
    let children = []
    try {
      children = readdirSync(root).filter((name) => isDir(join(root, name)))
    } catch {
      continue
    }
    for (const child of children) {
      results.push(...probeDesktopRoot(join(root, child)))
    }
  }
  return results
}

/**
 * Several desktop products embed the dsh CLI. Rank the ones whose name looks
 * like DSH itself first; DSH_MCP_PREFER is a case-insensitive substring pin.
 */
export function scoreInstall(install, env = process.env) {
  const base = String(install.appRoot || '').toLowerCase()
  let score = 0
  if (/dsh|deepseek/.test(base)) score += 100
  if (/harness/.test(base)) score += 20
  const prefer = String(env.DSH_MCP_PREFER || '').trim().toLowerCase()
  if (prefer && base.includes(prefer)) score += 500
  return score
}

export function rankInstalls(installs, env = process.env) {
  return [...installs].sort((a, b) => scoreInstall(b, env) - scoreInstall(a, env))
}

/**
 * Resolve one usable launch spec.
 *
 * Precedence:
 *  1. DSH_MCP_DSH_BIN  explicit path to a packaged dsh CLI entry (bin.js)
 *  2. `dsh` on PATH
 *  3. a discovered Desktop installation
 */
export function discoverInstall(env = process.env) {
  const searches = []

  const explicitBin = (env.DSH_MCP_DSH_BIN || '').trim()
  if (explicitBin) {
    searches.push(`DSH_MCP_DSH_BIN=${explicitBin}`)
    return {
      kind: 'desktop',
      command: env.DSH_MCP_EXE || process.execPath,
      argsPrefix: [explicitBin],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      description: `explicit DSH_MCP_DSH_BIN ${explicitBin}`,
    }
  }

  const cli = findOnPath('dsh', env)
  searches.push('PATH for "dsh"')
  if (cli) {
    return {
      kind: 'cli',
      command: cli,
      argsPrefix: [],
      env: {},
      description: `dsh CLI at ${cli}`,
    }
  }

  const installs = rankInstalls(scanDesktopInstalls(env), env)
  for (const root of registryInstallRoots()) {
    for (const found of probeDesktopRoot(root)) {
      if (!installs.some((entry) => entry.appRoot === found.appRoot)) installs.push(found)
    }
  }
  const ranked = rankInstalls(installs, env)
  searches.push(...desktopSearchRoots(env).map((root) => `Desktop install under ${root}`))
  if (platform() === 'win32') searches.push('Windows uninstall registry entries')
  if (ranked.length) {
    const [first] = ranked
    return { ...first, alternatives: ranked.slice(1) }
  }

  throw new DiscoveryError(
    'No DeepSeek Harness installation found. Install dsh (npm install -g @deepseek-ai/dsh) ' +
      'or DSH Desktop, or point DSH_MCP_DSH_BIN at the packaged CLI ' +
      '(.../resources/app.asar/node_modules/@deepseek-ai/dsh/lib/bin.js).',
    searches,
  )
}
