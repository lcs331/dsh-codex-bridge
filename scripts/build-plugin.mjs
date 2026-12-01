#!/usr/bin/env node
/**
 * Vendor the server sources into plugins/dsh/server so the Codex marketplace
 * plugin is self-contained: no npx, no install step, no runtime downloads.
 * The published npm package and the plugin share one source of truth (src/).
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const target = join(root, 'plugins', 'dsh', 'server')
const hostTarget = join(root, 'plugins', 'dsh', 'desktop-host')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const desktopHostManifest = JSON.parse(readFileSync(join(root, 'desktop-host', 'package.json'), 'utf8'))

rmSync(target, { recursive: true, force: true })
mkdirSync(join(target, 'bin'), { recursive: true })
mkdirSync(join(target, 'src'), { recursive: true })

cpSync(join(root, 'bin', 'dsh-mcp.mjs'), join(target, 'bin', 'dsh-mcp.mjs'))
cpSync(join(root, 'src'), join(target, 'src'), { recursive: true })

writeFileSync(
  join(target, 'package.json'),
  `${JSON.stringify(
    {
      name: 'dsh-mcp-vendored',
      version: manifest.version,
      private: true,
      type: 'module',
      description: 'Vendored copy of dsh-mcp used by the Codex marketplace plugin.',
    },
    null,
    2,
  )}\n`,
)

rmSync(hostTarget, { recursive: true, force: true })
mkdirSync(join(hostTarget, 'src'), { recursive: true })
cpSync(join(root, 'desktop-host', 'src'), join(hostTarget, 'src'), { recursive: true })
cpSync(join(root, 'desktop-host', 'cordis.patch.yml'), join(hostTarget, 'cordis.patch.yml'))
writeFileSync(
  join(hostTarget, 'package.json'),
  `${JSON.stringify(
    {
      name: desktopHostManifest.name,
      version: manifest.version,
      type: 'module',
      exports: './src/index.mjs',
      files: desktopHostManifest.files,
      dsh: desktopHostManifest.dsh,
      description: desktopHostManifest.description,
    },
    null,
    2,
  )}\n`,
)

process.stdout.write(`vendored ${manifest.name}@${manifest.version} into plugins/dsh/server and plugins/dsh/desktop-host\n`)
