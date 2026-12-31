/**
 * The pure `WorkspaceEdit` engine: decode what a language server answered with, plan it into per-file changes, prove
 * that `fs.applyPatch` reproduces each file byte for byte, and render the patch, the diff and the hash that pins a
 * preview. Nothing is written here; `refactor.ts` re-runs the plan and applies the patch through the tool.
 */
import { applyChunks, parsePatch } from '@notrecode/tools-core/patch'
import { Effect, Path, Schema } from 'effect'
import { WorkspacePaths, type Located } from './workspace.ts'

const Position = Schema.Struct({ line: Schema.Int, character: Schema.Int })

const Range = Schema.Struct({ start: Position, end: Position })

/** Annotated edits decode too: the excess keys (`annotation`, `insertTextFormat`) are ignored. */
const TextEdit = Schema.Struct({ range: Range, newText: Schema.String })

const TextDocumentEdit = Schema.Struct({
  textDocument: Schema.Struct({ uri: Schema.String, version: Schema.optionalKey(Schema.NullOr(Schema.Int)) }),
  edits: Schema.Array(TextEdit),
})

const CreateOptions = Schema.Struct({ overwrite: Schema.optionalKey(Schema.Boolean), ignoreIfExists: Schema.optionalKey(Schema.Boolean) })
const RenameOptions = Schema.Struct({ overwrite: Schema.optionalKey(Schema.Boolean), ignoreIfExists: Schema.optionalKey(Schema.Boolean) })
const DeleteOptions = Schema.Struct({ recursive: Schema.optionalKey(Schema.Boolean), ignoreIfNotExists: Schema.optionalKey(Schema.Boolean) })

const CreateFile = Schema.Struct({ kind: Schema.Literal('create'), uri: Schema.String, options: Schema.optionalKey(CreateOptions) })
const RenameFile = Schema.Struct({
  kind: Schema.Literal('rename'),
  oldUri: Schema.String,
  newUri: Schema.String,
  options: Schema.optionalKey(RenameOptions),
})
const DeleteFile = Schema.Struct({ kind: Schema.Literal('delete'), uri: Schema.String, options: Schema.optionalKey(DeleteOptions) })

export const WorkspaceEdit = Schema.Struct({
  changes: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(TextEdit))),
  documentChanges: Schema.optionalKey(Schema.Array(Schema.Union([CreateFile, RenameFile, DeleteFile, TextDocumentEdit]))),
})

export type WorkspaceEdit = typeof WorkspaceEdit.Type

export const CodeAction = Schema.Struct({
  title: Schema.String,
  kind: Schema.optionalKey(Schema.String),
  isPreferred: Schema.optionalKey(Schema.Boolean),
  disabled: Schema.optionalKey(Schema.Struct({ reason: Schema.String })),
  edit: Schema.optionalKey(WorkspaceEdit),
  command: Schema.optionalKey(Schema.Json),
  data: Schema.optionalKey(Schema.Json),
})

export type CodeAction = typeof CodeAction.Type

/** A bare `Command` comes first: `{ title, command }` with a string command is a command, never an action. */
export const ActionOrCommand = Schema.Union([Schema.Struct({ title: Schema.String, command: Schema.String }), CodeAction])

export type ActionOrCommand = typeof ActionOrCommand.Type

export interface FileChange {
  /** Workspace-relative, `/`-separated. */
  readonly path: string
  readonly action: 'add' | 'update' | 'delete'
  readonly movedTo: string | null
  readonly before: string | null
  readonly after: string | null
}

interface Refusal {
  readonly path: string | null
  readonly reason: string
}

export type ReadResult =
  | { readonly _tag: 'File'; readonly text: string }
  | { readonly _tag: 'Missing' }
  | { readonly _tag: 'Directory' }
  | { readonly _tag: 'TooLarge' }

export interface PlanInput {
  readonly edit: WorkspaceEdit
  readonly root: string
  readonly path: Path.Path
  readonly read: (absolute: string) => Effect.Effect<ReadResult>
  readonly versions: (uri: string) => number | undefined
}

export interface Plan {
  readonly changes: ReadonlyArray<FileChange>
  readonly refused: ReadonlyArray<Refusal>
}

export interface LineOp {
  readonly marker: ' ' | '-' | '+'
  readonly text: string
}

