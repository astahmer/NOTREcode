/**
 * A language server that speaks just enough LSP: initialize, document sync, publishDiagnostics derived from the text
 * (`BOOM` is an error, `warn` a warning), workspace/symbol, rename and code actions. Env switches: `FAKE_LSP_SILENT`
 * never publishes, `FAKE_LSP_PULL` advertises pull diagnostics instead of publishing, `FAKE_LSP_NO_INIT` never answers
 * initialize, `FAKE_LSP_COUNT_FILE` records starts, `FAKE_LSP_PID_FILE` records the pid, `FAKE_LSP_OPEN_LOG` appends
 * every didOpen uri, `FAKE_LSP_EXTRA` adds comma-separated root-relative files to a rename, `FAKE_LSP_RENAME_MODE`
 * picks the rename answer (`documentChanges`, `stale-version`, `null`). Navigation: definition answers a `LocationLink` to
 * the word's first occurrence in the document, references every occurrence plus one outside the root, hover a Markdown
 * block naming the word, documentSymbol a tree of `class` and `function` lines; `FAKE_LSP_NO_HOVER` drops the hover
 * capability, and `FAKE_LSP_COUNT_FILE` also records `stop` when the client shuts the server down.
 */
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'

const silent = process.env.FAKE_LSP_SILENT === '1'
const pull = process.env.FAKE_LSP_PULL === '1'
const noInit = process.env.FAKE_LSP_NO_INIT === '1'
const renameMode = process.env.FAKE_LSP_RENAME_MODE
const noHover = process.env.FAKE_LSP_NO_HOVER === '1'
const openLog = process.env.FAKE_LSP_OPEN_LOG
const extraFiles = (process.env.FAKE_LSP_EXTRA ?? '')
  .split(',')
  .map(entry => entry.trim())
  .filter(entry => entry !== '')
/**
 * FileSystem effects under the platform layer, so the fixture needs no `node:fs`: it borrows the same service the
 * client it tests uses.
 */
const runFs = effect =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      return yield* effect(fs)
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  )
await runFs(fs =>
  Effect.gen(function* () {
    if (process.env.FAKE_LSP_PID_FILE) yield* fs.writeFileString(process.env.FAKE_LSP_PID_FILE, String(process.pid))
    if (process.env.FAKE_LSP_COUNT_FILE) yield* fs.writeFileString(process.env.FAKE_LSP_COUNT_FILE, 'start\n', { flag: 'a' })
  }),
)

/** Every open document, by uri: the rename answer and the version checks need the text the client last sent. */
const docs = new Map()

let rootUri = 'file:///workspace'
const send = message => {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body]))
}
const respond = (id, result) => send({ jsonrpc: '2.0', id, result })
const diagnosticsFor = text =>
  text.split('\n').flatMap((line, index) => {
    const found = []
    if (line.includes('BOOM'))
      found.push({
        range: { start: { line: index, character: 0 }, end: { line: index, character: 4 } },
        severity: 1,
        message: 'boom here',
        source: 'fake',
      })
    if (line.includes('warn'))
      found.push({
        range: { start: { line: index, character: 2 }, end: { line: index, character: 6 } },
        severity: 2,
        message: 'warning here',
      })
    return found
  })
