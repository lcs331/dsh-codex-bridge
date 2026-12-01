/**
 * Newline-delimited JSON-RPC transport used by the MCP stdio binding.
 * One JSON message per line, UTF-8, no Content-Length header.
 */
export function createTransport(input, output) {
  let buffer = ''
  const listeners = []

  input.setEncoding('utf8')
  input.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue // ignore malformed lines: a broken client must not kill the server
      }
      for (const listener of listeners) listener(message)
    }
  })
  input.on('error', () => {})

  return {
    onMessage(listener) {
      listeners.push(listener)
    },
    send(message) {
      output.write(`${JSON.stringify(message)}\n`)
    },
  }
}
