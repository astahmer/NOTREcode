/**
 * Language-server refactors: `code.renamePreview`, `code.rename`, `code.actions` and `code.applyAction`. A preview turns
 * the server's `WorkspaceEdit` into per-file changes, proves `fs.applyPatch` reproduces each one and pins the result in an
 * `editHash`; the apply operations re-run the same plan, refuse a drifted hash as stale and write through the tool, so the
 * approval guard, checkpoints, format and diagnostics finalizers and the workspace diff all see one file change.
 */
import { type ApprovalIssuerShape, CurrentApproval, withApproval } from '@notrecode/kernel/approval'
import { ApprovalRequired } from '@notrecode/kernel/errors'
import { invoke } from '@notrecode/kernel/kernel-service'
import { fsApplyPatch } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { CodeEditFailed, type CodeIntelSettings, type EditFile, type EditPreview, type EditRefusal, defaults } from './contracts.ts'
import type { LspClient } from './lsp/client.ts'
import { LspProtocol } from './lsp/protocol.ts'
import type { ServerPool } from './lsp/servers.ts'
import { WorkspacePaths } from './workspace.ts'
import { ActionOrCommand, type CodeAction, type FileChange, WorkspaceEdit, WorkspaceEdits } from './workspace-edit.ts'

const textLimitBytes = 1_000_000
type JsonType = typeof Schema.Json.Type
/** Actions listed per `code.actions` call before the cap drops the rest. */
const actionLimit = 20
const decodeWorkspaceEdit = Schema.decodeUnknownOption(WorkspaceEdit)
const decodeActionOrCommand = Schema.decodeUnknownOption(ActionOrCommand)
const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json))

const refusalReason = (reason: CodeEditFailed['reason'], message: string, hint: string) => new CodeEditFailed({ reason, message, hint })

const noServer = (path: string, work: string) =>
  refusalReason(
    'no-server',
    `${path} has no language server that can ${work}`,
    'Check that the path exists, stays inside the workspace and matches a configured `servers[].extensions`; add a server with code-intel `servers[].command`.',
  )

export interface RefactorDeps {
  readonly pool: ServerPool
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly settings: CodeIntelSettings
  readonly digestHex: (data: Uint8Array) => Effect.Effect<string>
  /** The issuer the kernel trusts this plugin with; without it an approved rename cannot resume its pending apply. */
  readonly approvals: ApprovalIssuerShape | undefined
}

interface TargetInput {
  readonly path: string
  readonly line: number
  readonly col: number
  readonly timeoutMs?: number | undefined
}

interface Selection extends TargetInput {
  readonly endLine?: number | undefined
  readonly endCol?: number | undefined
  readonly only?: ReadonlyArray<string> | undefined
  readonly limit?: number | undefined
}

/** One located, synced document plus the server that answers for it. */
interface Target {
  readonly client: LspClient
  readonly root: string
  readonly absolute: string
  readonly relative: string
  readonly uri: string
  readonly languageId: string
  readonly text: string
}

/** A decoded edit planned into changes, the exactness set the patch renderer needs, and the caller-facing preview. */
interface Planned {
  readonly changes: ReadonlyArray<FileChange>
  readonly fullFile: ReadonlySet<string>
  readonly refused: ReadonlyArray<EditRefusal>
  readonly preview: EditPreview
}

/** One code action as the list reports it, including what applying it needs. */
export interface ListedAction {
  readonly title: string
  readonly kind: string | null
  readonly preferred: boolean
  readonly applicable: boolean
  readonly reason: string | null
  readonly preview: EditPreview | null
  readonly changes: ReadonlyArray<FileChange>
  readonly fullFile: ReadonlySet<string>
}

const emptyPreview = (): EditPreview => ({ files: [], refused: [], editHash: null, deletes: false })

const noServers: ReadonlyArray<string> = []