export interface Hunk {
  /** 1-based, as in `@@ -oldStart,oldCount +newStart,newCount @@`; a zero count uses `start - 1`. */
  readonly oldStart: number
  readonly oldCount: number
  readonly newStart: number
  readonly newCount: number
  readonly lines: ReadonlyArray<LineOp>
}

export interface Diff {
  readonly diff: string
  readonly additions: number
  readonly deletions: number
}

export interface Exactness {
  /** Paths whose patch text is one all-removed / all-added chunk, because the hunk form did not reproduce them. */
  readonly fullFile: ReadonlySet<string>
  readonly refused: ReadonlyArray<Refusal>
}

interface Lines {
  readonly starts: ReadonlyArray<number>
  readonly ends: ReadonlyArray<number>
}

/** Line start and end offsets for `\n`, `\r\n` and a lone `\r`; an end excludes the terminator. */
const linesOf = (text: string): Lines => {
  const starts: Array<number> = [0]
  const ends: Array<number> = []
  let cursor = 0
  while (cursor < text.length) {
    const char = text[cursor]
    if (char === '\r' && text[cursor + 1] === '\n') {
      ends.push(cursor)
      starts.push(cursor + 2)
      cursor += 2
      continue
    }
    if (char === '\n' || char === '\r') {
      ends.push(cursor)
      starts.push(cursor + 1)
      cursor += 1
      continue
    }
    cursor += 1
  }
  return { starts, ends }
}

const offsetOf = (input: {
  readonly lines: Lines
  readonly length: number
  readonly position: { readonly line: number; readonly character: number }
}): number => {
  const index = input.position.line
  const start = input.lines.starts[index]
  if (start === undefined) return input.length
  const end = input.lines.ends[index] ?? input.length
  return start + Math.min(Math.max(input.position.character, 0), end - start)
}

interface Entry {
  content: string | null
  origin: string | undefined
}

interface Planning {
  readonly root: string
  readonly path: Path.Path
  readonly read: (absolute: string) => Effect.Effect<ReadResult>
  readonly versions: (uri: string) => number | undefined
  readonly virtual: Map<string, Entry>
  readonly disk: Map<string, string>
  readonly refused: Array<Refusal>
}

type Operation =
  | { readonly _tag: 'Text'; readonly uri: string; readonly version: number | null | undefined; readonly edits: ReadonlyArray<typeof TextEdit.Type> }
  | { readonly _tag: 'Create'; readonly uri: string; readonly overwrite: boolean; readonly ignoreIfExists: boolean }
  | { readonly _tag: 'Rename'; readonly oldUri: string; readonly newUri: string; readonly ignoreIfExists: boolean }
  | { readonly _tag: 'Delete'; readonly uri: string; readonly ignoreIfNotExists: boolean }

const operationsOf = (edit: WorkspaceEdit): ReadonlyArray<Operation> => {
  if (edit.documentChanges !== undefined) {
    return edit.documentChanges.map((change): Operation => {
      if ('kind' in change) {
        if (change.kind === 'create') {
          return { _tag: 'Create', uri: change.uri, overwrite: change.options?.overwrite === true, ignoreIfExists: change.options?.ignoreIfExists === true }
        }
        if (change.kind === 'rename') {
          return { _tag: 'Rename', oldUri: change.oldUri, newUri: change.newUri, ignoreIfExists: change.options?.ignoreIfExists === true }
        }
        return { _tag: 'Delete', uri: change.uri, ignoreIfNotExists: change.options?.ignoreIfNotExists === true }
      }
      return { _tag: 'Text', uri: change.textDocument.uri, version: change.textDocument.version, edits: change.edits }
    })
  }
  const changes = edit.changes ?? {}
  return Object.keys(changes)
    .toSorted()
    .map(uri => ({ _tag: 'Text', uri, version: undefined, edits: changes[uri] ?? [] }))
}

type LocatedResult = { readonly ok: true; readonly located: Located } | { readonly ok: false; readonly reason: string }

const locatedOf = (planning: Planning, uri: string): LocatedResult => {
  let pathname: string
  try {
    const url = new URL(uri)
    if (url.protocol !== 'file:') return { ok: false, reason: `the server edited a non-file uri (${url.protocol})` }
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return { ok: false, reason: `the server sent an unreadable uri (${uri})` }
  }
  const located = WorkspacePaths.locate({ root: planning.root, path: planning.path, file: pathname })
  if (located === undefined) return { ok: false, reason: 'leaves the workspace root' }
  return { ok: true, located }
}

