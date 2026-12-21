/**
 * Language-server navigation pinned to a commit: `code.definition`, `code.references`, `code.hover` and `code.outline`
 * (research/code-viewer-2026-12-20.md, slice 2). Each call asks `vcs.snapshot` for a folder that holds one side of a
 * source as its commit holds it, refuses to start a server on code nobody trusted, then asks the server that covers the
 * file in that folder. A snapshot's servers live in their own pool, so reading a pull request never stops the server a
 * thread is editing with. Every answer reports instead of failing when no server can answer; only a source that does not
 * resolve fails, with the source's own typed error.
 */
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { invoke, Kernel } from '@notrecode/kernel/kernel-service'
import { type CodeSource, type SourceSide, type SnapshotOwner, vcsSnapshot, vcsSnapshotRelease } from '@notrecode/workspace/vcs-source-contracts'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { type CodeIntelSettings, type CodeLocation, type CodeOutlineSymbol, type CodeReferenceFile, defaults, symbolKinds } from './contracts.ts'
import type { LspClient } from './lsp/client.ts'
import { type LspLocation, type LspOutlineSymbol, LspProtocol, type Range } from './lsp/protocol.ts'
import type { ServerPool } from './lsp/servers.ts'
import { WorkspacePaths } from './workspace.ts'

type Json = typeof Schema.Json.Type
const textLimitBytes = 1_000_000
const previewLimit = 200
/** Who holds the snapshots this plugin's servers run in. */
const ownerName = 'code-intel'

const noServers: ReadonlyArray<string> = []
const noLocations: ReadonlyArray<CodeLocation> = []
const noSymbols: ReadonlyArray<CodeOutlineSymbol> = []

type Feature = 'definition' | 'references' | 'hover' | 'documentSymbol'

const requests = {
  definition: { method: 'textDocument/definition', label: 'go to definition' },
  references: { method: 'textDocument/references', label: 'find references' },
  hover: { method: 'textDocument/hover', label: 'hover' },
  documentSymbol: { method: 'textDocument/documentSymbol', label: 'outline' },
} as const satisfies Record<Feature, { readonly method: string; readonly label: string }>

/** The part of the runtime's `trust.status` report navigation reads (the same read as the workspace recipe's). */
const TrustVerdict = Schema.Struct({ status: Schema.Literals(['trusted', 'untrusted', 'changed']) })
const decodeTrustVerdict = Schema.decodeUnknownOption(TrustVerdict)

export interface NavigationDeps {
  /** The live-workspace pool `code.diagnostics` and the refactors use: a snapshot that is the clean checkout itself reuses it. */
  readonly live: ServerPool
  /** Servers in exported snapshots, capped by `navigation.maxServers` and `navigation.maxMemoryMb`. */
  readonly snapshots: ServerPool
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly settings: CodeIntelSettings
  readonly owners: SnapshotOwners
}

interface PositionInput {
  readonly source: CodeSource
  readonly side: SourceSide
  readonly path: string
  readonly line: number
  readonly col: number
  readonly timeoutMs?: number | undefined
}

interface Answered {
  readonly commitId: string
  readonly side: SourceSide
  readonly partial: boolean
  readonly servers: ReadonlyArray<string>
  readonly note: string | null
  readonly hint: string | null
}

/** A document opened on the server that answers it, inside the snapshot folder. */
interface Opened {
  readonly client: LspClient
  readonly folder: string
  /** The live checkout an export links its dependency folders from; null when the folder is the checkout itself. */
  readonly live: string | null
  readonly uri: string
  readonly text: string
}

type Prepared = { readonly _tag: 'Note'; readonly answered: Answered } | { readonly _tag: 'Ready'; readonly answered: Answered; readonly opened: Opened }

/**
 * The snapshot owners this plugin registered, per snapshot folder: released when the last server in that folder stops,
 * so an export lives exactly as long as a server runs in it (plus whatever owners the viewer holds). Every request that
 * holds a folder counts until it settles, so a release a stopped server forked never removes the export a request on
 * the same commit is starting a server in.
 */
