import { Option, Predicate, Schema } from 'effect'

type Json = typeof Schema.Json.Type

/**
 * LSP base protocol: `Content-Length: N\r\n\r\n<body>`, body is UTF-8 JSON. Framing is independent of the transport so
 * a fragmented stream, several frames per chunk and an oversized body are unit-testable without a server.
 */
export interface FrameParser {
  /** Bytes held back because they do not yet form a whole frame. */
  readonly pending: number
  push(chunk: Uint8Array): ReadonlyArray<Json>
}

const crlfcrlf = new Uint8Array([13, 10, 13, 10])
const decoder = new TextDecoder()
const encoder = new TextEncoder()
/** One body as JSON, or none: a frame the server wrote badly is dropped rather than killing the session. */
const decodeFrameText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const headerEndIn = (buffer: Uint8Array): number => {
  for (let index = 0; index + crlfcrlf.length <= buffer.length; index++) {
    if (buffer[index] !== 13) continue
    if (buffer[index + 1] !== 10 || buffer[index + 2] !== 13 || buffer[index + 3] !== 10) continue
    return index
  }
  return -1
}

const contentLengthIn = (header: string): number | undefined => {
  for (const line of header.split('\r\n')) {
    const separator = line.indexOf(':')
    if (separator === -1) continue
    if (line.slice(0, separator).trim().toLowerCase() !== 'content-length') continue
    const length = Number(line.slice(separator + 1).trim())
    return Number.isSafeInteger(length) && length >= 0 ? length : undefined
  }
  return undefined
}

const contentLengthToken = encoder.encode('content-length:')

/** Byte search for the next header start, used to resynchronize after a header that declares no length. */
const nextHeaderStart = (buffer: Uint8Array, from: number): number => {
  for (let index = from; index + contentLengthToken.length <= buffer.length; index++) {
    let matched = true
    for (let offset = 0; offset < contentLengthToken.length; offset++) {
      const byte = buffer[index + offset]
      const expected = contentLengthToken[offset]
      if (byte === undefined || expected === undefined) {
        matched = false
        break
      }
      const lower = byte >= 65 && byte <= 90 ? byte + 32 : byte
      if (lower !== expected) {
        matched = false
        break
      }
    }
    if (matched) return index
  }
  return -1
}

/** A 0-based LSP position; `character` counts UTF-16 units (the only encoding this client advertises). */
export const Position = Schema.Struct({ line: Schema.Int, character: Schema.Int })
export type Position = typeof Position.Type

export const Range = Schema.Struct({ start: Position, end: Position })
export type Range = typeof Range.Type

/** One place a navigation answer points at, whichever of the specification's shapes carried it. */
export interface LspLocation {
  readonly uri: string
  readonly range: Range
}

const Location = Schema.Struct({ uri: Schema.String, range: Range })
/** `LocationLink`: the target's whole range and the part to select (the symbol's name); the name is where a jump lands. */
const LocationLink = Schema.Struct({
  targetUri: Schema.String,
  targetRange: Range,
  targetSelectionRange: Range,
  originSelectionRange: Schema.optionalKey(Range),
})
const decodeLocation = Schema.decodeUnknownOption(Location)
const decodeLocations = Schema.decodeUnknownOption(Schema.Array(Schema.Union([Location, LocationLink])))

/** `MarkupContent`, a bare `MarkedString` (a string or `{ language, value }`), or an array of `MarkedString`. */
const MarkedString = Schema.Union([Schema.String, Schema.Struct({ language: Schema.String, value: Schema.String })])
const MarkupContent = Schema.Struct({ kind: Schema.String, value: Schema.String })
const Hover = Schema.Struct({
  contents: Schema.Union([MarkupContent, MarkedString, Schema.Array(MarkedString)]),
  range: Schema.optionalKey(Range),
})
const decodeHover = Schema.decodeUnknownOption(Hover)

/** What `textDocument/hover` answered, as Markdown; null markdown when the server has nothing there. */
export interface LspHover {
  readonly markdown: string | null
  readonly range: Range | null
}

interface DocumentSymbolShape {
  readonly name: string
  readonly detail?: string | undefined
  readonly kind: number
  readonly range: Range
  readonly selectionRange: Range
  readonly children?: ReadonlyArray<DocumentSymbolShape> | undefined
}