type EntryResult = { readonly _tag: 'Entry'; readonly entry: Entry } | { readonly _tag: 'Directory' } | { readonly _tag: 'TooLarge' }

const entryOf = Effect.fn('entry of')(function* (planning: Planning, absolute: string): Effect.fn.Return<EntryResult> {
  const cached = planning.virtual.get(absolute)
  if (cached !== undefined) return { _tag: 'Entry', entry: cached }
  const read = yield* planning.read(absolute)

  if (read._tag === 'Directory') return { _tag: 'Directory' }
  if (read._tag === 'TooLarge') return { _tag: 'TooLarge' }
  if (read._tag === 'Missing') {
    const entry: Entry = { content: null, origin: undefined }
    planning.virtual.set(absolute, entry)
    return { _tag: 'Entry', entry }
  }
  planning.disk.set(absolute, read.text)
  const entry: Entry = { content: read.text, origin: absolute }
  planning.virtual.set(absolute, entry)
  return { _tag: 'Entry', entry }
})

const relativeOf = (planning: Planning, absolute: string): string =>
  WorkspacePaths.locate({ root: planning.root, path: planning.path, file: absolute })?.relative ?? absolute

const tooLarge = 'the file is over 1 MiB, so notrecode will not edit it'

const planText = Effect.fn('plan text')(function* (
  planning: Planning,
  operation: { readonly uri: string; readonly version: number | null | undefined; readonly edits: ReadonlyArray<typeof TextEdit.Type> },
) {
  const located = locatedOf(planning, operation.uri)
  if (!located.ok) {
    planning.refused.push({ path: null, reason: located.reason })
    return
  }
  const { absolute, relative } = located.located
  const loaded = yield* entryOf(planning, absolute)
  if (loaded._tag !== 'Entry') {
    planning.refused.push({ path: relative, reason: loaded._tag === 'Directory' ? 'the server edited a folder' : tooLarge })
    return
  }
  if (typeof operation.version === 'number') {
    const sent = planning.versions(operation.uri)
    if (sent !== undefined && sent !== operation.version) {
      planning.refused.push({ path: relative, reason: `the server answered for version ${operation.version}, notrecode sent ${sent}` })
      return
    }
  }
  if (loaded.entry.content === null) {
    planning.refused.push({ path: relative, reason: 'edits a file that does not exist' })
    return
  }
  const applied = WorkspaceEdits.applyTextEdits(loaded.entry.content, operation.edits)
  if (!applied.ok) {
    planning.refused.push({ path: relative, reason: applied.reason })
    return
  }
  loaded.entry.content = applied.text
})

const planCreate = Effect.fn('plan create')(function* (
  planning: Planning,
  operation: { readonly uri: string; readonly overwrite: boolean; readonly ignoreIfExists: boolean },
) {
  const located = locatedOf(planning, operation.uri)
  if (!located.ok) {
    planning.refused.push({ path: null, reason: located.reason })
    return
  }
  const { absolute, relative } = located.located
  const loaded = yield* entryOf(planning, absolute)
  if (loaded._tag !== 'Entry') {
    planning.refused.push({ path: relative, reason: loaded._tag === 'Directory' ? 'the server created a folder' : tooLarge })
    return
  }
  if (loaded.entry.content !== null) {
    if (operation.ignoreIfExists) return
    if (!operation.overwrite) {
      planning.refused.push({ path: relative, reason: 'the server created a file that already exists' })
      return
    }
  }
  loaded.entry.content = ''
})

const planRename = Effect.fn('plan rename')(function* (
  planning: Planning,
  operation: { readonly oldUri: string; readonly newUri: string; readonly ignoreIfExists: boolean },
) {
  const source = locatedOf(planning, operation.oldUri)
  if (!source.ok) {
    planning.refused.push({ path: null, reason: source.reason })
    return
  }
  const destination = locatedOf(planning, operation.newUri)
  if (!destination.ok) {
    planning.refused.push({ path: null, reason: destination.reason })
    return
  }
  const loaded = yield* entryOf(planning, source.located.absolute)
  if (loaded._tag !== 'Entry') {
    planning.refused.push({ path: source.located.relative, reason: loaded._tag === 'Directory' ? 'the server renamed a folder' : tooLarge })
    return
  }
  if (loaded.entry.content === null) {
    planning.refused.push({ path: source.located.relative, reason: 'the file the server renamed does not exist' })
    return
  }
  const target = yield* entryOf(planning, destination.located.absolute)
  if (target._tag !== 'Entry') {
    planning.refused.push({
      path: destination.located.relative,
      reason: target._tag === 'Directory' ? 'renaming onto a folder is not supported' : tooLarge,
    })
    return
  }
  if (target.entry.content !== null) {
    if (operation.ignoreIfExists) return
    planning.refused.push({ path: destination.located.relative, reason: 'renaming onto an existing file is not supported' })
    return
  }
  target.entry.content = loaded.entry.content
  target.entry.origin = loaded.entry.origin
  loaded.entry.content = null
})