const pathOfUri = (uri: string): string | undefined => {
  if (!uri.startsWith('file:')) return undefined
  try {
    return decodeURIComponent(new URL(uri).pathname)
  } catch {
    return undefined
  }
}

/** 1-based line/col to a 0-based LSP range; `col` counts UTF-16 units, so it equals the string index + 1. */
const rangeOf = (input: Selection) => ({
  start: { line: input.line - 1, character: input.col - 1 },
  end: { line: (input.endLine ?? input.line) - 1, character: (input.endCol ?? input.col) - 1 },
})

const RawDiagnostic = Schema.Struct({
  range: Schema.optionalKey(
    Schema.Struct({
      start: Schema.optionalKey(Schema.Struct({ line: Schema.optionalKey(Schema.Int) })),
      end: Schema.optionalKey(Schema.Struct({ line: Schema.optionalKey(Schema.Int) })),
    }),
  ),
})
type RawDiagnostic = typeof RawDiagnostic.Type

/** A raw diagnostic feeds the request when its line span touches the selection. */
const overlaps = (diagnostic: RawDiagnostic, range: ReturnType<typeof rangeOf>): boolean => {
  const start = diagnostic.range?.start?.line
  const end = diagnostic.range?.end?.line
  if (start === undefined || end === undefined) return false
  return start <= range.end.line && end >= range.start.line
}

/** A decoded action that cannot be applied, with the reason the server gave (a command is never executed). */
const blockedReason = (action: CodeAction): string | undefined => {
  if (action.command !== undefined) return 'runs a server command that notrecode does not execute'
  if (action.disabled !== undefined) return action.disabled.reason
  return undefined
}

/** A bare `Command` arrives as `{ title, command }`; the decode keeps the raw item, so this narrows it before use. */
const Command = Schema.Struct({ title: Schema.String, command: Schema.String })

const isCommand = Schema.is(Command)

export class Refactor {
  /** Rename, code actions and resolve all wait `refactorTimeoutMs` by default: a cold server may still be indexing. */
  private static timeoutOf(deps: RefactorDeps, requested: number | undefined): number {
    return requested ?? defaults.refactorTimeoutMs
  }

  /** The document under a 1-based target, synced to the server with its current disk text. */
  private static target(deps: RefactorDeps, input: TargetInput) {
    return Effect.gen(function* () {
      const root = yield* WorkspacePaths.rootOf
      const located = WorkspacePaths.locate({ root, path: deps.path, file: input.path })
      if (located === undefined) return undefined
      const text = yield* WorkspacePaths.readSmallText({ fs: deps.fs, absolute: located.absolute, limitBytes: textLimitBytes })
      if (text === undefined) return undefined
      const found = yield* deps.pool.clientForFile({ root, file: located.absolute })
      if (found._tag === 'Unavailable') return undefined
      const uri = yield* WorkspacePaths.uriOf({ path: deps.path, absolute: located.absolute })
      const languageId = found.server.languageIds[deps.path.extname(located.absolute).toLowerCase()] ?? found.server.language
      // A server that will not take the document cannot answer for it: report it as no server, not a failed operation.
      const synced = yield* found.client.sync({ uri, languageId, text }).pipe(
        Effect.map(() => true),
        Effect.catch(() => Effect.succeed(false)),
      )

      if (!synced) return undefined
      return { client: found.client, root, absolute: located.absolute, relative: located.relative, uri, languageId, text }
    })
  }

  /** Decodes a rename answer or a resolved action's edit, decoded once here; anything unreadable counts as no edit. */
  // The value comes off the wire as JSON the client already parsed; Schema is the parser from here on.
  // oxlint-disable-next-line antislop/no-unknown-parameters
  private static answer(result: unknown): WorkspaceEdit | undefined {
    if (result === null || result === undefined) return undefined
    return Option.getOrUndefined(decodeWorkspaceEdit(result))
  }