export class SnapshotOwners {
  private readonly byFolder = new Map<string, { readonly commitId: string; readonly owners: Map<string, SnapshotOwner>; readonly preparing: Set<symbol> }>()

  /** Holds `folder` for one request; the request settles its ticket when it is done with the folder. */
  hold(folder: string, commitId: string, owner: SnapshotOwner): symbol {
    const entry = this.byFolder.get(folder) ?? { commitId, owners: new Map<string, SnapshotOwner>(), preparing: new Set<symbol>() }
    entry.owners.set(`${owner.thread ?? ''}\u0000${owner.by}`, owner)
    const ticket = Symbol(folder)
    entry.preparing.add(ticket)
    this.byFolder.set(folder, entry)
    return ticket
  }

  /** The request behind `ticket` is done with `folder`: a server runs in it now, or nothing does and the folder goes. */
  settle(folder: string, ticket: symbol, inUse: () => boolean): Effect.Effect<void, never, Kernel> {
    return Effect.suspend(() => {
      this.byFolder.get(folder)?.preparing.delete(ticket)
      return this.release(folder, inUse)
    })
  }

  /**
   * Releases every owner this plugin holds on `folder` once no request is preparing in it and `inUse` (a server runs
   * there) says no, checked when the release runs, not when it was asked; an export nobody else holds is then removed.
   */
  release(folder: string, inUse: () => boolean): Effect.Effect<void, never, Kernel> {
    return Effect.suspend(() => {
      const entry = this.byFolder.get(folder)
      if (entry === undefined || entry.preparing.size > 0 || inUse()) return Effect.void
      this.byFolder.delete(folder)
      return Effect.forEach(
        [...entry.owners.values()],
        owner =>
          invoke(vcsSnapshotRelease, { commitId: entry.commitId, owner }).pipe(
            Effect.catchCause(cause => Effect.logDebug('could not release a code-intel snapshot owner', { cause: String(cause) })),
          ),
        { discard: true },
      )
    })
  }
}

/** The file a uri names, when it is a file uri. */
const pathFromUri = (uri: string): string | undefined => {
  if (!uri.startsWith('file:')) return undefined
  try {
    return decodeURIComponent(new URL(uri).pathname)
  } catch {
    return undefined
  }
}

/** Folders a snapshot links from the live checkout: what is in them is a dependency, not the repository's code. */
const dependencyFolders = new Set(['node_modules', 'target', '.venv'])

/**
 * A server's uri as a navigation path: relative to the snapshot folder when it is the repository's own file, else the
 * absolute path marked `external` (a library's declaration file, a dependency, anything a symlink resolved outside).
 */
export interface Place {
  readonly path: string
  readonly external: boolean
}

/** A repository-relative path, unless a dependency folder holds it at any depth (`plugins/x/node_modules/…`). */
const repositoryPlace = (relative: string, absolute: string): Place =>
  relative.split('/').some(segment => dependencyFolders.has(segment)) ? { path: absolute, external: true } : { path: relative, external: false }

/**
 * Where a server's uri lands outside the export but inside the live checkout, as a repository path: a pnpm workspace
 * link inside a linked `node_modules` resolves into the live checkout's package, not the commit's.
 */
const liveRelative = (input: { readonly folder: string; readonly live: string | null; readonly path: Path.Path; readonly absolute: string }) =>
  input.live === null || WorkspacePaths.locate({ root: input.folder, path: input.path, file: input.absolute }) !== undefined
    ? undefined
    : WorkspacePaths.locate({ root: input.live, path: input.path, file: input.absolute })?.relative

export const placeOf = (input: { readonly folder: string; readonly live?: string | null; readonly path: Path.Path; readonly uri: string }): Place => {
  const absolute = pathFromUri(input.uri)
  if (absolute === undefined) return { path: input.uri, external: true }
  const located = WorkspacePaths.locate({ root: input.folder, path: input.path, file: absolute })
  if (located !== undefined) return repositoryPlace(located.relative, absolute)
  // The same repository path, which the viewer reads at the commit; the answer says `partial`, since its lines came from the live file.
  const live = liveRelative({ folder: input.folder, live: input.live ?? null, path: input.path, absolute })
  if (live !== undefined) return repositoryPlace(live, absolute)

  return { path: absolute, external: true }
}