const planDelete = Effect.fn('plan delete')(function* (planning: Planning, operation: { readonly uri: string; readonly ignoreIfNotExists: boolean }) {
  const located = locatedOf(planning, operation.uri)
  if (!located.ok) {
    planning.refused.push({ path: null, reason: located.reason })
    return
  }
  const { absolute, relative } = located.located
  const loaded = yield* entryOf(planning, absolute)
  if (loaded._tag === 'Directory') {
    planning.refused.push({ path: relative, reason: 'deleting folders is not supported' })
    return
  }
  if (loaded._tag === 'TooLarge') {
    planning.refused.push({ path: relative, reason: tooLarge })
    return
  }
  if (loaded.entry.content === null) {
    if (operation.ignoreIfNotExists) return
    planning.refused.push({ path: relative, reason: 'the server deleted a file that does not exist' })
    return
  }
  loaded.entry.content = null
})

const planOperation = (planning: Planning, operation: Operation): Effect.Effect<void> => {
  if (operation._tag === 'Text') return planText(planning, operation)
  if (operation._tag === 'Create') return planCreate(planning, operation)
  if (operation._tag === 'Rename') return planRename(planning, operation)
  return planDelete(planning, operation)
}

const byPath = (left: FileChange, right: FileChange): number => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)

const finalize = (planning: Planning): ReadonlyArray<FileChange> => {
  const changes: Array<FileChange> = []
  /** A path whose content moved elsewhere; the source entry is emptied, so it must not also be deleted. */
  const usedOrigins = new Set<string>()
  for (const [absolute, entry] of planning.virtual) {
    if (entry.content === null) continue
    const relative = relativeOf(planning, absolute)
    if (entry.origin === undefined) {
      changes.push({ path: relative, action: 'add', movedTo: null, before: null, after: entry.content })
      continue
    }
    const before = planning.disk.get(entry.origin) ?? null
    if (entry.origin === absolute) {
      if (entry.content !== before) changes.push({ path: relative, action: 'update', movedTo: null, before, after: entry.content })
      continue
    }
    usedOrigins.add(entry.origin)
    const origin = planning.virtual.get(entry.origin)
    if (origin !== undefined && origin.content !== null) {
      planning.refused.push({ path: relativeOf(planning, entry.origin), reason: 'renamed and recreated in one edit' })
      continue
    }
    changes.push({ path: relativeOf(planning, entry.origin), action: 'update', movedTo: relative, before, after: entry.content })
  }
  for (const [absolute, before] of planning.disk) {
    const entry = planning.virtual.get(absolute)
    if (entry === undefined || entry.content !== null) continue
    if (usedOrigins.has(absolute)) continue
    changes.push({ path: relativeOf(planning, absolute), action: 'delete', movedTo: null, before, after: null })
  }
  return changes.toSorted(byPath)
}

