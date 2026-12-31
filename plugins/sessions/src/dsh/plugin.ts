import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Host } from '@notrecode/host'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import {
  type Message,
  type MessagesEvent,
  messagesList,
  messagesWatch,
  type ParticipantRef,
  type Thread,
  ThreadNotFound,
  threadsGet,
  ThreadsStorageFailure,
} from '@notrecode/threads/contracts'
import { threadsSee, threadsSeen } from '@notrecode/threads/seen'
import { Deferred, Duration, Effect, FileSystem, Option, Path, Ref, Schema, Semaphore, Stream } from 'effect'
import {
  DshLiveDisabled,
  dshOperations,
  type DshSession,
  SessionNotFound,
  SessionsSettings,
  SessionsStorageFailure,
  sessionsDshGet,
  sessionsDshList,
  sessionsDshWatch,
} from '../contracts.ts'
import { redact } from '../redact-part.ts'
import { dshContextCard, dshMeter, dshReadOnlyComposer, dshSidebarSection } from '../ui-metadata.ts'
import { zstdFrames } from './frames.ts'
import { type Authors, decodeFrames, type DshLine, dshThreadPrefix, messagesOf } from './log.ts'

/**
 * DSH sessions as read-only threads that follow DSH as it writes (owner, 2026-12-07): `dsh:<session id>` answers
 * `threads.get`, `messages.list` and `messages.watch` from DSH's own files, the thread list shows a DSH group and the
 * composer's place says the thread is read only, with a link to DSH. Every piece is a contribution of this plugin and
 * `sessions.dshLive` turns all of them on; off, nothing of DSH's is read and other threads pay nothing.
 *
 * Read only, always: files under DSH's home (`$DSH_HOME`) are opened for reading and watched, never written, moved or locked.
 */

const defaultGuiUrl = 'http://127.0.0.1:3080'
const defaultListLimit = 30
/** File events closer than this are one read: DSH appends a frame per write, often many a second during a turn. */
const defaultCoalesceMillis = 150
/** Frames decoded per step when the newest page or an earlier one needs more lines. */
const framesPerStep = 64
/** Logs whose decoded lines stay in memory between calls (the open thread and one more). */
const cachedLogs = 2

/** DSH names a session `session-<uuid>` (a thread) or `<uuid>` (a subagent's); never a path. */
const SessionId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/))
const decodeSessionId = Schema.decodeUnknownOption(SessionId)

const ProjCache = Schema.Struct({
  record: Schema.Struct({
    identity: Schema.Struct({ createdAt: Schema.Number, cwd: Schema.optionalKey(Schema.String) }),
    rows: Schema.Struct({
      title: Schema.optionalKey(Schema.Struct({ val: Schema.NullOr(Schema.String) })),
      workingDirectory: Schema.optionalKey(Schema.Struct({ val: Schema.NullOr(Schema.String) })),
      turnBoundary: Schema.optionalKey(Schema.Struct({ val: Schema.Struct({ openTurnStartSeq: Schema.optionalKey(Schema.NullOr(Schema.Number)) }) })),
      turnOutline: Schema.optionalKey(Schema.Struct({ val: Schema.Struct({ turns: Schema.Array(Schema.Struct({ prompt: Schema.String })) }) })),
      sessionStats: Schema.optionalKey(
        Schema.Struct({ val: Schema.Struct({ turns: Schema.optionalKey(Schema.Number), steps: Schema.optionalKey(Schema.Number) }) }),
      ),
    }),
  }),
})
const decodeProjCache = Schema.decodeUnknownOption(Schema.fromJsonString(ProjCache))

/** DSH's folder name for a working directory: every `/` a `-`, then `-` before and `--` after. */
const folderSlug = (cwd: string): string => `-${cwd.replaceAll('/', '-')}--`

const logName = 'session.v4.jsonl.zstd'

interface LogState {
  readonly path: string
  /** Bytes walked into whole frames: the next read starts here. */
  complete: number
  frames: Array<readonly [number, number]>
  /** The first frame whose lines are decoded; every frame after it is. */
  low: number
  lines: Array<DshLine>
}

const storageFailure = (message: string) => new ThreadsStorageFailure({ message, hint: 'Check that DSH’s session files are readable, then retry.' })

export interface DshLiveTiming {
  /** File events closer than this are read once (default 150 ms); a test sets it low. */
  readonly coalesceMillis?: number
}