/** Whether a uri landed in the live checkout's own code rather than the commit's: the answer is then only `partial`. */
const readsLive = (input: { readonly folder: string; readonly live?: string | null; readonly path: Path.Path; readonly uri: string }) => {
  const absolute = pathFromUri(input.uri)
  if (absolute === undefined) return false
  const live = liveRelative({ folder: input.folder, live: input.live ?? null, path: input.path, absolute })
  return live !== undefined && !repositoryPlace(live, absolute).external
}

/** 0-based LSP range to the 1-based span every navigation answer uses (columns stay UTF-16 units). */
const spanOf = (range: Range) => ({
  line: range.start.line + 1,
  col: range.start.character + 1,
  endLine: range.end.line + 1,
  endCol: range.end.character + 1,
})

const kindOf = (kind: number): CodeOutlineSymbol['kind'] => symbolKinds[kind - 1] ?? 'variable'

const outlineOf = (symbol: LspOutlineSymbol): CodeOutlineSymbol => ({
  name: symbol.name,
  kind: kindOf(symbol.kind),
  detail: symbol.detail,
  line: symbol.at.line + 1,
  col: symbol.at.character + 1,
  endLine: Math.max(symbol.range.end.line, symbol.at.line) + 1,
  children: symbol.children.map(outlineOf),
})

export interface GroupedReferences {
  readonly files: ReadonlyArray<CodeReferenceFile>
  readonly total: number
  readonly truncated: boolean
}

/**
 * References grouped per file in file order: the file asked about first, then by path. `limit` caps the count over all
 * files; `previews` maps a file to its lines, so each reference carries its line's text.
 */
export const groupReferences = (input: {
  readonly places: ReadonlyArray<{ readonly path: string; readonly external: boolean; readonly range: Range }>
  readonly first: string
  readonly limit: number
  readonly lines: (path: string) => ReadonlyArray<string> | undefined
}): GroupedReferences => {
  const sorted = [...input.places].sort(
    (left, right) =>
      Number(right.path === input.first) - Number(left.path === input.first) ||
      left.path.localeCompare(right.path) ||
      left.range.start.line - right.range.start.line ||
      left.range.start.character - right.range.start.character,
  )
  const kept = sorted.slice(0, input.limit)
  const files: Array<{ path: string; external: boolean; references: Array<CodeReferenceFile['references'][number]> }> = []
  for (const place of kept) {
    const last = files[files.length - 1]
    const file = last !== undefined && last.path === place.path ? last : { path: place.path, external: place.external, references: [] }
    if (file !== last) files.push(file)
    const text = input.lines(place.path)?.[place.range.start.line] ?? ''
    file.references.push({ ...spanOf(place.range), preview: text.trim().slice(0, previewLimit) })
  }
  return { files, total: sorted.length, truncated: sorted.length > input.limit }
}

/** Whether the project may run a language server at all, from the runtime's `trust.status`; no trust model trusts all. */
const projectTrusted = Effect.fn('project trust')(function* (project: string): Effect.fn.Return<boolean, never, Kernel> {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('trust.status')))) return true
  const report = yield* kernel.invokeEncoded('trust.status', { project }).pipe(Effect.option)
  if (Option.isNone(report)) return false

  return Option.match(decodeTrustVerdict(report.value), { onNone: () => false, onSome: verdict => verdict.status === 'trusted' })
})

/** The thread a snapshot owner names: the change set's own thread, else the caller's. */
const ownerThread = Effect.fn('snapshot owner read')(function* (source: CodeSource) {
  const invocation = yield* CurrentInvocation

  return source._tag === 'ChangeSet' ? source.thread : (invocation.scope.thread ?? null)
})

const sourceArgument = (source: CodeSource) => `'${JSON.stringify(source).replaceAll("'", "'\\''")}'`