/** Both texts split on `\n`, dropping one trailing empty line; an empty text has no lines. */
const splitLines = (text: string): ReadonlyArray<string> => {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

const middleOps = (before: ReadonlyArray<string>, after: ReadonlyArray<string>): ReadonlyArray<LineOp> => {
  const rows = before.length
  const columns = after.length
  if (rows * columns > 2_000_000) {
    const removed = before.map((text): LineOp => ({ marker: '-', text }))
    const added = after.map((text): LineOp => ({ marker: '+', text }))
    return [...removed, ...added]
  }
  const width = columns + 1
  const table = new Uint32Array((rows + 1) * width)
  for (let row = rows - 1; row >= 0; row--) {
    for (let column = columns - 1; column >= 0; column--) {
      const same = before[row] === after[column]
      const down = table[(row + 1) * width + column] ?? 0
      const right = table[row * width + column + 1] ?? 0
      table[row * width + column] = same ? (table[(row + 1) * width + column + 1] ?? 0) + 1 : Math.max(down, right)
    }
  }
  const ops: Array<LineOp> = []
  let row = 0
  let column = 0
  while (row < rows && column < columns) {
    const text = before[row] ?? ''
    if (text === after[column]) {
      ops.push({ marker: ' ', text })
      row++
      column++
      continue
    }
    if ((table[(row + 1) * width + column] ?? 0) >= (table[row * width + column + 1] ?? 0)) {
      ops.push({ marker: '-', text })
      row++
      continue
    }
    ops.push({ marker: '+', text: after[column] ?? '' })
    column++
  }
  for (; row < rows; row++) ops.push({ marker: '-', text: before[row] ?? '' })
  for (; column < columns; column++) ops.push({ marker: '+', text: after[column] ?? '' })
  return ops
}

const contextLines = 3

const exactnessReason = 'fs.applyPatch would not reproduce this edit exactly (CRLF line endings or no final newline); edit the file with fs.edit instead'

const reproduces = (change: FileChange, fullFile: boolean): boolean => {
  const patch = WorkspaceEdits.patchOf([change], fullFile ? new Set([change.path]) : new Set())
  const parsed = parsePatch(patch)
  if (parsed._tag !== 'Parsed') return false
  const hunk = parsed.hunks[0]
  if (hunk === undefined) return false
  if (hunk._tag === 'Add') return hunk.content === change.after
  if (hunk._tag !== 'Update') return false
  const applied = applyChunks(change.before ?? '', hunk.chunks)
  return applied.ok && applied.content === change.after
}

const encoder = new TextEncoder()

export class WorkspaceEdits {
  /** LSP `line` and `character` are 0-based and UTF-16; on `\n`, `\r\n` and lone `\r` text a character past the line end clamps to the line, a line past the end to the text. */
  static applyTextEdits(
    text: string,
    edits: ReadonlyArray<typeof TextEdit.Type>,
  ): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string } {
    const lines = linesOf(text)
    const ranges = edits.map(edit => ({
      start: offsetOf({ lines, length: text.length, position: edit.range.start }),
      end: offsetOf({ lines, length: text.length, position: edit.range.end }),
      newText: edit.newText,
    }))
    for (const range of ranges) {
      if (range.start > range.end) return { ok: false, reason: 'the server sent an edit whose start comes after its end' }
    }
    const ordered = ranges.toSorted((left, right) => left.start - right.start)
    for (let index = 1; index < ordered.length; index++) {
      const previous = ordered[index - 1]
      const next = ordered[index]
      if (previous === undefined || next === undefined) continue
      if (next.start < previous.end) return { ok: false, reason: 'the server sent overlapping edits' }
    }
    let result = text
    for (const range of ordered.toReversed()) result = `${result.slice(0, range.start)}${range.newText}${result.slice(range.end)}`
    return { ok: true, text: result }
  }

  /** Walks the edit in order over a virtual tree; every refusal leaves the edit unappliable, never partially applied. */
  static planWorkspaceEdit(input: PlanInput): Effect.Effect<Plan> {
    return Effect.gen(function* () {
      const planning: Planning = {
        root: input.root,
        path: input.path,
        read: input.read,
        versions: input.versions,
        virtual: new Map(),
        disk: new Map(),
        refused: [],
      }
      yield* Effect.forEach(operationsOf(input.edit), operation => planOperation(planning, operation), { concurrency: 1, discard: true })

      return { changes: finalize(planning), refused: planning.refused }
    })
  }

  static lineOps(before: string, after: string): ReadonlyArray<LineOp> {
    const left = splitLines(before)
    const right = splitLines(after)
    let prefix = 0
    while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++
    let suffix = 0
    while (suffix < left.length - prefix && suffix < right.length - prefix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix++
    const head = left.slice(0, prefix).map((text): LineOp => ({ marker: ' ', text }))
    const middle = middleOps(left.slice(prefix, left.length - suffix), right.slice(prefix, right.length - suffix))
    const tail = left.slice(left.length - suffix).map((text): LineOp => ({ marker: ' ', text }))
    return [...head, ...middle, ...tail]
  }

  /** Change runs become hunks with `context` lines around them; two runs closer than `context * 2` share one. */
  static hunks(ops: ReadonlyArray<LineOp>, context = contextLines): ReadonlyArray<Hunk> {
    const positions: Array<{ readonly old: number; readonly new: number }> = []
    let oldLine = 1
    let newLine = 1
    for (const op of ops) {
      positions.push({ old: oldLine, new: newLine })
      if (op.marker !== '+') oldLine++
      if (op.marker !== '-') newLine++
    }
    const runs: Array<{ start: number; end: number }> = []
    for (let index = 0; index < ops.length; index++) {
      if (ops[index]?.marker === ' ') continue
      const last = runs.at(-1)
      if (last !== undefined && index - last.end - 1 <= context * 2) last.end = index
      else runs.push({ start: index, end: index })
    }
    return runs.map(run => {
      const start = Math.max(0, run.start - context)
      const end = Math.min(ops.length - 1, run.end + context)
      const lines = ops.slice(start, end + 1)
      const oldCount = lines.filter(line => line.marker !== '+').length
      const newCount = lines.filter(line => line.marker !== '-').length
      const first = positions[start] ?? { old: 1, new: 1 }
      return {
        oldStart: oldCount === 0 ? first.old - 1 : first.old,
        oldCount,
        newStart: newCount === 0 ? first.new - 1 : first.new,
        newCount,
        lines,
      }
    })
  }

  static unifiedDiff(change: FileChange, maxLines = 200): Diff {
    const ops = WorkspaceEdits.lineOps(change.before ?? '', change.after ?? '')
    const additions = ops.filter(op => op.marker === '+').length
    const deletions = ops.filter(op => op.marker === '-').length
    const from = change.action === 'add' ? '/dev/null' : `a/${change.path}`
    const to = change.action === 'delete' ? '/dev/null' : `b/${change.movedTo ?? change.path}`
    const lines: Array<string> = [`--- ${from}`, `+++ ${to}`]
    for (const hunk of WorkspaceEdits.hunks(ops)) {
      lines.push(`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`)
      for (const line of hunk.lines) lines.push(`${line.marker}${line.text}`)
    }
    if (lines.length > maxLines) {
      const more = lines.length - maxLines
      lines.length = maxLines
      lines.push(`… ${more} more lines`)
    }
    return { diff: lines.join('\n'), additions, deletions }
  }

  /** The `fs.applyPatch` text; a path in `fullFile` becomes one all-removed / all-added chunk instead of hunks. */
  static patchOf(changes: ReadonlyArray<FileChange>, fullFile: ReadonlySet<string>): string {
    const lines: Array<string> = ['*** Begin Patch']
    for (const change of changes) {
      if (change.action === 'add') {
        lines.push(`*** Add File: ${change.path}`)
        for (const text of splitLines(change.after ?? '')) lines.push(`+${text}`)
        continue
      }
      if (change.action === 'delete') {
        lines.push(`*** Delete File: ${change.path}`)
        continue
      }
      lines.push(`*** Update File: ${change.path}`)
      if (change.movedTo !== null) lines.push(`*** Move to: ${change.movedTo}`)
      const before = change.before ?? ''
      const after = change.after ?? ''
      if (before === after) continue
      lines.push('@@')
      if (fullFile.has(change.path)) {
        for (const text of splitLines(before)) lines.push(`-${text}`)
        for (const text of splitLines(after)) lines.push(`+${text}`)
        continue
      }
      for (const hunk of WorkspaceEdits.hunks(WorkspaceEdits.lineOps(before, after))) for (const line of hunk.lines) lines.push(`${line.marker}${line.text}`)
    }
    lines.push('*** End Patch')
    return `${lines.join('\n')}\n`
  }

  /** Runs the generated patch through tools-core's own parser; a file that does not round-trip is refused, never normalized. */
  static checkExact(changes: ReadonlyArray<FileChange>): Exactness {
    const fullFile = new Set<string>()
    const refused: Array<Refusal> = []
    for (const change of changes) {
      if (change.action === 'delete') continue
      if (change.action === 'update' && change.before === change.after) continue
      if (reproduces(change, false)) continue
      if (change.action === 'update' && reproduces(change, true)) {
        fullFile.add(change.path)
        continue
      }
      refused.push({ path: change.path, reason: exactnessReason })
    }
    return { fullFile, refused }
  }

  /** sha256 over every file's path, action, move target and before/after text: any drift makes the apply refuse as stale. */
  static editHashOf(changes: ReadonlyArray<FileChange>, digestHex: (data: Uint8Array) => Effect.Effect<string>): Effect.Effect<string> {
    return digestHex(encoder.encode(JSON.stringify(changes.map(change => [change.path, change.action, change.movedTo, change.before, change.after]))))
  }
}