const publish = (uri, version, text) => {
  if (silent) return
  send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: diagnosticsFor(text) } })
}
const joinRoot = suffix => rootUri.replace(/\/$/u, '') + suffix
const pathOf = uri => decodeURIComponent(new URL(uri).pathname)
const positionOf = (text, offset) => {
  const before = text.slice(0, offset)
  const line = before.split('\n').length - 1
  return { line, character: offset - (before.lastIndexOf('\n') + 1) }
}
const rangeOf = (text, offset, length) => ({ start: positionOf(text, offset), end: positionOf(text, offset + length) })
const escapePattern = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
/** The identifier run covering a UTF-16 character of one line, as the rename request's caret points at it. */
const wordAt = (text, line, character) => {
  const lineText = text.split('\n')[line] ?? ''
  for (const match of lineText.matchAll(/[A-Za-z_$][\w$]*/gu)) {
    const start = match.index ?? 0
    if (start <= character && character < start + match[0].length) return match[0]
  }
  return undefined
}
/** The text a rename answer covers for one uri: the open document, else the file on disk, else nothing. */
const textOf = async uri => {
  const doc = docs.get(uri)
  if (doc !== undefined) return doc.text
  try {
    return await runFs(fs => fs.readFileString(pathOf(uri)))
  } catch {
    return undefined
  }
}
const rename = async message => {
  const uri = message.params.textDocument.uri
  const position = message.params.position
  const newName = message.params.newName
  const target = await textOf(uri)
  if (target === undefined) return respond(message.id, null)
  const word = wordAt(target, position.line, position.character)
  if (word === undefined) return respond(message.id, null)
  const uris = [...docs.keys(), ...extraFiles.map(entry => joinRoot('/' + entry.replace(/^\/+/u, '')))].filter(
    (entry, index, all) => all.indexOf(entry) === index,
  )
  const changes = {}
  for (const candidate of uris) {
    const text = await textOf(candidate)
    if (text === undefined) continue
    const edits = [...text.matchAll(new RegExp(`(?<![\\w$])${escapePattern(word)}(?![\\w$])`, 'gu'))].map(match => ({
      range: rangeOf(text, match.index ?? 0, word.length),
      newText: newName,
    }))
    if (edits.length > 0) changes[candidate] = edits
  }
  if (renameMode === 'null') return respond(message.id, null)
  if (renameMode === 'documentChanges' || renameMode === 'stale-version') {
    const documentChanges = Object.entries(changes).map(([entry, edits]) => {
      const version = docs.get(entry)?.version ?? null
      return {
        textDocument: { uri: entry, version: renameMode === 'stale-version' ? (version ?? 0) + 5 : version },
        edits,
      }
    })
    return respond(message.id, { documentChanges })
  }
  return respond(message.id, { changes })
}
/** A code action kind passes `context.only` when it equals an entry or falls under it; Commands have no kind. */
const kindMatches = (kind, only) => {
  if (only === undefined || only.length === 0) return true
  if (kind === undefined) return false
  return only.some(entry => kind === entry || kind.startsWith(entry + '.'))
}
const zeroRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
const codeActions = message => {
  const uri = message.params.textDocument.uri
  const only = message.params.context?.only
  const diagnostics = message.params.context?.diagnostics ?? []
  const actions = []
  for (const diagnostic of diagnostics) {
    if (diagnostic.message !== 'boom here') continue
    const line = diagnostic.range.start.line
    actions.push({
      title: 'Fix BOOM',
      kind: 'quickfix',
      isPreferred: true,
      edit: { changes: { [uri]: [{ range: { start: { line, character: 0 }, end: { line, character: 4 } }, newText: 'BAM!' }] } },
    })
  }
  actions.push({ title: 'Organize imports', kind: 'source.organizeImports', data: { uri } })
  actions.push({
    title: 'Extract to new file',
    kind: 'refactor.extract',
    edit: {
      documentChanges: [
        { kind: 'create', uri: joinRoot('/extracted.ts') },
        {
          textDocument: { uri: joinRoot('/extracted.ts'), version: null },
          edits: [{ range: zeroRange, newText: 'export const extracted = 1\n' }],
        },
      ],
    },
  })
  actions.push({
    title: 'Rename file',
    kind: 'refactor.move',
    edit: { documentChanges: [{ kind: 'rename', oldUri: uri, newUri: uri.replace(/\.ts$/u, '.renamed.ts') }] },
  })
  actions.push({ title: 'Delete file', kind: 'refactor.delete', edit: { documentChanges: [{ kind: 'delete', uri }] } })
  actions.push({ title: 'Run server command', command: 'fake.run' })
  actions.push({ title: 'Disabled action', kind: 'refactor', disabled: { reason: 'nothing selected' } })
  actions.push({ title: 'Edit and command', kind: 'refactor', edit: { changes: {} }, command: { title: 'after', command: 'fake.after' } })
  return actions.filter(action => (action.kind === undefined ? only === undefined || only.length === 0 : kindMatches(action.kind, only)))
}
/** The word under a request's caret and every place it occurs in that document, for the navigation answers. */
const occurrences = message => {
  const uri = message.params.textDocument.uri
  const text = docs.get(uri)?.text ?? ''
  const word = wordAt(text, message.params.position.line, message.params.position.character)
  if (word === undefined) return { uri, word, ranges: [] }
  const ranges = [...text.matchAll(new RegExp(`(?<![\\w$])${escapePattern(word)}(?![\\w$])`, 'gu'))].map(match => rangeOf(text, match.index ?? 0, word.length))
  return { uri, word, ranges }
}
const definition = message => {
  const { uri, ranges } = occurrences(message)
  const first = ranges[0]
  if (first === undefined) return respond(message.id, null)
  return respond(message.id, [{ targetUri: uri, targetRange: first, targetSelectionRange: first }])
}
const references = message => {
  const { uri, ranges } = occurrences(message)
  if (ranges.length === 0) return respond(message.id, [])
  return respond(message.id, [
    ...ranges.map(range => ({ uri, range })),
    { uri: 'file:///somewhere/else.d.ts', range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } } },
  ])
}
const hover = message => {
  const { word, ranges } = occurrences(message)
  if (word === undefined) return respond(message.id, null)
  const line = message.params.position.line
  const range = ranges.find(each => each.start.line === line && each.start.character <= message.params.position.character)
  return respond(message.id, { contents: { kind: 'markdown', value: '```ts\nconst ' + word + '\n```' }, range })
}
/** `class X {` opens a symbol whose indented `name(` lines are its methods; `function x` is a top-level function. */
const documentSymbols = message => {
  const lines = (docs.get(message.params.textDocument.uri)?.text ?? '').split('\n')
  const symbols = []
  let open
  lines.forEach((text, line) => {
    const whole = { start: { line, character: 0 }, end: { line, character: text.length } }
    const named = (name, kind) => {
      const at = text.indexOf(name)
      return { name, kind, range: whole, selectionRange: { start: { line, character: at }, end: { line, character: at + name.length } }, children: [] }
    }
    const declared = /^(?:export )?(class|function) ([A-Za-z_$][\w$]*)/u.exec(text)
    if (declared !== null) {
      const symbol = named(declared[2], declared[1] === 'class' ? 5 : 12)
      symbols.push(symbol)
      open = declared[1] === 'class' ? symbol : undefined
      return
    }
    const method = /^\s+([A-Za-z_$][\w$]*)\(/u.exec(text)
    if (method !== null && open !== undefined) {
      open.children.push(named(method[1], 6))
      open.range = { start: open.range.start, end: whole.end }
    }
  })
  return respond(message.id, symbols)
}
const resolveCodeAction = message => {
  const action = message.params
  const uri = action.data?.uri ?? rootUri
  return respond(message.id, { ...action, edit: { changes: { [uri]: [{ range: zeroRange, newText: '// organized\n' }] } } })
}
const handle = async message => {
  switch (message.method) {
    case 'initialize': {
      if (noInit) return
      rootUri = message.params.rootUri ?? rootUri
      const capabilities = {
        textDocumentSync: 1,
        workspaceSymbolProvider: true,
        renameProvider: true,
        codeActionProvider: { codeActionKinds: ['quickfix', 'source.organizeImports', 'refactor'], resolveProvider: true },
        definitionProvider: true,
        referencesProvider: true,
        documentSymbolProvider: true,
      }
      if (!noHover) capabilities.hoverProvider = true
      if (pull) capabilities.diagnosticProvider = { identifier: 'fake', interFileDependencies: false, workspaceDiagnostics: false }
      return respond(message.id, { capabilities })
    }
    case 'initialized':
      return
    case 'shutdown':
      if (process.env.FAKE_LSP_COUNT_FILE) await runFs(fs => fs.writeFileString(process.env.FAKE_LSP_COUNT_FILE, 'stop\n', { flag: 'a' }))
      return respond(message.id, null)
    case 'exit':
      process.exit(0)
    case 'textDocument/didOpen': {
      const doc = message.params.textDocument
      docs.set(doc.uri, { text: doc.text, version: doc.version })
      if (openLog !== undefined) await runFs(fs => fs.writeFileString(openLog, doc.uri + '\n', { flag: 'a' }))
      publish(doc.uri, doc.version, doc.text)
      return
    }
    case 'textDocument/didChange': {
      const doc = message.params.textDocument
      const text = message.params.contentChanges[0]?.text ?? ''
      docs.set(doc.uri, { text, version: doc.version })
      publish(doc.uri, doc.version, text)
      return
    }
    case 'textDocument/diagnostic':
      return respond(message.id, { kind: 'full', items: diagnosticsFor(docs.get(message.params.textDocument.uri)?.text ?? '') })
    case 'textDocument/rename':
      return rename(message)
    case 'textDocument/codeAction':
      return respond(message.id, codeActions(message))
    case 'codeAction/resolve':
      return resolveCodeAction(message)
    case 'textDocument/definition':
      return definition(message)
    case 'textDocument/references':
      return references(message)
    case 'textDocument/hover':
      return hover(message)
    case 'textDocument/documentSymbol':
      return documentSymbols(message)
    case 'workspace/symbol':
      return respond(message.id, [
        {
          name: 'greet',
          kind: 12,
          location: { uri: joinRoot('/src/a.ts'), range: { start: { line: 4, character: 2 }, end: { line: 4, character: 7 } } },
          containerName: 'mod',
        },
        {
          name: 'Far',
          kind: 5,
          location: { uri: 'file:///somewhere/else.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
        },
        {
          name: 'main',
          kind: 12,
          location: { uri: joinRoot('/src/a.ts'), range: { start: { line: 9, character: 0 }, end: { line: 9, character: 4 } } },
        },
      ])
    case 'test/delayed': {
      const { delay, value } = message.params
      // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- a fake language-server process answering late in real time
      setTimeout(() => respond(message.id, { delay, value }), delay)
      return
    }
    case 'test/echo':
      return respond(message.id, { params: message.params })
    default:
      return
  }
}
/** Messages run one at a time: a rename that reads the disk must not interleave with the didOpen that precedes it. */
let chain = Promise.resolve()
const enqueue = message => {
  chain = chain.then(() => handle(message)).catch(() => {})
}
let buffer = Buffer.alloc(0)
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk])
  while (true) {
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd === -1) return
    const header = buffer.subarray(0, headerEnd).toString('utf8')
    const match = /Content-Length:\s*(\d+)/iu.exec(header)
    if (!match) {
      buffer = buffer.subarray(headerEnd + 4)
      continue
    }
    const length = Number(match[1])
    const start = headerEnd + 4
    if (buffer.length < start + length) return
    const body = buffer.subarray(start, start + length).toString('utf8')
    buffer = buffer.subarray(start + length)
    let message
    try {
      message = JSON.parse(body)
    } catch {
      // one lost frame
      continue
    }
    enqueue(message)
  }
})