const DocumentSymbol: Schema.Codec<DocumentSymbolShape> = Schema.Struct({
  name: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  kind: Schema.Int,
  range: Range,
  selectionRange: Range,
  children: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<DocumentSymbolShape> => DocumentSymbol))),
})
const SymbolInformation = Schema.Struct({
  name: Schema.String,
  kind: Schema.Int,
  location: Location,
  containerName: Schema.optionalKey(Schema.String),
})
const decodeDocumentSymbols = Schema.decodeUnknownOption(Schema.Array(DocumentSymbol))
const decodeSymbolInformation = Schema.decodeUnknownOption(Schema.Array(SymbolInformation))

/** One outline entry, still in LSP terms (0-based, numeric kind): `at` is where the name is, `range` the whole body. */
export interface LspOutlineSymbol {
  readonly name: string
  readonly detail: string | null
  readonly kind: number
  readonly at: Position
  readonly range: Range
  readonly children: ReadonlyArray<LspOutlineSymbol>
}

const before = (left: Position, right: Position) => left.line < right.line || (left.line === right.line && left.character < right.character)
const contains = (outer: Range, inner: Range) => !before(inner.start, outer.start) && !before(outer.end, inner.end)

const fromDocumentSymbol = (symbol: DocumentSymbolShape): LspOutlineSymbol => ({
  name: symbol.name,
  detail: symbol.detail === undefined || symbol.detail === '' ? null : symbol.detail,
  kind: symbol.kind,
  at: symbol.selectionRange.start,
  range: symbol.range,
  children: (symbol.children ?? []).map(fromDocumentSymbol),
})

/**
 * A flat `SymbolInformation[]` nested by range: a symbol goes under the innermost earlier one whose range contains it,
 * so an old server's class still holds its methods the way a `DocumentSymbol` tree would.
 */
const nestFlat = (symbols: ReadonlyArray<typeof SymbolInformation.Type>): ReadonlyArray<LspOutlineSymbol> => {
  interface Node {
    readonly name: string
    readonly detail: string | null
    readonly kind: number
    readonly at: Position
    readonly range: Range
    readonly children: Array<Node>
  }
  const sorted = [...symbols].sort(
    (left, right) =>
      left.location.range.start.line - right.location.range.start.line ||
      left.location.range.start.character - right.location.range.start.character ||
      // The wider range first, so a container precedes what starts at its first character.
      right.location.range.end.line - left.location.range.end.line,
  )
  const roots: Array<Node> = []
  const stack: Array<Node> = []
  for (const symbol of sorted) {
    const node: Node = { name: symbol.name, detail: null, kind: symbol.kind, at: symbol.location.range.start, range: symbol.location.range, children: [] }
    while (stack.length > 0 && !contains(stack[stack.length - 1]?.range ?? node.range, node.range)) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent === undefined) roots.push(node)
    else parent.children.push(node)
    stack.push(node)
  }
  return roots
}

const markedText = (marked: typeof MarkedString.Type): string => (Predicate.isString(marked) ? marked : `\`\`\`${marked.language}\n${marked.value}\n\`\`\``)

/** A hover's contents as one Markdown text: a `MarkupContent` as it is, `MarkedString`s fenced and joined by blank lines. */
const hoverText = (contents: (typeof Hover.Type)['contents']): string => {
  if (Predicate.isString(contents)) return contents
  if ('kind' in contents) return contents.value
  if ('language' in contents) return markedText(contents)
  return contents
    .map(markedText)
    .filter(part => part.trim() !== '')
    .join('\n\n')
}

/** What `textDocument/prepareRename` answered for a caret: the symbol it found, nothing, or a shape this client skips. */
export type PreparedRename =
  | { readonly _tag: 'Nothing' }
  | { readonly _tag: 'Symbol'; readonly range: Range; readonly placeholder: string | undefined }
  | { readonly _tag: 'Unknown' }

/** The prepare-rename answer the specification allows beside a bare range: the symbol's range and its placeholder. */
const PrepareRenameResult = Schema.Struct({
  range: Range,
  placeholder: Schema.optionalKey(Schema.String),
})
type PrepareRenameResult = typeof PrepareRenameResult.Type
const decodePreparedRename = Schema.decodeUnknownOption(PrepareRenameResult)
const decodePreparedRange = Schema.decodeUnknownOption(Range)
const decodePrepareProvider = Schema.decodeUnknownOption(Schema.Struct({ prepareProvider: Schema.optionalKey(Schema.Boolean) }))

export const RpcMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Int, Schema.String])),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Json),
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Int, message: Schema.String })),
})
export type RpcMessage = typeof RpcMessage.Type

