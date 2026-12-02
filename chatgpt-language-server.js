#!/usr/bin/env node

const { spawn } = require('child_process')
const { dirname } = require('path')
const { URL } = require('url')

const codexCommandIndex = process.argv.indexOf('--codex-command')
const codexCommand = codexCommandIndex < 0 ? ['codex'] : JSON.parse(process.argv[codexCommandIndex + 1])
const documents = new Map()
const requests = new Map()
let input = Buffer.alloc(0)
let nextCodexRequestId = 0
let codex
let active
let pending

function send(message) {
  const body = Buffer.from(JSON.stringify(message))
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`)
  process.stdout.write(body)
}

function error(id, message) {
  send({ id, error: { code: -32001, message } })
}

function completionRange(position) {
  return { start: position, end: position }
}

function cleanCompletion(text) {
  return text
    .replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '')
    .replace(/\n?```\s*$/, '')
    .replace(/^\s*(?:Here(?:'s| is) (?:the )?(?:completion|continuation):?)\s*\n/i, '')
}

function workspacePath(uri) {
  try {
    return dirname(decodeURIComponent(new URL(uri).pathname))
  } catch (_) {
    return process.cwd()
  }
}

function promptFor(document, position) {
  const lines = document.text.split('\n')
  const before = lines.slice(0, position.line)
  before.push((lines[position.line] || '').slice(0, position.character))
  const after = [(lines[position.line] || '').slice(position.character)].concat(lines.slice(position.line + 1))
  const prefix = before.join('\n').slice(-8000)
  const suffix = after.join('\n').slice(0, 2000)
  return [
    'Complete the code at <CURSOR>. Return only the exact text to insert at that cursor.',
    'Do not use Markdown, code fences, explanations, headings, or tool calls.',
    'Preserve the existing style and indentation. Return an empty response when no completion is appropriate.',
    `Language: ${document.languageId || 'plain text'}`,
    '<PREFIX>',
    prefix,
    '<CURSOR>',
    '<SUFFIX>',
    suffix,
  ].join('\n')
}

class Codex {
  constructor() {
    this.pending = new Map()
    this.buffer = ''
    this.child = spawn(codexCommand[0], codexCommand.slice(1).concat('app-server'), {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => this.receive(chunk))
    this.child.stderr.on('data', (chunk) => process.stderr.write(chunk))
    this.child.on('error', (err) => this.failAll(err.message))
    this.child.on('exit', (code) => this.failAll(`Codex app server exited with code ${code}`))
    this.ready = this.request('initialize', {
      clientInfo: { name: 'chatgpt.vim', version: '0.1.0' },
      capabilities: { experimentalApi: false },
    }).then(() => this.notify('initialized'))
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  request(method, params) {
    const id = ++nextCodexRequestId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ id, method, params })
    })
  }

  notify(method, params) {
    this.send(params === undefined ? { method } : { method, params })
  }

  receive(chunk) {
    this.buffer += chunk
    let newline
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch (_) {
        continue
      }
      if (Object.prototype.hasOwnProperty.call(message, 'id')) {
        const pending = this.pending.get(message.id)
        if (!pending) continue
        this.pending.delete(message.id)
        if (message.error) pending.reject(new Error(message.error.message || 'Codex request failed'))
        else pending.resolve(message.result)
      } else {
        this.notification(message)
      }
    }
  }

  notification(message) {
    if (!active || !message.params) return
    if (message.method === 'item/agentMessage/delta' && message.params.turnId === active.turnId) {
      active.text += message.params.delta
    }
    if (message.method === 'turn/completed' && message.params.turn.id === active.turnId) {
      finishActive()
    }
  }

  failAll(message) {
    for (const { reject } of this.pending.values()) reject(new Error(message))
    this.pending.clear()
    if (active) failActive(message)
  }
}

function getCodex() {
  if (!codex) codex = new Codex()
  return codex
}

async function startCompletion(request) {
  active = request
  try {
    const client = getCodex()
    await client.ready
    const thread = await client.request('thread/start', {
      cwd: workspacePath(request.document.uri),
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
    })
    const turn = await client.request('turn/start', {
      threadId: thread.thread.id,
      input: [{ type: 'text', text: promptFor(request.document, request.position) }],
    })
    request.turnId = turn.turn.id
  } catch (err) {
    failActive(err.message)
  }
}

function finishActive() {
  const request = active
  active = undefined
  requests.delete(request.id)
  if (!request.cancelled) {
    const text = cleanCompletion(request.text)
    send({ id: request.id, result: { items: text ? [{ insertText: text, range: completionRange(request.position) }] : [] } })
  }
  startPending()
}

function failActive(message) {
  const request = active
  active = undefined
  if (request) requests.delete(request.id)
  if (request && !request.cancelled) error(request.id, message)
  startPending()
}

function startPending() {
  if (pending) {
    const request = pending
    pending = undefined
    startCompletion(request)
  }
}

function requestCompletion(message) {
  const document = documents.get(message.params.textDocument.uri)
  if (!document) return error(message.id, 'Document is not open')
  const request = { id: message.id, document, position: message.params.position, text: '', cancelled: false }
  requests.set(message.id, request)
  if (active) {
    if (pending) pending.cancelled = true
    pending = request
  } else {
    startCompletion(request)
  }
}

function handle(message) {
  if (message.method === 'initialize') {
    return send({ id: message.id, result: { capabilities: { textDocumentSync: 1, inlineCompletionProvider: true } } })
  }
  if (message.method === 'textDocument/didOpen') {
    const document = message.params.textDocument
    documents.set(document.uri, document)
    return
  }
  if (message.method === 'textDocument/didChange') {
    const uri = message.params.textDocument.uri
    const document = documents.get(uri)
    if (document && message.params.contentChanges[0]) document.text = message.params.contentChanges[0].text
    return
  }
  if (message.method === 'textDocument/didClose') return documents.delete(message.params.textDocument.uri)
  if (message.method === '$/cancelRequest') {
    const request = requests.get(message.params.id)
    if (request) request.cancelled = true
    return
  }
  if (message.method === 'textDocument/inlineCompletion') return requestCompletion(message)
  if (message.id !== undefined) return error(message.id, `Method not found: ${message.method}`)
}

process.stdin.on('data', (chunk) => {
  input = Buffer.concat([input, chunk])
  while (true) {
    const separator = input.indexOf('\r\n\r\n')
    if (separator < 0) return
    const match = input.slice(0, separator).toString().match(/Content-Length: (\d+)/i)
    if (!match) {
      input = input.slice(separator + 4)
      continue
    }
    const length = Number(match[1])
    const start = separator + 4
    if (input.length < start + length) return
    const body = input.slice(start, start + length).toString()
    input = input.slice(start + length)
    try {
      handle(JSON.parse(body))
    } catch (err) {
      process.stderr.write(`${err.message}\n`)
    }
  }
})

process.stdin.on('end', () => {
  if (codex) codex.child.stdin.end()
})