const timeoutOf = (deps: NavigationDeps, requested: number | undefined) => requested ?? deps.settings.navigation?.timeoutMs ?? defaults.navigationTimeoutMs

export class Navigation {
  /** A location the language server answered from the live checkout rather than the snapshot: its lines may differ at the commit. */
  static readonly readsLive = readsLive

  /**
   * The snapshot of one side, the trust checks and the document opened on its server; a `Note` says why nothing can
   * answer (navigation off, no snapshot operation, untrusted code, no server, a server without the feature).
   */
  private static prepare(deps: NavigationDeps, input: Omit<PositionInput, 'line' | 'col'>, feature: Feature) {
    return Effect.gen(function* () {
      const note = (answered: Omit<Answered, 'side'>): Prepared => ({ _tag: 'Note', answered: { ...answered, side: input.side } })
      if (deps.settings.navigation?.enabled === false)
        return note({
          commitId: '',
          partial: false,
          servers: [],
          note: 'language-server navigation is turned off',
          hint: 'Turn it on with `navigation.enabled: true` in the code-intel settings (`notre config edit`).',
        })
      const thread = yield* ownerThread(input.source)
      const owner = { thread, by: ownerName }
      const resolved = yield* invoke(vcsSnapshot, { source: input.source, side: input.side, owner }).pipe(
        Effect.map(snapshot => ({ _tag: 'Snapshot' as const, snapshot })),
        Effect.catchIf(
          error => error._tag === 'ResolutionError' && error.operationId === vcsSnapshot.id,
          () => Effect.succeed({ _tag: 'Missing' as const }),
        ),
      )
      if (resolved._tag === 'Missing')
        return note({
          commitId: '',
          partial: false,
          servers: [],
          note: 'no plugin answers vcs.snapshot, so there is no folder at that commit to run a language server in',
          hint: 'Enable the workspace plugin (`notre plugins enable workspace`).',
        })
      const snapshot = resolved.snapshot
      const base = { commitId: snapshot.commitId, partial: snapshot.partial, servers: noServers }
      const pool = snapshot.live ? deps.live : deps.snapshots
      // This plugin holds the export only while a server runs in it: an answer that starts none lets it go at once.
      if (snapshot.live) return yield* Navigation.opened(deps, input, feature, snapshot, base, pool)
      const ticket = deps.owners.hold(snapshot.path, snapshot.commitId, owner)
      return yield* Navigation.opened(deps, input, feature, snapshot, base, pool).pipe(
        Effect.ensuring(deps.owners.settle(snapshot.path, ticket, () => pool.roots().includes(snapshot.path))),
      )
    })
  }

