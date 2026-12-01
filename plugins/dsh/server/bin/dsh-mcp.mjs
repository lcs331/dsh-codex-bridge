#!/usr/bin/env node
import { startServer } from '../src/main.mjs'

startServer().catch((error) => {
  process.stderr.write(`dsh-mcp: ${error && error.stack ? error.stack : String(error)}\n`)
  process.exit(1)
})
