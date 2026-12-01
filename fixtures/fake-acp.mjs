#!/usr/bin/env node
import readline from 'node:readline'

const rl = readline.createInterface({ input: process.stdin })
let sessionId = null
let promptRequestId = null

rl.on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }

  if (message && message.id === 'permission-request') {
    const cancelled = message.result?.outcome?.outcome === 'cancelled'
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: promptRequestId,
      result: { stopReason: cancelled ? 'cancelled' : 'end_turn' },
    })}\n`)
    return
  }
  if (!message || typeof message.method !== 'string') return
  if (message.method === 'initialize') {
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-dsh-acp', version: '1' },
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
      },
    })}\n`)
    return
  }

  if (message.method === 'session/resume') {
    if (process.argv.includes('--fail-resume')) {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: 'Internal error', data: { details: 'synthetic resume rejection' } },
      })}\n`)
      return
    }
    sessionId = message.params.sessionId
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`)
    return
  }

  if (message.method === 'session/prompt') {
    promptRequestId = message.id
    const prompt = message.params.prompt[0].text
    if (process.argv.includes('--hang-prompt')) return
    if (process.argv.includes('--ask-permission')) {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 'permission-request',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'call-1', title: 'synthetic write' },
          options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
        },
      })}\n`)
      return
    }
    const notifications = [
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'must not escape' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `resumed:${prompt}` } },
    ]
    for (const update of notifications) {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update },
      })}\n`)
    }
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { stopReason: 'end_turn' },
    })}\n`)
    return
  }

  if (message.method === 'session/close') {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`)
    return
  }

  if (message.id !== undefined) {
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `Unsupported method: ${message.method}` },
    })}\n`)
  }
})