  /** The trust checks and the document opened on the side's server, in a snapshot this request holds. */
  private static opened(
    deps: NavigationDeps,
    input: Omit<PositionInput, 'line' | 'col'>,
    feature: Feature,
    snapshot: typeof vcsSnapshot.output.Type,
    base: Pick<Answered, 'commitId' | 'partial' | 'servers'>,
    pool: NavigationDeps['snapshots'],
  ) {
    return Effect.gen(function* () {
      const note = (answered: Omit<Answered, 'side'>): Prepared => ({ _tag: 'Note', answered: { ...answered, side: input.side } })

      if (!snapshot.trusted)
        return note({
          ...base,
          note: "this commit comes from a pull request (a fork's, or only fetched pull-request refs hold it) nobody trusted yet, and a language server runs the project's build scripts and plugins, so none was started",
          hint: `Read the change first, then trust this head: \`notre vcs source trust --source ${sourceArgument(input.source)} --confirm\`.`,
        })
      if (!(yield* projectTrusted(snapshot.root)))
        return note({
          ...base,
          note: 'this project is not trusted, and a language server runs its build scripts and plugins, so none was started',
          hint: `Review the project's .notrecode folder, then run \`notre trust grant\` in ${snapshot.root}.`,
        })
      const located = WorkspacePaths.locate({ root: snapshot.path, path: deps.path, file: input.path })
      const text =
        located === undefined ? undefined : yield* WorkspacePaths.readSmallText({ fs: deps.fs, absolute: located.absolute, limitBytes: textLimitBytes })
      if (located === undefined || text === undefined)
        return note({
          ...base,
          note: `${input.path} is not a file of at most 1 MiB in commit ${snapshot.commitId.slice(0, 12)}`,
          hint: 'Pass a repository-relative path the source changed or holds (`notre vcs resolveSource` lists them).',
        })
      const found = yield* pool.clientForFile({ root: snapshot.path, file: located.absolute, warm: input.side === 'head' })
      if (found._tag === 'Unavailable')
        return note({ ...base, note: found.reason, hint: 'Configure a language server for this file under code-intel `servers` (`notre config edit`).' })
      const servers = [found.server.language]
      if (!found.client.features[feature])
        return note({
          ...base,
          servers,
          note: `the ${found.server.language} language server does not answer ${requests[feature].label} (${requests[feature].method})`,
          hint: 'Point code-intel `servers` at a server that does, such as typescript-language-server for TypeScript.',
        })
      const uri = yield* WorkspacePaths.uriOf({ path: deps.path, absolute: located.absolute })
      const languageId = found.server.languageIds[deps.path.extname(located.absolute).toLowerCase()] ?? found.server.language
      const synced = yield* found.client.sync({ uri, languageId, text }).pipe(
        Effect.map(() => undefined),
        Effect.catch(error => Effect.succeed(error)),
      )
      if (synced !== undefined) return note({ ...base, servers, note: synced.message, hint: synced.hint })

      return {
        _tag: 'Ready',
        answered: { ...base, side: input.side, servers, note: null, hint: null },
        opened: { client: found.client, folder: snapshot.path, live: snapshot.live ? null : snapshot.root, uri, text },
      } satisfies Prepared
    })
  }

  /** One request to the server, its failure (a timeout, a crash, a refusal) turned into the answer's note and hint. */
  private static ask(
    deps: NavigationDeps,
    input: {
      readonly ready: Extract<Prepared, { _tag: 'Ready' }>
      readonly feature: Feature
      readonly params: { readonly [key: string]: Json }
      readonly timeoutMs: number | undefined
    },
  ) {
    return input.ready.opened.client
      .request({
        method: requests[input.feature].method,
        params: { textDocument: { uri: input.ready.opened.uri }, ...input.params },
        timeoutMs: timeoutOf(deps, input.timeoutMs),
      })
      .pipe(
        Effect.map(result => ({ _tag: 'Answer' as const, result })),
        Effect.catch(error => Effect.succeed({ _tag: 'Failed' as const, note: error.message, hint: error.hint })),
      )
  }

  private static position(input: PositionInput) {
    return { position: { line: input.line - 1, character: input.col - 1 } }
  }

  /** `code.definition`. */
  static definition(deps: NavigationDeps, input: PositionInput) {
    return Effect.gen(function* () {
      const prepared = yield* Navigation.prepare(deps, input, 'definition')
      if (prepared._tag === 'Note') return { ...prepared.answered, locations: noLocations }
      const answer = yield* Navigation.ask(deps, { ready: prepared, feature: 'definition', params: Navigation.position(input), timeoutMs: input.timeoutMs })
      if (answer._tag === 'Failed') return { ...prepared.answered, note: answer.note, hint: answer.hint, locations: [] }
      const found = LspProtocol.locations(answer.result)
      const at = { folder: prepared.opened.folder, live: prepared.opened.live, path: deps.path }
      const locations = found.map((location: LspLocation) => ({ ...placeOf({ ...at, uri: location.uri }), ...spanOf(location.range) }))
      yield* Effect.annotateCurrentSpan({ locations: locations.length })
      const partial = prepared.answered.partial || found.some(location => readsLive({ ...at, uri: location.uri }))

      return { ...prepared.answered, partial, locations }
    }).pipe(Effect.withSpan('language-server definition', { attributes: { operation: 'code.definition', side: input.side } }))
  }

