import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle, type KernelShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Host } from '@notrecode/host'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { migrate } from '@notrecode/storage'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { entries as catalogRows } from './exposures.ts'
import { pastSessionsPanel } from './ui-metadata.ts'
import {
  type Message,
  messagesList,
  type MessagePart,
  type ParticipantRef,
  threadExportFormat,
  threadsCreate,
  threadsGet,
  threadsImport,
  threadsList,
  threadsDelete,
  threadsRename,
} from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Clock, Config, Effect, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type IndexReport,
  operations,
  SessionImportUnsupported,
  sessionsEnable,
  sessionsImport,
  sessionsImportRecent,
  sessionsIndex,
  type SessionSource,
  sessionSources,
  SessionNotFound,
  sessionsSearch,
  sessionsShow,
  sessionsSources,
  type SessionSummary,
  SessionsSettings,
  type SourceStatus,
} from './contracts.ts'
import type { ParsedSession } from './formats.ts'
import { makeLanes } from './lanes.ts'
import { redact, redactPart } from './redact-part.ts'
import { rankSessions, snippetOf } from './rank.ts'
import { type Candidate, defaultRoots, type FileSource, makeDiscovery, profileRoots } from './sources.ts'
import { type IndexedSession, makeStore, migrations, queryWords } from './store.ts'

const labels = { claude: 'Claude Code', codex: 'Codex', opencode: 'opencode', pi: 'pi', dsh: 'DSH', notrecode: 'notrecode threads' } satisfies Readonly<
  Record<SessionSource, string>
>

/** No candidates: what the thread source contributes when the threads contract is absent. */
const noCandidates: ReadonlyArray<Candidate> = []

/** Only notrecode's own threads are indexed until the user enables another tool's source. */
const enabledByDefault = (source: SessionSource) => source === 'notrecode'

const Account = Schema.Struct({ kind: Schema.String, host: Schema.String, profileDir: Schema.NullOr(Schema.String) })
const decodeAccounts = Schema.decodeUnknownEffect(Schema.Array(Account))

const isFileSource = (source: SessionSource): source is FileSource => source !== 'notrecode'

const toolText = (part: MessagePart) => {
  if (part._tag !== 'ToolResult') return ''
  const output = JSON.stringify(part.output) ?? ''
  return output.length <= 8_000 ? output : output.slice(0, 8_000)
}

/** A notrecode thread as an archived session: human text is the user's, everything else the assistant's, tool results tool output. */
const threadSession = (
  thread: { readonly id: string; readonly title: string; readonly createdAt: number; readonly updatedAt: number },
  messages: ReadonlyArray<Message>,
): ParsedSession => ({
  nativeId: thread.id,
  title: thread.title,
  cwd: undefined,
  startedAt: thread.createdAt,
  updatedAt: thread.updatedAt,
  messages: messages.flatMap(message => {
    const said = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')
    const tools = message.parts
      .map(toolText)
      .filter(text => text !== '')
      .join('\n')
    return [
      ...(said.trim() === '' ? [] : [{ role: message.author.kind === 'human' ? ('user' as const) : ('assistant' as const), text: said, at: message.at }]),
      ...(tools === '' ? [] : [{ role: 'tool' as const, text: tools, at: message.at }]),
    ]
  }),
  turns: messages.map(message => ({ role: message.author.kind === 'human' ? 'user' : 'assistant', at: message.at, parts: message.parts })),
})

/**
 * The searchable archive of agent sessions: Claude Code, Codex, opencode and pi session files (read only, per account
 * profile too) and notrecode's own threads, in one SQLite FTS5 index rebuilt from the raw files. Setup needs the
 * `SqlClient`, `FileSystem` and `Path` the entry point provides.
 */