  /**
   * Every file the answer names must be open before its ranges mean anything: a measured tsrs rename named a file the
   * client never opened. Returns the uris that are still unsynced (missing on disk or outside the root).
   */
  private static syncTouched(deps: RefactorDeps, target: Target, edit: WorkspaceEdit): Effect.Effect<ReadonlyArray<string>> {
    return Effect.gen(function* () {
      const uris = new Set<string>()
      for (const document of edit.documentChanges ?? []) {
        if ('kind' in document) {
          if (document.kind === 'rename') uris.add(document.oldUri)
          continue
        }
        uris.add(document.textDocument.uri)
      }
      for (const uri of Object.keys(edit.changes ?? {})) uris.add(uri)
      const unsynced: Array<string> = []
      // Sequential on purpose: the server must receive didOpen in this order and each sync appends to `unsynced`.
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
      for (const uri of uris) {
        if (uri === target.uri || target.client.versionOf(uri) !== undefined) continue
        const absolute = pathOfUri(uri)
        // A non-file uri cannot be opened at all; the plan refuses it with its own reason.
        if (absolute === undefined) continue
        const located = WorkspacePaths.locate({ root: target.root, path: deps.path, file: absolute })
        if (located === undefined) continue
        // A file the same edit creates or moves has no text yet: the plan handles it, nothing to open.
        const text = yield* WorkspacePaths.readSmallText({ fs: deps.fs, absolute: located.absolute, limitBytes: textLimitBytes })
        if (text === undefined) continue
        const languageId = target.languageId
        yield* target.client.sync({ uri, languageId, text }).pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              unsynced.push(uri)
            }),
          ),
        )
      }

      return unsynced
    })
  }

  /** Plans a decoded edit: per-file changes, the exactness check and the hash that pins them. */
  private static preview(deps: RefactorDeps, target: Target, edit: WorkspaceEdit): Effect.Effect<Planned> {
    return Effect.gen(function* () {
      const plan = yield* WorkspaceEdits.planWorkspaceEdit({
        edit,
        root: target.root,
        path: deps.path,
        read: absolute =>
          Effect.gen(function* () {
            const stat = yield* Effect.option(deps.fs.stat(absolute))
            if (stat._tag === 'None') return { _tag: 'Missing' as const }
            if (stat.value.type === 'Directory') return { _tag: 'Directory' as const }
            if (Number(stat.value.size) > textLimitBytes) return { _tag: 'TooLarge' as const }
            const text = yield* Effect.option(deps.fs.readFileString(absolute))

            if (text._tag === 'None') return { _tag: 'Missing' as const }
            return { _tag: 'File' as const, text: text.value }
          }),
        versions: uri => target.client.versionOf(uri),
      })
      const exact = WorkspaceEdits.checkExact(plan.changes)
      const refused: ReadonlyArray<EditRefusal> = [...plan.refused, ...exact.refused]
      const maxLines = defaults.diffLines
      const files: ReadonlyArray<EditFile> = plan.changes.map(change => {
        const rendered = WorkspaceEdits.unifiedDiff(change, maxLines)
        return {
          path: change.path,
          action: change.action,
          movedTo: change.movedTo,
          diff: rendered.diff,
          additions: rendered.additions,
          deletions: rendered.deletions,
        }
      })
      const appliable = refused.length === 0 && plan.changes.length > 0
      yield* Effect.annotateCurrentSpan({ files: plan.changes.length, refused: refused.length })
      const editHash = appliable ? yield* WorkspaceEdits.editHashOf(plan.changes, deps.digestHex) : null

      return {
        changes: plan.changes,
        fullFile: exact.fullFile,
        refused,
        preview: { files, refused, editHash, deletes: plan.changes.some(change => change.action === 'delete') },
      }
    })
  }

  /** Replans a preview with extra refusals the flow found (an unsynced file), which always clears the hash. */
  private static withRefusals(planned: Planned, extra: ReadonlyArray<EditRefusal>): Planned {
    if (extra.length === 0) return planned
    const refused = [...planned.refused, ...extra]
    return { ...planned, refused, preview: { ...planned.preview, refused, editHash: null } }
  }

  /**
   * Where the rename is asked. When the server's `renameProvider` carries `prepareProvider`, `textDocument/prepareRename`
   * goes first: its null answer is a refusal in words instead of the server's opaque error at a caret that names no
   * symbol, and the range it returns is the symbol the preview then shows, so the rename is asked at that range's start
   * rather than at whatever character the caret happened to sit on. A server that does not prepare keeps the caret, and
   * so does one whose prepare goes unanswered or answers a shape this client does not read: the rename that follows
   * reports the server's own error, which is what it did before preparing existed.
   */
  private static renamePosition(
    target: Target,
    input: TargetInput,
    timeoutMs: number,
  ): Effect.Effect<{ readonly position: { readonly line: number; readonly character: number } } | { readonly error: CodeEditFailed }> {
    return Effect.gen(function* () {
      const caret = { line: input.line - 1, character: input.col - 1 }
      if (!target.client.features.prepareRename) return { position: caret }
      const asked = yield* Effect.option(
        target.client.request({
          method: 'textDocument/prepareRename',
          params: { textDocument: { uri: target.uri }, position: caret },
          timeoutMs,
        }),
      )
      if (Option.isNone(asked)) {
        yield* Effect.logDebug('prepare rename went unanswered, so the rename is asked at the caret', { language: target.client.language })
        return { position: caret }
      }
      const prepared = LspProtocol.preparedRename(asked.value)
      if (prepared._tag === 'Nothing')
        return {
          error: refusalReason(
            'nothing',
            'no symbol to rename here: put the caret on a name',
            'Move the caret onto an identifier and preview the rename again; nothing was written.',
          ),
        }
      if (prepared._tag === 'Unknown') return { position: caret }
      // The placeholder is what an editor would prefill; the preview carries the diff of that range, not the text.
      yield* Effect.annotateCurrentSpan({ placeholder: prepared.placeholder ?? null })

      return { position: prepared.range.start }
    })
  }

  private static renamePlan(deps: RefactorDeps, input: TargetInput & { readonly newName: string }) {
    return Effect.gen(function* () {
      const target = yield* Refactor.target(deps, input)
      if (target === undefined) return { _tag: 'Failed' as const, error: noServer(input.path, 'rename it') }
      yield* Effect.annotateCurrentSpan({ language: target.client.language })
      if (!target.client.features.rename) return { _tag: 'Note' as const, note: `the ${target.client.language} language server does not support rename` }
      const timeoutMs = Refactor.timeoutOf(deps, input.timeoutMs)
      const prepared = yield* Refactor.renamePosition(target, input, timeoutMs)
      if ('error' in prepared) return { _tag: 'Failed' as const, error: prepared.error }
      const ask: Effect.Effect<WorkspaceEdit | undefined, CodeEditFailed> = target.client
        .request({
          method: 'textDocument/rename',
          params: { textDocument: { uri: target.uri }, position: prepared.position, newName: input.newName },
          timeoutMs,
        })
        .pipe(
          // `request` answers whatever JSON the server sent; the workspace-edit schema decides what it means.
          Effect.map(result => Refactor.answer(result)),
          Effect.catch(error => Effect.fail(refusalReason('no-server', error.message, error.hint))),
        )
      const first = yield* ask
      if (first === undefined) return { _tag: 'Note' as const, note: 'the server found no symbol to rename at that position' }
      const unsynced = yield* Refactor.syncTouched(deps, target, first)
      if (unsynced.length === 0) {
        const planned = yield* Refactor.preview(deps, target, first)
        return { _tag: 'Planned' as const, target, planned, servers: [target.client.language] }
      }
      // The server answered for files it had never seen; with them synced, ask again once.
      const second = yield* ask
      if (second === undefined) return { _tag: 'Note' as const, note: 'the server found no symbol to rename at that position' }
      const still = yield* Refactor.syncTouched(deps, target, second)
      yield* Effect.annotateCurrentSpan({ resynced: still.length })
      const planned = yield* Refactor.preview(deps, target, second)

      return {
        _tag: 'Planned' as const,
        target,
        planned: Refactor.withRefusals(
          planned,
          still.map(uri => ({ path: null, reason: `${uri} stayed out of sync with the server` })),
        ),
        servers: [target.client.language],
      }
    })
  }

  private static actionsPlan(deps: RefactorDeps, input: Selection) {
    return Effect.gen(function* () {
      const target = yield* Refactor.target(deps, input)
      if (target === undefined) return { _tag: 'Failed' as const, error: noServer(input.path, 'run code actions') }
      yield* Effect.annotateCurrentSpan({ language: target.client.language })
      if (!target.client.features.codeActions)
        return { _tag: 'Note' as const, note: `the ${target.client.language} language server does not support code actions` }
      const timeoutMs = Refactor.timeoutOf(deps, input.timeoutMs)
      // The server needs its own diagnostics for quickfix context; their result is not what this operation reports, so
      // they wait the diagnostics timeout and a silent server never delays the list.
      yield* target.client
        .diagnostics({
          uri: target.uri,
          languageId: target.languageId,
          text: target.text,
          timeoutMs: deps.settings.diagnostics?.timeoutMs ?? defaults.diagnosticsTimeoutMs,
        })
        .pipe(Effect.catch(error => Effect.logDebug('code actions continue without diagnostics', { language: target.client.language, reason: error.message })))
      const range = rangeOf(input)
      const context = target.client
        .rawDiagnostics(target.uri)
        .filter(diagnostic => overlaps(Option.getOrUndefined(Schema.decodeUnknownOption(RawDiagnostic)(diagnostic)) ?? {}, range))
      const only = input.only === undefined ? {} : { only: input.only }
      const requested = yield* target.client
        .request({
          method: 'textDocument/codeAction',
          params: { textDocument: { uri: target.uri }, range, context: { diagnostics: context, ...only, triggerKind: 1 } },
          timeoutMs,
        })
        .pipe(
          Effect.map(result => ({ _tag: 'Answer' as const, result })),
          Effect.catch(error => Effect.fail(refusalReason('no-server', error.message, error.hint))),
        )
      const raw = decodeJsonArray(requested.result)
      if (Option.isNone(raw)) return { _tag: 'Note' as const, note: 'the server returned no code actions this client understands' }
      const limit = input.limit ?? actionLimit
      const decoded = raw.value.slice(0, limit).flatMap(item => {
        const found = decodeActionOrCommand(item)
        return Option.isNone(found) ? [] : [{ item, value: found.value }]
      })
      // One action at a time: each may resolve, sync and plan against the same server.
      const listed = yield* Effect.forEach(decoded, entry => Refactor.listAction(deps, target, entry.item, entry.value, timeoutMs), {
        concurrency: 1,
      })

      const actions = listed.flatMap(action => (action === undefined ? [] : [action]))
      return { _tag: 'Listed' as const, target, servers: [target.client.language], actions }
    })
  }

  /** Picks the edit of one action (resolving it when the server wants that), plans it, or explains why it cannot run. */
  private static listAction(
    deps: RefactorDeps,
    target: Target,
    item: JsonType,
    value: typeof ActionOrCommand.Type,
    timeoutMs: number,
  ): Effect.Effect<ListedAction | undefined> {
    return Effect.gen(function* () {
      const notApplicable = (reason: string, kind: string | null, preferred: boolean): ListedAction => ({
        title: value.title,
        kind,
        preferred,
        applicable: false,
        reason,
        preview: null,
        changes: [],
        fullFile: new Set(),
      })
      if (isCommand(value)) return notApplicable('runs a server command that notrecode does not execute', null, false)
      const kind = value.kind ?? null
      const preferred = value.isPreferred === true
      const blocked = blockedReason(value)
      if (blocked !== undefined) return notApplicable(blocked, kind, preferred)
      let edit = value.edit
      if (edit === undefined && target.client.features.resolveCodeActions) {
        const resolved = yield* target.client.request({ method: 'codeAction/resolve', params: item, timeoutMs }).pipe(
          Effect.map(result => ({ _tag: 'Answer' as const, result })),
          Effect.catch(() => Effect.succeed({ _tag: 'Failed' as const })),
        )
        if (resolved._tag === 'Answer') {
          const found = decodeActionOrCommand(resolved.result)
          if (Option.isSome(found) && !isCommand(found.value)) {
            const stillBlocked = blockedReason(found.value)
            if (stillBlocked !== undefined) return notApplicable(stillBlocked, kind, preferred)
            edit = found.value.edit
          }
        }
      }
      if (edit === undefined) return notApplicable('the server sent no edit for this action', kind, preferred)
      const unsynced = yield* Refactor.syncTouched(deps, target, edit)
      const planned = Refactor.withRefusals(
        yield* Refactor.preview(deps, target, edit),
        unsynced.map(uri => ({ path: null, reason: `${uri} stayed out of sync with the server` })),
      )

      const appliable = planned.refused.length === 0 && planned.changes.length > 0
      return {
        title: value.title,
        kind,
        preferred,
        applicable: appliable,
        reason: appliable ? null : (planned.refused[0]?.reason ?? 'the action changes nothing'),
        preview: { ...planned.preview, editHash: appliable ? planned.preview.editHash : null },
        changes: planned.changes,
        fullFile: planned.fullFile,
      }
    })
  }

  /** Tells the server which files changed, so its next answer is computed against the disk. */
  private static filesChanged(deps: RefactorDeps, changes: ReadonlyArray<FileChange>) {
    return Effect.gen(function* () {
      const root = yield* WorkspacePaths.rootOf
      const typeOf = (action: FileChange['action']): 1 | 2 | 3 => (action === 'add' ? 1 : action === 'delete' ? 3 : 2)
      const entries: Array<{ readonly uri: string; readonly type: 1 | 2 | 3 }> = []
      for (const change of changes) {
        const located = WorkspacePaths.locate({ root, path: deps.path, file: change.path })
        if (located === undefined) continue
        entries.push({ uri: yield* WorkspacePaths.uriOf({ path: deps.path, absolute: located.absolute }), type: typeOf(change.action) })
        if (change.movedTo === null) continue
        const moved = WorkspacePaths.locate({ root, path: deps.path, file: change.movedTo })
        if (moved === undefined) continue
        entries.push({ uri: yield* WorkspacePaths.uriOf({ path: deps.path, absolute: moved.absolute }), type: 1 })
      }
      if (entries.length === 0) return
      const first = WorkspacePaths.locate({ root, path: deps.path, file: changes[0]?.path ?? '' })
      if (first === undefined) return
      const found = yield* deps.pool.clientForFile({ root, file: first.absolute })
      if (found._tag === 'Unavailable') return
      yield* found.client
        .filesChanged(entries)
        .pipe(Effect.catch(error => Effect.logDebug('could not tell the server which files changed', { reason: error.message })))
    })
  }

  /**
   * Re-plans, refuses a drifted hash and applies through `fs.applyPatch`. The nested call runs under a grant minted from
   * the outer approval, so the agent loop's re-run applies the very same edit; a refusal names the reason.
   */
  private static apply(
    deps: RefactorDeps,
    input: {
      readonly operationId: 'code.rename' | 'code.applyAction'
      readonly outerInput: unknown
      readonly planned: Planned
      readonly editHash: string
      readonly allowDelete: boolean | undefined
    },
  ) {
    return Effect.gen(function* () {
      const current = yield* Effect.orDie(WorkspaceEdits.editHashOf(input.planned.changes, deps.digestHex))
      if (current !== input.editHash)
        return yield* refusalReason(
          'stale',
          'the workspace changed since the preview, so this edit no longer matches',
          'Run the preview again and review the new diff; nothing was written.',
        )
      const deletes = input.planned.preview.deletes
      if (deletes && input.allowDelete !== true)
        return yield* refusalReason('deletes', 'the edit deletes a file', 'Confirm the person wants the file gone, then pass allowDelete: true.')
      const patch = WorkspaceEdits.patchOf(input.planned.changes, input.planned.fullFile)
      const patchInput = yield* Effect.orDie(Schema.decodeUnknownEffect(fsApplyPatch.input)(deletes ? { patch, allowDelete: true } : { patch }))
      const grant = yield* CurrentApproval
      const approver = deps.approvals?.approverOf(grant, { operationId: input.operationId, input: input.outerInput })
      // The nested fs.applyPatch call is admitted by a grant for exactly this patch, never by the outer approval alone.
      const nested = invoke(fsApplyPatch, patchInput)
      const granted =
        approver === undefined || deps.approvals === undefined
          ? nested
          : invoke(fsApplyPatch, patchInput).pipe(withApproval(deps.approvals.issue({ operationId: fsApplyPatch.id, input: patchInput, by: approver })))
      const applied = yield* granted.pipe(
        Effect.catchTag('ApprovalRequired', error =>
          Effect.fail(
            new ApprovalRequired({
              operationId: input.operationId,
              reason: `${input.operationId} writes ${input.planned.changes.length} file(s) through fs.applyPatch: ${error.reason}`,
              by: error.by,
              hint: 'Approve this call; it re-checks editHash and applies the same edit.',
            }),
          ),
        ),
        Effect.catchTags({
          PatchFailed: error => Effect.fail(refusalReason('patch-failed', error.message, error.hint)),
          FileExists: error => Effect.fail(refusalReason('patch-failed', `${error.path} already exists`, error.hint)),
          FileNotFound: error => Effect.fail(refusalReason('patch-failed', `${error.path} is missing`, error.hint)),
          NotAFile: error => Effect.fail(refusalReason('patch-failed', `${error.path} is not a file`, error.hint)),
          FileTooLarge: error => Effect.fail(refusalReason('patch-failed', `${error.path} is over the file size limit`, error.hint)),
          PathOutsideWorkspace: error => Effect.fail(refusalReason('patch-failed', `${error.path} leaves the workspace root`, error.hint)),
          FsFailure: error => Effect.fail(refusalReason('patch-failed', error.message, error.hint)),
        }),
      )
      yield* Refactor.filesChanged(deps, input.planned.changes)

      return applied
    })
  }

  /** `code.renamePreview`: what the server would rename, as a per-file diff and a pinning hash. */
  static renamePreview(deps: RefactorDeps, input: TargetInput & { readonly newName: string }) {
    return Effect.gen(function* () {
      const outcome = yield* Refactor.renamePlan(deps, input)
      if (outcome._tag === 'Note') return { preview: emptyPreview(), servers: noServers, note: outcome.note }
      if (outcome._tag === 'Failed') return yield* outcome.error

      const empty = outcome.planned.preview.editHash === null && outcome.planned.refused.length === 0
      return { preview: outcome.planned.preview, servers: outcome.servers, note: empty ? 'the rename changes nothing' : null }
    }).pipe(
      // A preview changes nothing and reports instead of failing: a missing server is a note the caller can act on.
      Effect.catchTag('CodeEditFailed', error => Effect.succeed({ preview: emptyPreview(), servers: noServers, note: `${error.message}. ${error.hint}` })),
      Effect.orDie,
      Effect.withSpan('language-server rename', { attributes: { operation: 'code.renamePreview' } }),
    )
  }

  /** `code.rename`: re-plans the rename, refuses a drifted hash and applies it through `fs.applyPatch`. */
  static rename(deps: RefactorDeps, input: TargetInput & { readonly newName: string; readonly editHash: string; readonly allowDelete?: boolean | undefined }) {
    return Effect.gen(function* () {
      const outcome = yield* Refactor.renamePlan(deps, input)
      if (outcome._tag === 'Note')
        return yield* refusalReason('nothing', outcome.note, 'Ask the server for a symbol it can rename, or edit the file with fs.edit.')
      if (outcome._tag === 'Failed') return yield* outcome.error
      if (outcome.planned.refused.length > 0)
        return yield* refusalReason(
          'refused',
          outcome.planned.refused[0]?.reason ?? 'the server edit cannot be applied',
          'Run code.renamePreview to see every refusal, fix the workspace, then preview again.',
        )
      if (outcome.planned.preview.editHash === null)
        return yield* refusalReason('nothing', 'the rename changes nothing', 'Check the position and the new name.')
      return yield* Refactor.apply(deps, {
        operationId: 'code.rename',
        outerInput: input,
        planned: outcome.planned,
        editHash: input.editHash,
        allowDelete: input.allowDelete,
      })
    }).pipe(Effect.withSpan('language-server rename', { attributes: { operation: 'code.rename' } }))
  }

  /** `code.actions`: what the server offers at a position, each with its preview or the reason it cannot run. */
  static actions(deps: RefactorDeps, input: Selection) {
    return Effect.gen(function* () {
      const outcome = yield* Refactor.actionsPlan(deps, input)
      if (outcome._tag === 'Note') return { actions: [], servers: noServers, note: outcome.note }
      if (outcome._tag === 'Failed') return yield* outcome.error

      return {
        actions: outcome.actions.map(action => ({
          title: action.title,
          kind: action.kind,
          preferred: action.preferred,
          applicable: action.applicable,
          reason: action.reason,
          preview: action.preview,
        })),
        servers: outcome.servers,
        note: null,
      }
    }).pipe(
      Effect.catchTag('CodeEditFailed', error => Effect.succeed({ actions: [], servers: noServers, note: `${error.message}. ${error.hint}` })),
      Effect.orDie,
      Effect.withSpan('language-server code-actions', { attributes: { operation: 'code.actions' } }),
    )
  }

  /** `code.applyAction`: finds the listed action by title, re-plans it and applies it through `fs.applyPatch`. */
  static applyAction(deps: RefactorDeps, input: Selection & { readonly title: string; readonly editHash: string; readonly allowDelete?: boolean | undefined }) {
    return Effect.gen(function* () {
      const outcome = yield* Refactor.actionsPlan(deps, input)
      if (outcome._tag === 'Note') return yield* refusalReason('nothing', outcome.note, 'Ask again where the server offers code actions.')
      if (outcome._tag === 'Failed') return yield* outcome.error
      const chosen = outcome.actions.find(action => action.title === input.title)
      if (chosen === undefined)
        return yield* refusalReason(
          'not-found',
          `the server no longer offers an action titled "${input.title}"`,
          'List them with code.actions and pass one of the titles it reports.',
        )
      if (!chosen.applicable)
        return yield* refusalReason('refused', chosen.reason ?? 'the action cannot be applied', 'Run code.actions to see every action and why it cannot run.')
      return yield* Refactor.apply(deps, {
        operationId: 'code.applyAction',
        outerInput: input,
        planned: {
          changes: chosen.changes,
          fullFile: chosen.fullFile,
          refused: [],
          preview: chosen.preview ?? emptyPreview(),
        },
        editHash: input.editHash,
        allowDelete: input.allowDelete,
      })
    }).pipe(Effect.withSpan('language-server code-actions', { attributes: { operation: 'code.applyAction' } }))
  }
}