  /** `code.references`. */
  static references(deps: NavigationDeps, input: PositionInput & { readonly includeDeclaration?: boolean | undefined; readonly limit?: number | undefined }) {
    return Effect.gen(function* () {
      const empty: GroupedReferences = { files: [], total: 0, truncated: false }
      const prepared = yield* Navigation.prepare(deps, input, 'references')
      if (prepared._tag === 'Note') return { ...prepared.answered, ...empty }
      const answer = yield* Navigation.ask(deps, {
        ready: prepared,
        feature: 'references',
        params: { ...Navigation.position(input), context: { includeDeclaration: input.includeDeclaration ?? true } },
        timeoutMs: input.timeoutMs,
      })
      if (answer._tag === 'Failed') return { ...prepared.answered, note: answer.note, hint: answer.hint, ...empty }
      const found = LspProtocol.locations(answer.result)
      const at = { folder: prepared.opened.folder, live: prepared.opened.live, path: deps.path }
      const places = found.map(location => ({ ...placeOf({ ...at, uri: location.uri }), range: location.range }))
      const partial = prepared.answered.partial || found.some(location => readsLive({ ...at, uri: location.uri }))
      // Each file's text is read once, for the previews; the asked file is the text the server was handed.
      const texts = new Map<string, ReadonlyArray<string>>()
      const self = WorkspacePaths.locate({ root: prepared.opened.folder, path: deps.path, file: input.path })?.relative ?? input.path
      texts.set(self, prepared.opened.text.split('\n'))
      yield* Effect.forEach(
        new Set(places.map(place => place.path)),
        file =>
          Effect.gen(function* () {
            if (texts.has(file)) return
            const absolute = deps.path.isAbsolute(file) ? file : deps.path.join(prepared.opened.folder, file)
            const text = yield* WorkspacePaths.readSmallText({ fs: deps.fs, absolute, limitBytes: textLimitBytes })
            if (text !== undefined) texts.set(file, text.split('\n'))
          }),
        { concurrency: 4, discard: true },
      )
      const grouped = groupReferences({ places, first: self, limit: input.limit ?? defaults.referencesLimit, lines: file => texts.get(file) })
      yield* Effect.annotateCurrentSpan({ references: grouped.total, files: grouped.files.length })

      return { ...prepared.answered, partial, ...grouped }
    }).pipe(Effect.withSpan('language-server references', { attributes: { operation: 'code.references', side: input.side } }))
  }

  /** `code.hover`. */
  static hover(deps: NavigationDeps, input: PositionInput) {
    return Effect.gen(function* () {
      const prepared = yield* Navigation.prepare(deps, input, 'hover')
      if (prepared._tag === 'Note') return { ...prepared.answered, markdown: null, range: null }
      const answer = yield* Navigation.ask(deps, { ready: prepared, feature: 'hover', params: Navigation.position(input), timeoutMs: input.timeoutMs })
      if (answer._tag === 'Failed') return { ...prepared.answered, note: answer.note, hint: answer.hint, markdown: null, range: null }
      const hover = LspProtocol.hover(answer.result)

      return { ...prepared.answered, markdown: hover.markdown, range: hover.range === null ? null : spanOf(hover.range) }
    }).pipe(Effect.withSpan('language-server hover', { attributes: { operation: 'code.hover', side: input.side } }))
  }

  /** `code.outline`. */
  static outline(deps: NavigationDeps, input: Omit<PositionInput, 'line' | 'col'>) {
    return Effect.gen(function* () {
      const prepared = yield* Navigation.prepare(deps, input, 'documentSymbol')
      if (prepared._tag === 'Note') return { ...prepared.answered, symbols: noSymbols }
      const answer = yield* Navigation.ask(deps, { ready: prepared, feature: 'documentSymbol', params: {}, timeoutMs: input.timeoutMs })
      if (answer._tag === 'Failed') return { ...prepared.answered, note: answer.note, hint: answer.hint, symbols: [] }
      const symbols = LspProtocol.outline(answer.result).map(outlineOf)
      yield* Effect.annotateCurrentSpan({ symbols: symbols.length })

      return { ...prepared.answered, symbols }
    }).pipe(Effect.withSpan('language-server outline', { attributes: { operation: 'code.outline', side: input.side } }))
  }
}