export const dshLivePlugin = (options: SessionsSettings = {}, timing: DshLiveTiming = {}) =>
  definePlugin({
    id: 'sessions-dsh',
    version: '0.1.0',
    operations: dshOperations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(SessionsSettings)(options)
      if (settings.dshLive !== true) {
        const off = new DshLiveDisabled({ hint: 'Enable it with `notre config set sessions.dshLive true`.' })
        return [
          contribute(sessionsDshList).impl({ name: 'off', strength: 'default', run: () => Effect.fail(off) }),
          contribute(sessionsDshGet).impl({ name: 'off', strength: 'default', run: () => Effect.fail(off) }),
          contribute(sessionsDshWatch).impl({ name: 'off', strength: 'default', run: () => Stream.fail(off) }),
        ]
      }
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const settingsHome = settings.home
      // The configured environment, not the raw process one, so a scratch HOME a run is given wins over the real one.
      const env = settingsHome === undefined ? yield* InstallationDirectories.environment : { HOME: settingsHome }
      const dshHome = InstallationDirectories.harnessesOf({ env, platform: host.platform, path }).dsh
      if (dshHome === undefined) {
        return yield* new DshLiveDisabled({ hint: 'Set HOME (or DSH_HOME) to DSH’s home so notrecode can find its sessions, then retry.' })
      }
      const guiUrl = (settings.dshGuiUrl ?? defaultGuiUrl).replace(/\/+$/, '')
      const coalesce = Duration.millis(timing.coalesceMillis ?? defaultCoalesceMillis)
      const projDir = path.join(dshHome, 'storages', 'session_projcache', 'sessions')
      const sessionsDir = path.join(dshHome, 'sessions')
      const logs = yield* Ref.make<ReadonlyArray<LogState>>([])
      const reading = yield* Semaphore.make(1)

      const sessionOf = (thread: string): Option.Option<string> =>
        thread.startsWith(dshThreadPrefix) ? decodeSessionId(thread.slice(dshThreadPrefix.length)) : Option.none()

      const summaryOf = (session: string) =>
        Effect.gen(function* () {
          const file = path.join(projDir, `${session}.json`)
          const raw = yield* fs.readFileString(file).pipe(Effect.option)
          if (Option.isNone(raw)) return Option.none<DshSession>()
          const cache = decodeProjCache(raw.value)
          if (Option.isNone(cache)) return Option.none<DshSession>()
          const info = yield* fs.stat(file).pipe(Effect.option)

          const record = cache.value.record
          const createdAt = Math.trunc(record.identity.createdAt)
          const firstPrompt = record.rows.turnOutline?.val.turns[0]?.prompt ?? ''
          const title = record.rows.title?.val ?? (firstPrompt === '' ? 'Untitled DSH session' : firstPrompt)
          const row: DshSession = {
            thread: `${dshThreadPrefix}${session}`,
            title: redact(title.slice(0, 200)),
            cwd: record.rows.workingDirectory?.val ?? record.identity.cwd ?? null,
            createdAt,
            updatedAt: Option.match(
              Option.flatMap(info, stat => stat.mtime),
              { onNone: () => createdAt, onSome: mtime => mtime.getTime() },
            ),
            working: typeof record.rows.turnBoundary?.val.openTurnStartSeq === 'number',
            turns: Math.max(0, Math.trunc(record.rows.sessionStats?.val.turns ?? 0)),
            steps: Math.max(0, Math.trunc(record.rows.sessionStats?.val.steps ?? 0)),
            link: `${guiUrl}/?thread=${encodeURIComponent(session)}`,
          }
          return Option.some(row)
        })

      /** DSH's threads (`session-*`), newest file first; subagent sessions stay under their parent, as DSH lists them. */
      const listSessions = (limit: number) =>
        Effect.gen(function* () {
          const names = yield* fs.readDirectory(projDir).pipe(Effect.orElseSucceed(() => []))
          const files = names.filter(name => name.startsWith('session-') && name.endsWith('.json'))
          const stamped = yield* Effect.forEach(
            files,
            name =>
              Effect.map(fs.stat(path.join(projDir, name)).pipe(Effect.option), info => ({
                session: name.slice(0, -'.json'.length),
                at: Option.match(
                  Option.flatMap(info, stat => stat.mtime),
                  { onNone: () => 0, onSome: mtime => mtime.getTime() },
                ),
              })),
            { concurrency: 16 },
          )
          const newest = stamped.toSorted((left, right) => right.at - left.at).slice(0, limit)
          const rows = yield* Effect.forEach(newest, entry => summaryOf(entry.session), { concurrency: 8 })

          return { sessions: rows.flatMap(row => Option.toArray(row)) }
        }).pipe(Effect.withSpan('dsh sessions list', { attributes: { limit } }))

      const logPathOf = (session: string, cwd: string | null) =>
        Effect.gen(function* () {
          if (cwd !== null) {
            const direct = path.join(sessionsDir, folderSlug(cwd), session, logName)
            if (yield* fs.exists(direct).pipe(Effect.orElseSucceed(() => false))) return Option.some(direct)
          }
          // A folder DSH named another way: find the session's directory among the folders.
          const folders = yield* fs.readDirectory(sessionsDir).pipe(Effect.orElseSucceed(() => []))
          const found = yield* Effect.findFirst(folders, folder =>
            fs.exists(path.join(sessionsDir, folder, session, logName)).pipe(Effect.orElseSucceed(() => false)),
          )

          return Option.map(found, folder => path.join(sessionsDir, folder, session, logName))
        })

      const readBytes = (file: string, from: number, to: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (to <= from) return new Uint8Array(0)
            const handle = yield* fs.open(file, { flag: 'r' })
            const bytes = yield* handle.readAlloc(to - from, { position: BigInt(from) })

            return Option.getOrElse(bytes, () => new Uint8Array(0))
          }),
        ).pipe(Effect.mapError(error => storageFailure(`reading DSH’s session log failed: ${error.message}`)))

      const decodeRange = (state: LogState, from: number, to: number) =>
        Effect.gen(function* () {
          const span = state.frames.slice(from, to)
          const first = span[0]
          const last = span.at(-1)
          if (first === undefined || last === undefined) return []
          const bytes = yield* readBytes(state.path, first[0], last[1])

          return decodeFrames(
            bytes,
            span.map(([start, end]) => [start - first[0], end - first[0]] as const),
          )
        })

      /** Reads what DSH appended since the last read; a file that shrank (DSH rewrote it) is read again from the start. */
      const refresh = (state: LogState) =>
        Effect.gen(function* () {
          const info = yield* fs.stat(state.path).pipe(Effect.mapError(error => storageFailure(`reading DSH’s session log failed: ${error.message}`)))
          const size = Number(info.size)
          if (size < state.complete) {
            state.complete = 0
            state.frames = []
            state.low = 0
            state.lines = []
          }
          if (size === state.complete) return
          const bytes = yield* readBytes(state.path, state.complete, size)
          const walked = zstdFrames(bytes)
          const fresh = walked.frames.map(([start, end]) => [start + state.complete, end + state.complete] as const)
          const before = state.frames.length
          const opening = before === 0
          state.frames = [...state.frames, ...fresh]
          state.complete += walked.complete
          if (opening) {
            // A first read decodes nothing yet: the newest page decodes backwards from the end (`ensureTail`).
            state.low = state.frames.length
            return
          }
          state.lines = [...state.lines, ...(yield* decodeRange(state, before, state.frames.length))]
        })

      /** Decodes earlier frames until `enough` holds of the decoded lines, or the log's first frame is decoded. */
      const decodeBackwards = (state: LogState, enough: (lines: ReadonlyArray<DshLine>) => boolean) =>
        Effect.gen(function* () {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each step reads the frames before the last one
          while (state.low > 0 && !enough(state.lines)) {
            const from = Math.max(0, state.low - framesPerStep)
            state.lines = [...(yield* decodeRange(state, from, state.low)), ...state.lines]
            state.low = from
          }
        })

      const openLog = (session: string) =>
        Effect.gen(function* () {
          const summary = yield* summaryOf(session)
          const cwd = Option.getOrNull(Option.map(summary, row => row.cwd))
          const file = yield* logPathOf(session, cwd)
          if (Option.isNone(file))
            return yield* new ThreadNotFound({ thread: `${dshThreadPrefix}${session}`, hint: 'DSH has no session by this id on this machine.' })
          const cached = (yield* Ref.get(logs)).find(state => state.path === file.value)
          const state: LogState = cached ?? { path: file.value, complete: 0, frames: [], low: 0, lines: [] }
          yield* Ref.update(logs, all => [state, ...all.filter(other => other !== state)].slice(0, cachedLogs))
          yield* refresh(state)

          return state
        })

      const authorsOf = Effect.gen(function* () {
        const invocation = yield* CurrentInvocation

        const me: ParticipantRef = {
          id: invocation.participant.id,
          kind: invocation.participant.kind,
          installation: invocation.participant.installation ?? null,
        }
        const authors: Authors = {
          me,
          agent: { id: 'agent:dsh', kind: 'agent', installation: null },
          relay: { id: 'agent:dsh-relay', kind: 'agent', installation: null },
        }
        return authors
      })

      const messagesFrom = (thread: string, state: LogState) => Effect.map(authorsOf, authors => messagesOf({ thread, authors, lines: state.lines }))

      /** The newest `count` messages (with every earlier frame decoded once `count` is unbounded), and the seq before them. */
      const tailOf = (thread: string, state: LogState, count: number) =>
        Effect.gen(function* () {
          const authors = yield* authorsOf
          yield* decodeBackwards(state, lines => messagesOf({ thread, authors, lines }).length > count)

          const messages = messagesOf({ thread, authors, lines: state.lines })
          const page = messages.slice(-count)
          const more = messages.length > count || state.low > 0
          return { page, earlier: more ? (page[0]?.seq ?? null) : null }
        })

      /** Messages before `cursor`, newest first, decoding earlier frames as needed. */
      const before = (thread: string, state: LogState, cursor: number, limit: number) =>
        Effect.gen(function* () {
          const authors = yield* authorsOf
          const older = (lines: ReadonlyArray<DshLine>) => messagesOf({ thread, authors, lines }).filter(message => message.seq < cursor)
          yield* decodeBackwards(state, lines => older(lines).length > limit)

          const found = older(state.lines).toReversed()
          const page = found.slice(0, limit)
          return { messages: page, next: found.length > limit || state.low > 0 ? (page.at(-1)?.seq ?? null) : null }
        })

      const after = (thread: string, state: LogState, cursor: number) =>
        Effect.gen(function* () {
          const authors = yield* authorsOf
          yield* decodeBackwards(state, lines => (lines[0]?.seq ?? 0) <= cursor)

          return messagesOf({ thread, authors, lines: state.lines }).filter(message => message.seq > cursor)
        })

      const threadOf = (session: string, row: DshSession): Thread => ({
        id: `${dshThreadPrefix}${session}`,
        title: row.title,
        project: null,
        createdBy: { id: 'agent:dsh', kind: 'agent', installation: null },
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        archivedAt: null,
        forkedFrom: null,
        importedFrom: null,
      })

      const watchLog = (thread: string, session: string, input: typeof messagesWatch.input.Type) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const state = yield* reading.withPermits(1)(openLog(session))
            const installed = yield* Deferred.make<void>()
            const name = path.basename(state.path)
            const changes = fs.watch(path.dirname(state.path), { onReady: () => Deferred.doneUnsafe(installed, Effect.void) }).pipe(
              Stream.filter(event => path.basename(event.path) === name),
              Stream.mapError(error => storageFailure(`watching DSH’s session log failed: ${error.message}`)),
            )
            const sent = yield* Ref.make<number | undefined>(undefined)

            const read = Effect.gen(function* () {
              yield* refresh(state)
              const cursor = yield* Ref.get(sent)
              if (cursor === undefined) {
                const opening =
                  input.tail !== undefined
                    ? yield* tailOf(thread, state, input.tail)
                    : { page: yield* after(thread, state, input.cursor ?? 0), earlier: undefined }
                const last = opening.page.at(-1)?.seq ?? input.cursor ?? 0
                yield* Ref.set(sent, last)
                const snapshot: MessagesEvent =
                  opening.earlier === undefined
                    ? { _tag: 'Snapshot', thread, messages: opening.page, cursor: last }
                    : { _tag: 'Snapshot', thread, messages: opening.page, cursor: last, earlier: opening.earlier }
                const events: ReadonlyArray<MessagesEvent> = [snapshot]
                return events
              }
              const fresh = (yield* messagesFrom(thread, state)).filter(message => message.seq > cursor)
              const last = fresh.at(-1)
              if (last !== undefined) yield* Ref.set(sent, last.seq)

              return fresh.map((message): MessagesEvent => ({ _tag: 'Delta', message, cursor: message.seq }))
            })
            // The snapshot is read as soon as the watcher is installed, so a write after it is always seen; later writes
            // are read in coalesced groups.
            const ticks = Stream.merge(Stream.fromEffect(Deferred.await(installed)), changes.pipe(Stream.groupedWithin(10_000, coalesce)))
            return ticks.pipe(
              Stream.mapEffect(() => reading.withPermits(1)(read)),
              Stream.flatMap(events => Stream.fromIterable(events)),
            )
          }),
        ).pipe(Stream.withSpan('dsh session watch'))

      /** One session's row, or the newest `limit`: what the list (or a thread's header) follows. */
      const readList = (input: { readonly limit: number; readonly session: Option.Option<string> }) =>
        Option.match(input.session, {
          onNone: () => listSessions(input.limit),
          onSome: session => Effect.map(summaryOf(session), row => ({ sessions: Option.toArray(row) })),
        })

      const watchList = (input: { readonly limit: number; readonly session: Option.Option<string> }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const installed = yield* Deferred.make<void>()

            const file = Option.map(input.session, session => `${session}.json`)
            const changes = fs.watch(projDir, { onReady: () => Deferred.doneUnsafe(installed, Effect.void) }).pipe(
              Stream.filter(event => Option.match(file, { onNone: () => true, onSome: name => path.basename(event.path) === name })),
              Stream.mapError(
                error =>
                  new SessionsStorageFailure({
                    message: `watching DSH’s sessions failed: ${error.message}`,
                    hint: 'Check that DSH’s session files are readable, then retry.',
                  }),
              ),
            )
            // A busy DSH rewrites its projection files many times a second: after the first read, the list is read at most
            // once per window.
            return Stream.merge(Stream.fromEffect(Deferred.await(installed)), changes.pipe(Stream.groupedWithin(10_000, Duration.times(coalesce, 4)))).pipe(
              Stream.mapEffect(() => readList(input)),
              Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
            )
          }),
        )

      return [
        contributeUi({ plugin: 'sessions-dsh', entries: [dshSidebarSection, dshReadOnlyComposer, dshMeter, dshContextCard] }),
        contribute(sessionsDshList).impl({ name: 'files', strength: 'default', run: input => listSessions(input.limit ?? defaultListLimit) }),
        contribute(sessionsDshGet).impl({
          name: 'files',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const notFound = new SessionNotFound({ id: input.thread, hint: 'List DSH sessions with `notre sessions dsh-list`.' })
              const session = sessionOf(input.thread)
              if (Option.isNone(session)) return yield* notFound
              const row = yield* summaryOf(session.value)
              return yield* Option.match(row, { onNone: () => Effect.fail(notFound), onSome: Effect.succeed })
            }),
        }),
        contribute(sessionsDshWatch).impl({
          name: 'files',
          strength: 'default',
          run: input => {
            const limit = input.limit ?? defaultListLimit
            if (input.thread === undefined) return watchList({ limit, session: Option.none() })
            const session = sessionOf(input.thread)
            // Not a DSH session id: there is nothing to follow, and no path is built from it.
            return Option.isNone(session) ? Stream.make({ sessions: [] }) : watchList({ limit, session })
          },
        }),
        contribute(threadsGet).around({
          name: 'dsh-sessions',
          band: 'transport',
          wrap: next => input =>
            Option.match(sessionOf(input.thread), {
              onNone: () => next(input),
              onSome: session =>
                Effect.flatMap(summaryOf(session), row =>
                  Option.match(row, {
                    onNone: () => Effect.fail(new ThreadNotFound({ thread: input.thread, hint: 'DSH has no session by this id on this machine.' })),
                    onSome: found => Effect.succeed(threadOf(session, found)),
                  }),
                ),
            }),
        }),
        contribute(messagesList).around({
          name: 'dsh-sessions',
          band: 'transport',
          wrap: next => input =>
            Option.match(sessionOf(input.thread), {
              onNone: () => next(input),
              onSome: session =>
                reading.withPermits(1)(
                  Effect.gen(function* () {
                    const state = yield* openLog(session)
                    const limit = input.limit ?? 100
                    if (input.order === 'desc') return yield* before(input.thread, state, input.cursor ?? Number.MAX_SAFE_INTEGER, limit)
                    const all = yield* after(input.thread, state, input.cursor ?? 0)

                    const page: ReadonlyArray<Message> = all.slice(0, limit)
                    return { messages: page, next: all.length > limit ? (page.at(-1)?.seq ?? null) : null }
                  }),
                ),
            }),
        }),
        contribute(messagesWatch).around({
          name: 'dsh-sessions',
          band: 'transport',
          wrap: next => input =>
            Option.match(sessionOf(input.thread), {
              onNone: () => next(input),
              onSome: session => watchLog(input.thread, session, input),
            }),
        }),
        contribute(threadsSeen).around({
          name: 'dsh-sessions',
          band: 'transport',
          wrap: next => input =>
            Option.match(sessionOf(input.thread), {
              onNone: () => next(input),
              onSome: () => Effect.succeed({ thread: input.thread, seq: 0, at: null }),
            }),
        }),
        contribute(threadsSee).around({
          name: 'dsh-sessions',
          band: 'transport',
          wrap: next => input =>
            Option.match(sessionOf(input.thread), {
              onNone: () => next(input),
              onSome: () => Effect.succeed({ thread: input.thread, seq: input.seq, at: null }),
            }),
        }),
      ]
    }),
  })
