import type { WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { migrate, type Migration } from '@notrecode/storage'
import { Clock, Context, Duration, Effect, Fiber, Option, Ref, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import type { InstallationCheck } from './contracts.ts'
import {
  AccountRows,
  AgentRows,
  AskRows,
  changesOf,
  type Fact,
  InstallationFacts,
  LandingQueueRows,
  LandingRows,
  MachineReading,
  MachineTargets,
  MainStatus,
} from './installation.ts'

/** How long the whole check waits. A source that takes longer is shown as it last answered, or as unknown, so one slow host never holds the check. */
const patienceMs = 1000
/** A read the check no longer waits for goes on this long: its answer is there for the next check. */
const readLimit = Duration.minutes(2)
/** Reads whose last answer is kept. */
const answersKept = 500
/** Landings read per check; the full list shows fewer. */
const landingsRead = 20
/** Lines of one source in the full list. */
const linesPerSource = 10
/** Callers whose last check is kept. */
const callersKept = 200

interface Reading {
  readonly facts: ReadonlyArray<Fact>
  /** The key prefixes that did not answer, each with why. */
  readonly unknown: ReadonlyArray<{ readonly source: string; readonly keys: string; readonly reason: string }>
  /** The sources whose facts come from an earlier answer, each with its age. */
  readonly older: ReadonlyArray<{ readonly source: string; readonly reason: string }>
}

const LastCheck = Schema.fromJsonString(
  Schema.Struct({
    at: Schema.Number,
    facts: Schema.Array(
      Schema.Struct({
        key: Schema.String,
        source: Schema.String,
        value: Schema.String,
        text: Schema.String,
        event: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
    /** The key prefixes this caller has never had an answer for: their first answer is where they stand, not a change. */
    unheard: Schema.Array(Schema.String),
  }),
)
type LastCheck = typeof LastCheck.Type

const PeerWords = Schema.Struct({ message: Schema.String })

/** Why a source did not answer, on one line: an operation's own error travels inside `OperationFailed`, so its words come first. */
const words = (error: WireError | Schema.SchemaError): string => {
  const own = error._tag === 'OperationFailed' ? Schema.decodeUnknownOption(PeerWords)(error.error) : Option.none()
  const message = Option.match(own, { onNone: () => error.message, onSome: inner => inner.message })

  return (message.split('\n')[0] ?? '').slice(0, 200) || error._tag
}

/** What a source answered, and when; `older` when this check's own read has not ended yet. */
interface Answer {
  readonly value: unknown
  readonly at: number
  readonly older: boolean
}

interface Kept {
  readonly running: { readonly fiber: Fiber.Fiber<Option.Option<unknown>, WireError>; readonly startedAt: number } | undefined
  readonly answer: { readonly value: unknown; readonly at: number } | undefined
}

/** One check's way to its sources: every read shares its deadline. */
class Sources extends Context.Service<
  Sources,
  {
    readonly ask: (input: {
      readonly operation: string
      readonly input: unknown
      readonly take?: 'first' | undefined
    }) => Effect.Effect<Option.Option<Answer>, WireError, Kernel>
  }
>()('@notrecode/catch-up/Sources') {}

/**
 * The reads of every check, kept while the plugin is loaded. A read that outlasts the check is not stopped: on a busy
 * machine the asks take longer than any check may wait, so a stopped read would never answer. It ends on its own within
 * `readLimit`, checks made meanwhile wait for the same one, and the next check has its answer.
 */
const makeSources = Effect.gen(function* () {
  const scope = yield* Effect.scope
  const kept = yield* Ref.make<ReadonlyMap<string, Kept>>(new Map())
  const keep = (key: string, change: (before: Kept) => Kept) =>
    Ref.update(kept, before => {
      const next = new Map(before)
      next.delete(key)
      next.set(key, change(before.get(key) ?? { running: undefined, answer: undefined }))
      return new Map([...next].slice(-answersKept))
    })

  return (deadline: number): Context.Service.Shape<typeof Sources> => ({
    ask: Effect.fn('catch-up source read')(function* (input) {
      const kernel = yield* Kernel
      const { participant } = yield* CurrentInvocation
      // A participant sees only what it may read itself, so answers are never shared between two.
      const key = JSON.stringify([participant.kind, participant.id, input.operation, input.input])
      const startedAt = yield* Clock.currentTimeMillis
      const before = (yield* Ref.get(kept)).get(key)
      const running = before?.running
      const start = Effect.gen(function* () {
        const reading =
          input.take === 'first'
            ? kernel.streamEncoded(input.operation, input.input).pipe(Stream.runHead, Effect.map(Option.getOrNull))
            : kernel.invokeEncoded(input.operation, input.input)
        const fiber = yield* reading.pipe(
          Effect.tap(value => Effect.flatMap(Clock.currentTimeMillis, at => keep(key, now => ({ ...now, answer: { value, at } })))),
          Effect.ensuring(keep(key, now => (now.running?.startedAt === startedAt ? { ...now, running: undefined } : now))),
          Effect.timeoutOption(readLimit),
          Effect.forkIn(scope),
        )
        yield* keep(key, now => ({ ...now, running: { fiber, startedAt } }))

        return fiber
      })
      // One that does not even stop at its limit is left behind.
      const waitedFor = running !== undefined && running.fiber.pollUnsafe() === undefined && startedAt - running.startedAt < Duration.toMillis(readLimit)
      const fiber = waitedFor ? running.fiber : yield* start
      const answered = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(Math.max(0, deadline - startedAt)), Effect.map(Option.flatten))
      const now = yield* Clock.currentTimeMillis
      if (Option.isSome(answered)) return Option.some({ value: answered.value, at: now, older: false })
      const last = (yield* Ref.get(kept)).get(key)?.answer

      return last === undefined ? Option.none() : Option.some({ ...last, older: true })
    }),
  })
})

/** `40 s`, `12 min`, `3 h`: how old an answer is. */
const age = (ms: number) =>
  ms < 60_000 ? `${String(Math.round(ms / 1000))} s` : ms < 5_400_000 ? `${String(Math.round(ms / 60_000))} min` : `${String(Math.round(ms / 3_600_000))} h`

const olderReason = (operation: string, at: number) =>
  Effect.map(Clock.currentTimeMillis, now => `${operation} is still reading: shown as it was ${age(now - at)} ago`)

/** One peer operation, read by id: every source is optional, and one that fails or is slow is unknown. */
const read = Effect.fnUntraced(function* <S extends Schema.Top & { readonly DecodingServices: never }>(input: {
  readonly operation: string
  readonly input: unknown
  /** `first`: the operation is a stream, and its first element is the answer. */
  readonly take?: 'first'
  readonly schema: S
  readonly source: string
  /** The facts this read answers for, by key prefix: they are kept from the last check when it fails. */
  readonly keys: string
  readonly facts: (answer: S['Type']) => ReadonlyArray<Fact>
  /** Why an answer does not count as read yet (its stages still wait for commits); null or absent when it does. */
  readonly notRead?: (answer: S['Type']) => string | null
}) {
  const sources = yield* Sources
  const unknown = (reason: string): Reading => ({ facts: [], unknown: [{ source: input.source, keys: input.keys, reason }], older: [] })

  return yield* Effect.gen(function* () {
    const answer = yield* sources.ask({ operation: input.operation, input: input.input, take: input.take })
    if (Option.isNone(answer)) return unknown(`${input.operation} did not answer in ${String(patienceMs)} ms`)
    const decoded = yield* Schema.decodeUnknownEffect(input.schema)(answer.value.value)
    const waiting = input.notRead?.(decoded) ?? null
    if (waiting !== null) return unknown(waiting)
    const facts = input.facts(decoded)
    const older = answer.value.older ? [{ source: input.source, reason: yield* olderReason(input.operation, answer.value.at) }] : []

    return { facts, unknown: [], older } satisfies Reading
  }).pipe(Effect.catch(error => Effect.succeed(unknown(words(error)))))
})

const merge = (readings: ReadonlyArray<Reading>): Reading => ({
  facts: readings.flatMap(reading => reading.facts),
  unknown: readings.flatMap(reading => reading.unknown),
  older: readings.flatMap(reading => reading.older),
})

const machines = Effect.gen(function* () {
  const sources = yield* Sources
  const unlisted = (reason: string): Reading => ({ facts: [], unknown: [{ source: 'machines', keys: 'machine:', reason }], older: [] })
  const listed = yield* sources.ask({ operation: 'machine.targets', input: {} }).pipe(
    Effect.flatMap(answer =>
      Option.isNone(answer)
        ? Effect.succeedNone
        : Effect.map(Schema.decodeUnknownEffect(MachineTargets)(answer.value.value), ({ targets }) => Option.some({ ...answer.value, targets })),
    ),
    Effect.mapError(words),
    Effect.result,
  )
  if (listed._tag === 'Failure') return unlisted(listed.failure)
  if (Option.isNone(listed.success)) return unlisted(`machine.targets did not answer in ${String(patienceMs)} ms`)
  const { at, older, targets } = listed.success.value
  const readings = yield* Effect.forEach(
    targets,
    target => {
      const key = target.id ?? target.host ?? 'local'
      if (target.connected === false) return Effect.succeed<Reading>({ facts: [InstallationFacts.offline(key, target.name)], unknown: [], older: [] })

      return read({
        // This machine through the status bar's reading: the full one lists every process, seconds on a busy machine.
        ...(target.id !== undefined
          ? { operation: 'machine.metrics', input: { worker: target.id } }
          : target.host !== undefined
            ? { operation: 'machine.metrics', input: { host: target.host } }
            : { operation: 'machine.status', input: {}, take: 'first' as const }),
        schema: MachineReading,
        source: 'machines',
        keys: `machine:${key}`,
        facts: answer => [InstallationFacts.machine(key, target.name, answer)],
      }).pipe(
        Effect.map((reading): Reading => ({
          ...reading,
          unknown: reading.unknown.map(entry => ({ ...entry, reason: `${target.name}: ${entry.reason}` })),
          older: reading.older.map(entry => ({ ...entry, reason: `${target.name}: ${entry.reason}` })),
        })),
      )
    },
    { concurrency: 8 },
  )
  const list: Reading = { facts: [], unknown: [], older: older ? [{ source: 'machines', reason: yield* olderReason('machine.targets', at) }] : [] }

  return merge([list, ...readings])
})

/**
 * The asks nobody started and the ones that wait for the owner, from one read: the list filters for both at once or for
 * neither, and each read walks every project's work files.
 */
const asks = read({
  operation: 'workstream.asks.list',
  // Waits briefly for jj, so the asks answer with the commits current when the repository had moved (the board's `commits`).
  input: { stage: ['queued', 'in-progress', 'built'], waitMs: 10_000 },
  schema: AskRows,
  source: 'asks',
  keys: 'ask:',
  facts: answer => InstallationFacts.asks(answer.rows),
  // A project whose commits are still behind after the wait: its stages are not read yet, so the asks stay as they were.
  notRead: answer => {
    const behind = answer.projects.filter(project => project.commits !== 'current').map(project => project.name)
    return behind.length === 0 ? null : `workstream.asks.list did not read the commits of ${behind.join(', ')} in time`
  },
})

const readInstallation = Effect.fn('catch-up installation read')(function* (thread: string | undefined) {
  const readings = yield* Effect.all(
    [
      read({ operation: 'landing.main', input: {}, schema: MainStatus, source: 'main', keys: 'main', facts: InstallationFacts.main }),
      read({
        operation: 'landing.queue',
        input: {},
        schema: LandingQueueRows,
        source: 'landing',
        keys: 'queue',
        facts: answer => InstallationFacts.queue(answer.entries),
      }),
      read({
        operation: 'landing.history',
        input: { limit: landingsRead },
        schema: LandingRows,
        source: 'landing',
        keys: 'landing:',
        facts: answer => InstallationFacts.landings(answer.rows),
      }),
      machines,
      read({
        operation: 'accounts.list',
        input: { enabled: true },
        schema: AccountRows,
        source: 'accounts',
        keys: 'account:',
        facts: InstallationFacts.accounts,
      }),
      ...(thread === undefined
        ? []
        : [
            read({
              operation: 'agent.children',
              input: { threadId: thread, live: true, limit: 500 },
              schema: AgentRows,
              source: 'agents',
              keys: 'agent:',
              facts: InstallationFacts.agents,
            }),
          ]),
      asks,
    ],
    { concurrency: 'unbounded' },
  )

  return merge(readings)
})

/** At most `linesPerSource` lines a source, then how many were left out. */
const listed = (facts: ReadonlyArray<Fact>) => {
  const sources = [...new Set(facts.map(fact => fact.source))]

  return sources.flatMap(source => {
    const lines = facts.filter(fact => fact.source === source)
    const rest = lines.length - linesPerSource

    return [...lines.slice(0, linesPerSource).map(fact => ({ source, text: fact.text })), ...(rest > 0 ? [{ source, text: `and ${String(rest)} more` }] : [])]
  })
}

/** One line per source and reason: the queue and its history often fail for the same one. */
const unanswered = (reading: Reading) => [
  ...new Map([...reading.unknown, ...reading.older].map(({ source, reason }) => [`${source} ${reason}`, { source, reason }] as const)).values(),
]

/** What is still without a first answer: a silent machine list becomes, once it answers, the machines that are silent. */
const stillUnheard = (last: LastCheck | undefined, unknown: Reading['unknown']): ReadonlyArray<string> => {
  const silent = [...new Set(unknown.map(entry => entry.keys))]
  if (last === undefined) return silent

  return last.unheard.flatMap(keys => (silent.some(now => keys.startsWith(now)) ? [keys] : silent.filter(now => now.startsWith(keys))))
}

/** `uncompared` counts what could not be read, is older than this check, or answered for the first time. */
const stateOf = (check: { readonly last: LastCheck | undefined; readonly changes: number; readonly uncompared: number }): InstallationCheck['state'] => {
  if (check.last === undefined) return 'first'
  if (check.changes > 0) return 'changed'

  return check.uncompared > 0 ? 'incomplete' : 'unchanged'
}

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-installation-cursors',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE catch_up_installation (
        position INTEGER PRIMARY KEY,
        caller TEXT NOT NULL UNIQUE,
        cursor TEXT NOT NULL
      )`),
    ),
  },
]

/** Keep only the caller's comparison facts. Source reads and their deadlines belong to this process. */
export const makeInstallationCheck = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'catch-up', migrations })
  const sourcesUntil = yield* makeSources

  return Effect.fn('catch-up installation')(function* (input: { readonly full?: boolean; readonly threadId?: string }) {
    const invocation = yield* CurrentInvocation
    const thread = input.threadId ?? invocation.scope.thread
    const caller = JSON.stringify([invocation.participant.kind, invocation.participant.id, thread ?? null])
    const deadline = (yield* Clock.currentTimeMillis) + patienceMs
    const reading = yield* readInstallation(thread).pipe(Effect.provideService(Sources, sourcesUntil(deadline)))
    const silent = (fact: Fact) => reading.unknown.some(entry => fact.key.startsWith(entry.keys))
    const saved = yield* Effect.gen(function* () {
      const [row] = yield* sql<{ readonly cursor: string }>`SELECT cursor FROM catch_up_installation WHERE caller = ${caller}`
      const previous = row === undefined ? undefined : yield* Schema.decodeUnknownEffect(LastCheck)(row.cursor)
      const kept = (previous?.facts ?? []).filter(fact => silent(fact) && !reading.facts.some(now => now.key === fact.key))
      const cursor = yield* Schema.encodeEffect(LastCheck)({
        at: yield* Clock.currentTimeMillis,
        facts: [...reading.facts, ...kept],
        unheard: stillUnheard(previous, reading.unknown),
      })
      // Replacing a caller gives it the newest position even when two checks share a timestamp.
      yield* sql`INSERT OR REPLACE INTO catch_up_installation (caller, cursor) VALUES (${caller}, ${cursor})`
      // whole-table-read: the cursor cache holds at most 200 callers plus this write.
      yield* sql`DELETE FROM catch_up_installation WHERE position <= (
        SELECT position FROM catch_up_installation ORDER BY position DESC LIMIT 1 OFFSET ${callersKept}
      )`

      return previous
    }).pipe(sql.withTransaction, Effect.result)
    if (saved._tag === 'Failure')
      return {
        state: 'incomplete',
        since: null,
        changes: [],
        unknown: [...unanswered(reading), { source: 'previous check', reason: 'Could not load or save the last check. Try again.' }],
        now: listed(reading.facts),
      } satisfies InstallationCheck
    const last = saved.success
    const known = new Set(last?.facts.map(fact => fact.key))
    // A source that was silent until now has nothing to compare with: it is listed as it stands, never as changes.
    const firstHeard = reading.facts.filter(fact => !known.has(fact.key) && last?.unheard.some(keys => fact.key.startsWith(keys)) === true)
    const changes =
      last === undefined
        ? []
        : changesOf(
            last.facts,
            reading.facts.filter(fact => !firstHeard.includes(fact)),
            silent,
          )

    return {
      state: stateOf({ last, changes: changes.length, uncompared: reading.unknown.length + reading.older.length + firstHeard.length }),
      since: last?.at ?? null,
      changes,
      unknown: unanswered(reading),
      now: listed(last === undefined || input.full === true ? reading.facts : firstHeard),
    } satisfies InstallationCheck
  })
})