export const LspDiagnostic = Schema.Struct({
  range: Range,
  severity: Schema.optionalKey(Schema.Int),
  code: Schema.optionalKey(Schema.Union([Schema.String, Schema.Int])),
  source: Schema.optionalKey(Schema.String),
  message: Schema.String,
})
export type LspDiagnostic = typeof LspDiagnostic.Type

export const PublishDiagnosticsParams = Schema.Struct({
  uri: Schema.String,
  version: Schema.optionalKey(Schema.Int),
  diagnostics: Schema.Array(LspDiagnostic),
})
export type PublishDiagnosticsParams = typeof PublishDiagnosticsParams.Type

export const WorkspaceSymbolResult = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    kind: Schema.Int,
    location: Schema.Struct({ uri: Schema.String, range: Schema.optionalKey(Range) }),
    containerName: Schema.optionalKey(Schema.String),
  }),
)
export type WorkspaceSymbolResult = typeof WorkspaceSymbolResult.Type

/** The pull-diagnostics answer (`textDocument/diagnostic`): full items, or an unchanged marker. */
export const DocumentDiagnosticReport = Schema.Struct({
  kind: Schema.optionalKey(Schema.String),
  items: Schema.Array(LspDiagnostic),
})
export type DocumentDiagnosticReport = typeof DocumentDiagnosticReport.Type

const severityNames = ['error', 'warning', 'info', 'hint'] as const
export type SeverityName = (typeof severityNames)[number]

/** LSP `DiagnosticSeverity` is 1..4; a missing severity means error, as in the reference client. */
const severityOf = (severity: number | undefined): SeverityName => {
  if (severity === 2) return 'warning'
  if (severity === 3) return 'info'
  if (severity === 4) return 'hint'
  return 'error'
}

/** `processId` is this client's pid: a server that watches its parent exits once the client is gone. */
const initializeParams = (input: { readonly processId: number; readonly rootUri: string; readonly initializationOptions: Json }) => ({
  processId: input.processId,
  clientInfo: { name: 'notrecode' },
  rootUri: input.rootUri,
  workspaceFolders: [{ uri: input.rootUri, name: 'workspace' }],
  capabilities: {
    general: { positionEncodings: ['utf-16'] },
    textDocument: {
      synchronization: { dynamicRegistration: false, didSave: false, willSave: false },
      publishDiagnostics: { relatedInformation: false, versionSupport: true },
      diagnostic: { dynamicRegistration: false, relatedDocumentSupport: true },
      // Navigation: links carry the symbol's name range, hover answers Markdown first, the outline comes as a tree.
      definition: { dynamicRegistration: false, linkSupport: true },
      references: { dynamicRegistration: false },
      hover: { dynamicRegistration: false, contentFormat: ['markdown', 'plaintext'] },
      documentSymbol: { dynamicRegistration: false, hierarchicalDocumentSymbolSupport: true },
      // What makes a server answer `textDocument/prepareRename` at all: the request is only sent when it advertises this.
      rename: { dynamicRegistration: false, prepareSupport: true },
      codeAction: {
        dynamicRegistration: false,
        isPreferredSupport: true,
        disabledSupport: true,
        dataSupport: true,
        resolveSupport: { properties: ['edit'] },
        codeActionLiteralSupport: {
          codeActionKind: {
            valueSet: [
              '',
              'quickfix',
              'refactor',
              'refactor.extract',
              'refactor.inline',
              'refactor.rewrite',
              'source',
              'source.organizeImports',
              'source.fixAll',
            ],
          },
        },
      },
    },
    workspace: {
      symbol: { dynamicRegistration: false },
      workspaceEdit: { documentChanges: true, resourceOperations: ['create', 'rename', 'delete'], failureHandling: 'abort' },
      applyEdit: false,
    },
  },
  initializationOptions: input.initializationOptions,
})

export class LspProtocol {
  static frame(message: Json): Uint8Array {
    const body = encoder.encode(JSON.stringify(message))
    const header = encoder.encode(`Content-Length: ${body.length}\r\n\r\n`)
    const framed = new Uint8Array(header.length + body.length)
    framed.set(header, 0)
    framed.set(body, header.length)
    return framed
  }