export const sessionsPlugin = (options: SessionsSettings = {}) =>
  definePlugin({
    id: 'sessions',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(SessionsSettings)(options)
      const sql = yield* SqlClient.SqlClient
      const path = yield* Path.Path
      yield* migrate({ plugin: 'sessions', migrations })
      const store = makeStore(sql)
      const fts = yield* store.prepareFts
      const lanes = yield* makeLanes
      const discovery = yield* makeDiscovery
      const batchSize = settings.batchSize ?? 20
      const home = settings.home ?? Option.getOrUndefined(yield* Config.option(Config.String('HOME')))
      // An explicit home is a whole user home: the environment's XDG directories and another harness's variables belong
      // to the real one, so a test that names a scratch home gets that scratch home's layout and nothing else.
      const env = settings.home === undefined ? yield* InstallationDirectories.environment : { HOME: settings.home }
      const platform = (yield* Host).platform

      const enabledOf = Effect.gen(function* () {
        const rows = yield* store.sources

        const chosen = new Map(rows.map(row => [row.source, row]))
        return (source: SessionSource) => {
          const row = chosen.get(source)
          return row === undefined ? (settings.sources?.[source]?.enabled ?? enabledByDefault(source)) : row.enabled === 1
        }
      })

      /** Default directories, configured ones, and every local AI-account profile's (when ai-accounts is loaded). */
      const rootsOf = (source: FileSource) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const configured = settings.sources?.[source]?.roots ?? []
          const defaults = home === undefined ? [] : defaultRoots({ env, platform, path })[source]
          const accounts = Option.isNone(yield* Effect.option(kernel.operation('accounts.list')))
            ? []
            : yield* kernel.invokeEncoded('accounts.list', {}).pipe(
                Effect.flatMap(decodeAccounts),
                Effect.orElseSucceed((): ReadonlyArray<typeof Account.Type> => []),
              )

          const profiles = accounts.flatMap(account =>
            account.host !== 'local' || account.profileDir === null
              ? []
              : profileRoots({ kind: account.kind, profileDir: account.profileDir, path }).flatMap(entry => (entry.source === source ? [entry.root] : [])),
          )
          return [...new Set([...defaults, ...configured, ...profiles])]
        })

      const statusOf = (source: SessionSource) =>
        Effect.gen(function* () {
          const enabled = (yield* enabledOf)(source)
          const counts = yield* store.counts
          const row = (yield* store.sources).find(entry => entry.source === source)
          const sessions = counts.find(entry => entry.source === source)?.total ?? 0
          const roots = isFileSource(source) ? yield* rootsOf(source) : []

          const hint = !enabled
            ? `Disabled: ${labels[source]} sessions are not read. Enable with \`notre sessions enable ${source}\` (sessions.enable), then \`notre sessions index\`.`
            : row?.last_indexed_at == null
              ? `Enabled, not indexed yet: run \`notre sessions index --source ${source}\` (sessions.index).`
              : 'Indexed; `notre sessions index` picks up what changed since.'
          const status: SourceStatus = { source, enabled, roots, sessions, lastIndexedAt: row?.last_indexed_at ?? null, hint }
          return status
        })

      const loadThread = (kernel: KernelShape, thread: Parameters<typeof threadSession>[0]) =>
        Effect.gen(function* () {
          const after = (yield* store.threadPosition(`notrecode:${thread.id}`))?.last_seq ?? null
          const messages = yield* threadMessages(kernel, thread.id, after ?? undefined)

          return {
            ...threadSession(thread, messages),
            threadRange: { after, last: messages.at(-1)?.seq ?? after },
          }
        })

      /** notrecode threads, newest first, through the threads contract (never its tables). */
      const threadCandidates = Effect.gen(function* () {
        const kernel = yield* Kernel
        if (Option.isNone(yield* Effect.option(kernel.operation(threadsList.id)))) return noCandidates
        const candidates: Array<Candidate> = []
        let cursor: string | undefined
        while (true) {
          const page = yield* kernel.invoke(
            threadsList,
            cursor === undefined ? { limit: 200, includeArchived: true } : { limit: 200, includeArchived: true, cursor },
          )
          for (const thread of page.threads)
            candidates.push({
              path: `notrecode:${thread.id}`,
              fingerprint: String(thread.updatedAt),
              modifiedAt: thread.updatedAt,
              load: loadThread(kernel, thread),
            })
          if (page.next === null) return candidates
          cursor = page.next
        }
      }).pipe(Effect.mapError(error => ({ message: `threads could not be listed: ${error._tag}` })))

      const threadMessages = (kernel: KernelShape, threadId: string, after?: number) =>
        MessagePages.whole(input => kernel.invoke(messagesList, input), {
          query: { thread: threadId },
          after,
          why: 'read the conversation from the archive cursor, or from the start for a full transcript',
        }).pipe(Effect.mapError(error => ({ message: `thread ${threadId} could not be read: ${error._tag}` })))

      const toIndexed = (source: SessionSource, candidate: Candidate, parsed: ParsedSession): IndexedSession => {
        const firstUser = parsed.messages.find(message => message.role === 'user')?.text ?? ''
        const title = (parsed.title ?? firstUser).replace(/\s+/gu, ' ').trim()
        return {
          key: `${source}:${parsed.nativeId}`,
          source,
          path: candidate.path,
          fingerprint: candidate.fingerprint,
          threadRange: parsed.threadRange,
          title: redact(title === '' ? `${labels[source]} session ${parsed.nativeId}` : title.slice(0, 200)),
          cwd: parsed.cwd ?? null,
          startedAt: parsed.startedAt ?? null,
          updatedAt: parsed.updatedAt ?? parsed.startedAt ?? 0,
          messages: parsed.messages.map(message => ({ role: message.role, text: message.text })),
        }
      }

      const indexSource = (
        source: SessionSource,
        report: { -readonly [K in keyof IndexReport]: IndexReport[K] extends number ? number : Array<IndexReport['failed'][number]> },
      ) =>
        Effect.gen(function* () {
          const found = isFileSource(source)
            ? yield* discovery.discover(source, yield* rootsOf(source))
            : { candidates: yield* threadCandidates.pipe(Effect.orElseSucceed((): ReadonlyArray<Candidate> => [])), unsupported: 0 }
          report.unsupported += found.unsupported
          const known = new Map((yield* store.files(source)).map(row => [row.path, row]))
          const present = new Set(found.candidates.map(candidate => candidate.path))
          const changed = found.candidates.filter(candidate => known.get(candidate.path)?.fingerprint !== candidate.fingerprint)
          report.scanned += found.candidates.length
          report.unchanged += found.candidates.length - changed.length
          // Progress on stderr, for an index long enough that a silent command looks hung; a small one stays silent.
          const progress = changed.length > batchSize
          if (progress) yield* Effect.logInfo(`sessions index ${source}: ${changed.length} changed files`)
          let written = 0
          for (let start = 0; start < changed.length; start += batchSize) {
            const batch = changed.slice(start, start + batchSize)
            written += batch.length
            yield* lanes.batch(
              Effect.forEach(
                batch,
                candidate =>
                  Effect.gen(function* () {
                    const parsed = yield* candidate.load
                    if (parsed === undefined) return
                    yield* store.write(toIndexed(source, candidate, parsed), fts, yield* Clock.currentTimeMillis)
                    report.indexed += 1
                  }).pipe(
                    Effect.catch(error =>
                      Effect.sync(() => {
                        report.failed.push({ path: candidate.path, reason: error.message })
                      }),
                    ),
                  ),
                { discard: true },
              ),
            )
            if (progress) yield* Effect.logInfo(`sessions index ${source}: ${written}/${changed.length} files`)
          }
          const gone = [...known.values()].filter(row => !present.has(row.path)).map(row => row.key)
          if (gone.length > 0) yield* store.remove(gone, fts)
          report.removed += gone.length
          // Only an enabled source reaches this far, so the row it writes stays enabled: recording the source's
          // *default* would switch a source the user enabled in config off after its first pass.
          yield* store.markIndexed(source, yield* Clock.currentTimeMillis, true)
        }).pipe(Effect.withSpan('sessions index', { attributes: { source } }))

      const indexAll = (input: typeof sessionsIndex.input.Type) =>
        lanes.bulk(
          Effect.gen(function* () {
            const enabled = yield* enabledOf
            const failed: Array<IndexReport['failed'][number]> = []
            const report = { scanned: 0, indexed: 0, unchanged: 0, removed: 0, unsupported: 0, failed }
            const chosen = input.source === undefined ? sessionSources : [input.source]
            for (const source of sessionSources) {
              // A disabled source keeps nothing in the index.
              if (!enabled(source)) {
                if (input.source === undefined || input.source === source) yield* store.clear(source, fts)
                continue
              }
              if (!chosen.includes(source)) continue
              if (input.rebuild === true) yield* store.clear(source, fts)
              yield* indexSource(source, report)
            }

            return report satisfies IndexReport
          }),
        )

      /**
       * Opt-in: bring the archive up to date on a timer, through the kernel as the `sessions-index` automation, so
       * guards, budgets and observers see it like any other call. The first run is at boot; `indexAll` keeps a
       * scheduled pass in the bulk lane, so an interactive search still goes first.
       */
      if (settings.indexMinutes !== undefined) {
        const handle = yield* KernelHandle
        const index = Effect.flatMap(handle.ready, kernel =>
          kernel
            .invoke(sessionsIndex, {})
            .pipe(withInvocation({ participant: { id: 'automation:sessions-index', kind: 'automation' }, scope: {}, correlationId: 'sessions-index' })),
        )
        yield* Effect.forkScoped(
          index.pipe(
            Effect.catchCause(cause => Effect.logWarning('sessions: a scheduled index failed; the next one retries', { cause: String(cause) })),
            repeatWhileCurrent(handle, `${settings.indexMinutes} minutes`),
          ),
        )
      }

      const notFound = (id: string) =>
        new SessionNotFound({ id, hint: 'Search with `notre sessions search <words>` for an id; run `notre sessions index` if the session is new.' })

      /** The session read again from its raw file (or its thread), with its index summary. */
      const loadSession = (id: string) =>
        Effect.gen(function* () {
          const summary = yield* store.summary(id)
          if (summary === undefined) return yield* notFound(id)
          if (summary.source === 'notrecode') {
            const kernel = yield* Kernel
            const threadId = id.slice('notrecode:'.length)
            const messages = yield* threadMessages(kernel, threadId).pipe(Effect.mapError(() => notFound(id)))
            return {
              summary,
              parsed: threadSession({ id: threadId, title: summary.title, createdAt: summary.startedAt ?? 0, updatedAt: summary.updatedAt }, messages),
            }
          }
          const file = summary.path
          if (file === null || !isFileSource(summary.source)) return yield* notFound(id)
          const parsed = yield* discovery.loadOne(summary.source, file).pipe(Effect.mapError(() => notFound(id)))
          if (parsed === undefined) return yield* notFound(id)

          return { summary, parsed }
        })

      /** The indexed matches of one query: the hits a search answers, and whether a bulk pass is still filling the index. */
      const matchesFor = (words: ReadonlyArray<string>, source: SessionSource | undefined, limit: number | undefined) =>
        Effect.gen(function* () {
          const matches = yield* store.match({ words, source, fts })
          const keys = [...new Set(matches.map(match => match.key))]
          const summaries = new Map((yield* store.summaries(keys)).map(summary => [summary.id, summary]))

          const ranked = rankSessions({ matches, words, updatedAt: key => summaries.get(key)?.updatedAt ?? 0 })
          const hits = ranked.slice(0, limit ?? 20).flatMap(entry => {
            const session = summaries.get(entry.key)
            return session === undefined ? [] : [{ session, snippet: redact(snippetOf(entry.best.text, words)), matches: entry.matches, words: entry.words }]
          })
          return { hits, indexing: yield* lanes.indexing }
        })

      /**
       * Whether a pass would change the NOTREcode rows: a thread the archive does not hold, or one whose fingerprint moved.
       * It is the pass's own comparison (`indexSource`), read without writing, so the answer is exact rather than a guess
       * from timestamps (a renamed thread keeps the time it was created).
       */
      const threadsBehind = Effect.gen(function* () {
        const candidates = yield* threadCandidates.pipe(Effect.orElseSucceed((): ReadonlyArray<Candidate> => []))
        if (candidates.length === 0) return false
        const known = new Map((yield* store.files('notrecode')).map(row => [row.path, row.fingerprint]))

        return candidates.some(candidate => known.get(candidate.path) !== candidate.fingerprint)
      })

      /**
       * A query answers from the index. A miss on an archive behind on NOTREcode threads reads what changed in those
       * threads first, then answers the same query again (daily-driver report 2026-12-08, M1): a thread made a minute
       * ago is found without the person knowing `sessions.index`, and a second miss costs nothing, since the pass just
       * ran. It reads only notrecode's own threads, never another tool's session files, and never rebuilds the archive.
       */
      const searchSessions = (input: typeof sessionsSearch.input.Type) =>
        Effect.gen(function* () {
          const words = queryWords(input.query)
          const answer = () => lanes.interactive(matchesFor(words, input.source, input.limit)).pipe(Effect.withSpan('sessions search'))
          const first = yield* answer()
          if (first.hits.length > 0) return first
          // A pass over notrecode's threads cannot make another tool's session appear.
          if (input.source !== undefined && input.source !== 'notrecode') return first
          if (!(yield* lanes.interactive(threadsBehind))) return first
          const failed: Array<IndexReport['failed'][number]> = []
          const report = { scanned: 0, indexed: 0, unchanged: 0, removed: 0, unsupported: 0, failed }
          yield* lanes.bulk(indexSource('notrecode', report))
          return yield* answer()
        })

      const importSession = (input: typeof sessionsImport.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const caller = yield* CurrentInvocation
          const { summary, parsed } = yield* loadSession(input.id)
          if (summary.source === 'notrecode')
            return yield* new SessionImportUnsupported({ id: input.id, hint: 'It is already a notrecode thread: open it, or fork it with threads.fork.' })
          // DSH's projection cache holds an outline of each turn, not the conversation: importing it would make a thread
          // that looks complete and is not.
          if (summary.source === 'dsh')
            return yield* new SessionImportUnsupported({
              id: input.id,
              hint: 'DSH keeps every message itself: read it here live with `notre config set sessions.dshLive true`, or open it in DSH.',
            })
          // The same session imports once: a second call returns the thread the first one made, unless `again`. A thread
          // the user deleted falls through, as `threads.get` reports it missing.
          const previous = input.again === true ? undefined : yield* store.importOf(summary.id)
          if (previous !== undefined) {
            const existing = yield* kernel.invoke(threadsGet, { thread: previous }).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(undefined)))
            if (existing !== undefined) return existing
          }
          const me: ParticipantRef = { id: caller.participant.id, kind: caller.participant.kind, installation: caller.participant.installation ?? null }
          const agent: ParticipantRef = { id: `agent:${summary.source === 'claude' ? 'claude-code' : summary.source}`, kind: 'agent', installation: null }
          const now = yield* Clock.currentTimeMillis
          // The source id stays visible as `importedFrom.threadId` on the thread `threads.import` makes.
          const threadId = `imported:${summary.id}`
          const startedAt = summary.startedAt ?? summary.updatedAt
          const messages: Array<Message> = parsed.turns.map((turn, index) => ({
            id: `${threadId}:${index + 1}`,
            thread: threadId,
            seq: index + 1,
            parts: turn.parts.map(redactPart),
            author: turn.role === 'user' ? me : agent,
            onBehalfOf: turn.role === 'user' ? null : me,
            correlationId: `sessions.import:${summary.id}`,
            at: turn.at ?? startedAt,
          }))
          const thread = yield* kernel
            .invoke(threadsImport, {
              asNew: true,
              document: {
                format: threadExportFormat,
                version: 1,
                exportedAt: now,
                thread: {
                  id: threadId,
                  title: summary.title.slice(0, 200),
                  project: null,
                  createdBy: me,
                  createdAt: startedAt,
                  updatedAt: summary.updatedAt,
                  archivedAt: null,
                  forkedFrom: null,
                  importedFrom: null,
                },
                messages,
              },
            })
            .pipe(
              // The document names no thread stored here (`imported:<session>`), the one thing an import is refused for.
              Effect.catchTag('ThreadParentRefused', Effect.die),
            )
          yield* store.recordImport(summary.id, thread.id, now)

          return thread
        }).pipe(Effect.withSpan('sessions import'))

      /**
       * The newest sessions of other tools that were never imported, newest first, without indexing the archive first:
       * a file already indexed and unchanged is known from its row, and only the newest unread files are read at all.
       * A file that cannot be read is skipped with a warning, so one oversized transcript never blocks the import.
       */
      const newestNeverImported = (input: { readonly limit: number; readonly source: SessionSource | undefined }) =>
        Effect.gen(function* () {
          const enabled = yield* enabledOf
          const chosen = input.source === undefined ? [...sessionSources] : [input.source]
          const sources = chosen.filter(isFileSource).filter(enabled)
          const found = yield* Effect.forEach(sources, source =>
            Effect.gen(function* () {
              const discovered = yield* discovery.discover(source, yield* rootsOf(source))

              return { source, candidates: discovered.candidates }
            }),
          )
          const imported = new Set(yield* store.importedKeys)
          const known = new Map<SessionSource, ReadonlyMap<string, { readonly key: string; readonly fingerprint: string }>>()
          yield* Effect.forEach(sources, source => Effect.map(store.files(source), rows => known.set(source, new Map(rows.map(row => [row.path, row])))), {
            discard: true,
          })
          const picked = new Set<string>()
          const read: Array<string> = []
          const newestFirst = found
            .flatMap(({ source, candidates }) => candidates.map(candidate => ({ source, candidate })))
            .sort((left, right) => right.candidate.modifiedAt - left.candidate.modifiedAt)
          // The pick is inherently sequential: newest first, and it stops at the limit, skipping imports as it learns them.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the order decides which files are read
          for (const { source, candidate } of newestFirst) {
            if (read.length >= input.limit) break
            const indexed = known.get(source)?.get(candidate.path)
            if (indexed !== undefined && indexed.fingerprint === candidate.fingerprint) {
              if (imported.has(indexed.key) || picked.has(indexed.key)) continue
              picked.add(indexed.key)
              read.push(indexed.key)
              continue
            }
            const parsed = yield* candidate.load.pipe(
              Effect.catch(error => Effect.as(Effect.logWarning(`sessions importRecent skipped ${candidate.path}: ${error.message}`), undefined)),
            )
            if (parsed === undefined) continue
            const key = `${source}:${parsed.nativeId}`
            if (imported.has(key) || picked.has(key)) continue
            yield* store.write(toIndexed(source, candidate, parsed), fts, yield* Clock.currentTimeMillis)
            picked.add(key)
            read.push(key)
          }

          return read
        })

      const importRecent = (input: typeof sessionsImportRecent.input.Type) =>
        Effect.gen(function* () {
          const recent = yield* newestNeverImported({ limit: input.limit ?? 3, source: input.source })
          const imported = yield* Effect.forEach(recent, session => Effect.map(importSession({ id: session }), thread => ({ session, thread })))

          return { imported }
        }).pipe(Effect.withSpan('sessions import recent', { attributes: { limit: input.limit ?? 3 } }))

      /**
       * A notrecode thread in the archive as soon as it exists (daily-driver report 2026-12-08, M1): created or renamed,
       * its row and title are searchable at once, without a person having to know `notre sessions index` for a thread they
       * made a minute ago. The fingerprint is a marker no index pass computes, so the next pass reads the conversation in
       * rather than trusting a title-only row. A source a person turned off stays out of the index.
       */
      const indexThread = (thread: { readonly id: string; readonly title: string; readonly createdAt: number; readonly updatedAt: number }, renamed: boolean) =>
        Effect.gen(function* () {
          if (!(yield* enabledOf)('notrecode')) return
          const key = `notrecode:${thread.id}`
          const at = yield* Clock.currentTimeMillis
          const row = {
            key,
            path: key,
            fingerprint: `pending:${thread.updatedAt}`,
            title: thread.title,
            cwd: null,
            startedAt: thread.createdAt,
            updatedAt: thread.updatedAt,
          }
          if (renamed) return yield* store.renameThread(row, at)
          return yield* store.setThread(row, at)
        }).pipe(
          // The archive is derived data: a write that fails costs a stale row the next pass re-reads, never the thread call.
          Effect.catchTag('SessionsStorageFailure', error =>
            Effect.logWarning(`sessions: the archive did not take ${thread.title}: ${error.message}; the next sessions.index reads it in`),
          ),
          Effect.withSpan(renamed ? 'sessions index renamed thread' : 'sessions index new thread'),
        )

      // `whenLoaded`: the archive loads without the threads plugin, as it always has (its file sources do not need it).
      return [
        whenLoaded(exposeTools({ name: 'sessions-catalog', defaults: true, entries: catalogRows })),
        whenLoaded(
          contribute(threadsCreate).observe({
            name: 'sessions-index-new-thread',
            tap: event => (event._tag === 'Succeeded' && event.output.temporary !== true ? indexThread(event.output, false) : Effect.void),
          }),
        ),
        whenLoaded(
          contribute(threadsRename).observe({
            name: 'sessions-index-renamed-thread',
            tap: event => (event._tag === 'Succeeded' && event.output.temporary !== true ? indexThread(event.output, true) : Effect.void),
          }),
        ),
        // A purged thread leaves the archive with its messages: a search never offers a session that no longer opens.
        whenLoaded(
          contribute(threadsDelete).observe({
            name: 'sessions-drop-purged-threads',
            tap: event =>
              event._tag === 'Succeeded'
                ? store
                    .remove(
                      event.output.purged.map(id => `notrecode:${id}`),
                      fts,
                    )
                    .pipe(
                      Effect.catchTag('SessionsStorageFailure', error => Effect.logWarning(`sessions: the archive kept a deleted thread: ${error.message}`)),
                    )
                : Effect.void,
          }),
        ),
        contributeUi({ plugin: 'sessions', entries: [pastSessionsPanel] }),
        contribute(sessionsSources).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const sources = yield* Effect.forEach(sessionSources, statusOf)

              const external = sources.filter(source => source.source !== 'notrecode')
              return {
                sources,
                enabledExternal: external.filter(source => source.enabled).length,
                indexedExternal: external.reduce((total, source) => total + source.sessions, 0),
                importedExternal: yield* store.importedCount,
              }
            }),
        }),
        contribute(sessionsEnable).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* store.setEnabled(input.source, input.enabled)
              if (!input.enabled) yield* store.clear(input.source, fts)
              return yield* statusOf(input.source)
            }),
        }),
        contribute(sessionsIndex).impl({ name: 'sqlite', strength: 'default', run: indexAll }),
        contribute(sessionsSearch).impl({ name: 'sqlite', strength: 'default', run: searchSessions }),
        contribute(sessionsShow).impl({
          name: 'files',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const { summary, parsed } = yield* loadSession(input.id)

              const offset = input.offset ?? 0
              const limit = input.limit ?? 100
              const page = parsed.messages.slice(offset, offset + limit).map((message, index) => ({
                seq: offset + index + 1,
                role: message.role,
                text: redact(message.text),
                at: message.at ?? null,
              }))
              const session: SessionSummary = { ...summary, messages: parsed.messages.length }
              return { session, messages: page, next: offset + limit < parsed.messages.length ? offset + limit : null }
            }),
        }),
        contribute(sessionsImport).impl({ name: 'threads', strength: 'default', run: importSession }),
        contribute(sessionsImportRecent).impl({ name: 'threads', strength: 'default', run: importRecent }),
      ]
    }),
  })