  static parser(): FrameParser {
    let buffer = new Uint8Array(0)
    return {
      get pending() {
        return buffer.length
      },
      push(chunk) {
        if (chunk.length > 0) {
          const combined = new Uint8Array(buffer.length + chunk.length)
          combined.set(buffer, 0)
          combined.set(chunk, buffer.length)
          buffer = combined
        }
        const messages: Array<Json> = []
        while (true) {
          const headerEnd = headerEndIn(buffer)
          if (headerEnd === -1) break
          const length = contentLengthIn(decoder.decode(buffer.subarray(0, headerEnd)))
          // A frame without a usable Content-Length cannot be sized: skip to the next header token and resynchronize.
          if (length === undefined) {
            const afterHeader = headerEnd + crlfcrlf.length
            const next = nextHeaderStart(buffer, afterHeader)
            buffer = next === -1 ? new Uint8Array(0) : buffer.subarray(next)
            continue
          }
          const bodyStart = headerEnd + crlfcrlf.length
          if (buffer.length < bodyStart + length) break
          const body = buffer.subarray(bodyStart, bodyStart + length)
          buffer = buffer.subarray(bodyStart + length)
          const text = decoder.decode(body)
          // A malformed body is one lost frame, not a reason to kill the session.
          const decoded = decodeFrameText(text)
          if (Option.isSome(decoded)) messages.push(decoded.value)
        }
        return messages
      },
    }
  }

  static severityOf(severity: number | undefined): SeverityName {
    return severityOf(severity)
  }

  /**
   * Reads a prepare-rename answer: null (nothing is renameable there), the struct carrying its placeholder, or a bare
   * range — the three shapes the specification allows. A shape this client does not know leaves the caret as the
   * position the rename is asked at, so an unusual answer never refuses a rename the server would perform.
   */
  // The answer comes off the wire as JSON the client already parsed; the schemas below are the parser from here on.
  // oxlint-disable-next-line antislop/no-unknown-parameters
  static preparedRename(result: unknown): PreparedRename {
    if (result === null || result === undefined) return { _tag: 'Nothing' }
    const full = decodePreparedRename(result)
    if (Option.isSome(full)) return { _tag: 'Symbol', range: full.value.range, placeholder: full.value.placeholder }
    const bare = decodePreparedRange(result)
    if (Option.isSome(bare)) return { _tag: 'Symbol', range: bare.value, placeholder: undefined }
    return { _tag: 'Unknown' }
  }

  /** Whether the server's `renameProvider` advertises `prepareProvider`: the only case a client may ask it to prepare. */
  static preparesRename(renameProvider: Json | undefined): boolean {
    const decoded = decodePrepareProvider(renameProvider ?? null)
    return Option.isSome(decoded) && decoded.value.prepareProvider === true
  }

  /**
   * Reads a definition or references answer: null, one `Location`, `Location[]` or `LocationLink[]`. A link lands on
   * its `targetSelectionRange` (the name), as editors jump. An unreadable answer is no location, never a failure.
   */
  // The answer comes off the wire as JSON the client already parsed; the schemas below are the parser from here on.
  // oxlint-disable-next-line antislop/no-unknown-parameters
  static locations(result: unknown): ReadonlyArray<LspLocation> {
    if (result === null || result === undefined) return []
    const single = decodeLocation(result)
    if (Option.isSome(single)) return [single.value]
    const many = decodeLocations(result)
    if (Option.isNone(many)) return []
    return many.value.map(entry => ('targetUri' in entry ? { uri: entry.targetUri, range: entry.targetSelectionRange } : entry))
  }

  /** Reads a hover answer as Markdown: `MarkupContent`, a `MarkedString` or an array of them; empty text is null. */
  // oxlint-disable-next-line antislop/no-unknown-parameters
  static hover(result: unknown): LspHover {
    const decoded = decodeHover(result ?? null)
    if (Option.isNone(decoded)) return { markdown: null, range: null }
    const contents = decoded.value.contents
    const text = hoverText(contents)
    return { markdown: text.trim() === '' ? null : text, range: decoded.value.range ?? null }
  }

  /** Reads a `textDocument/documentSymbol` answer: a `DocumentSymbol` tree, or a flat `SymbolInformation[]` nested by range. */
  // oxlint-disable-next-line antislop/no-unknown-parameters
  static outline(result: unknown): ReadonlyArray<LspOutlineSymbol> {
    if (result === null || result === undefined) return []
    const tree = decodeDocumentSymbols(result)
    if (Option.isSome(tree)) return tree.value.map(fromDocumentSymbol)
    const flat = decodeSymbolInformation(result)
    return Option.isSome(flat) ? nestFlat(flat.value) : []
  }

  static initializeParams(input: { readonly processId: number; readonly rootUri: string; readonly initializationOptions: Json }) {
    return initializeParams(input)
  }
}
