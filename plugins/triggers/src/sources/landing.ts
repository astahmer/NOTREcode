import { Kernel } from '@notrecode/kernel/kernel-service'
import { processState } from '@notrecode/kernel/process-state'
import { Clock, Duration, Effect, Exit, Option, Schema, Stream } from 'effect'
import { InvalidTrigger, type SourceEvent, SourceFailed, type TriggerSource } from '../contracts.ts'
import { Durations } from '../duration.ts'
import { SourceEnd, triggerSource } from '../source.ts'

const Config = Schema.Struct({
  bookmark: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  every: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})
const Verdict = Schema.Struct({ bookmark: Schema.String, verdict: Schema.String, sha: Schema.NullOr(Schema.String), gate: Schema.NullOr(Schema.String) })
const decodeHistory = Schema.decodeUnknownEffect(Schema.Struct({ total: Schema.Int, rows: Schema.Array(Verdict) }))
const decodeQueue = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ bookmark: Schema.String, status: Schema.String })))
/** The verdicts that end a bookmark's wait: `host-failed` requeues it, so a wake keeps waiting through one. */
const final = new Set(['pushed', 'refused', 'cancelled'])
/** A queue line still settled by its last verdict: a requeued refusal keeps `refused` until the gate picks it up again. */
const closed = new Set(['pushed', 'cancelled'])
const hint =
  'Enable integration-queue and set both fleet paths in the Fleet landing queue panel (or `notre config set integration-queue.fleet \'{"queue":"/path/to/land-queue.txt","ledger":"/path/to/ledger.tsv"}\'`); the panel lists the verdicts.'
const history = (input: { readonly bookmark?: string; readonly limit: number }) =>
  Kernel.use(kernel => kernel.invokeEncoded('landing.history', input).pipe(Effect.flatMap(decodeHistory)))

type History = Effect.Success<ReturnType<typeof history>>

interface Poll {
  readonly after: number | undefined
  /** Every bookmark's verdict count when this trigger last looked; undefined until its first read. */
  readonly seen: number | undefined
  readonly first: boolean
  /** Since when the queue has not held the bookmark, as this start saw it. */
  readonly goneAt: number | undefined
}

/** How long a bookmark may be missing from the queue before nothing will settle it: a requeue leaves a gap of moments. */
const goneAfter = 600_000

const latestPage = 20
const latestTtl = Duration.seconds(15)
const latestReads = processState({
  key: '@notrecode/triggers/sources/landing#latestReads',
  make: () => new WeakMap<object, Effect.Effect<History, unknown, Kernel>>(),
})

/**
 * The ledger's newest verdicts for every bookmark, one read per kernel every 15 seconds however many landing triggers
 * wait: each trigger reads its own bookmark only when a new verdict names it, instead of each polling on its own.
 */
const latest = Effect.gen(function* () {
  const kernel = yield* Kernel
  const known = latestReads.get(kernel)
  if (known !== undefined) return yield* known
  const read = yield* Effect.cachedWithTTL(history({ limit: latestPage }), exit => (Exit.isSuccess(exit) ? latestTtl : Duration.zero))
  latestReads.set(kernel, read)
  return yield* read
})

const queueReads = processState({
  key: '@notrecode/triggers/sources/landing#queueReads',
  make: () => new WeakMap<object, Effect.Effect<Effect.Success<ReturnType<typeof decodeQueue>>, unknown, Kernel>>(),
})

/** The queue's lines, one read per kernel every 15 seconds, as `latest` reads the ledger. */
const queueNow = Effect.gen(function* () {
  const kernel = yield* Kernel
  const known = queueReads.get(kernel)
  if (known !== undefined) return yield* known
  const read = yield* Effect.cachedWithTTL(Effect.flatMap(kernel.invokeEncoded('landing.queue', {}), decodeQueue), exit =>
    Exit.isSuccess(exit) ? latestTtl : Duration.zero,
  )
  queueReads.set(kernel, read)
  return yield* read
})

const holds = (input: { readonly queue: Effect.Success<ReturnType<typeof decodeQueue>>; readonly bookmark: string }) =>
  input.queue.some(entry => entry.bookmark === input.bookmark && !closed.has(entry.status))

/** Whether the verdicts settled since `seen` (every bookmark's count) may name `bookmark`; unknown when more settled than one page shows. */
const mayName = (input: { readonly page: History; readonly seen: number | undefined; readonly bookmark: string }) => {
  if (input.seen === undefined) return true
  const settled = input.page.total - input.seen
  if (settled === 0) return false
  if (settled < 0 || settled > input.page.rows.length) return true
  return input.page.rows.slice(0, settled).some(row => row.bookmark === input.bookmark)
}

// Snapshot before saving, not when the supervisor first sees the trigger: a verdict can arrive between those two calls.
export const armLanding = (source: TriggerSource) =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeUnknownEffect(Config)(source.config)
    const baseline = yield* history({ bookmark: config.bookmark, limit: 1 })
    const queue = yield* Kernel.use(kernel => kernel.invokeEncoded('landing.queue', {}).pipe(Effect.flatMap(decodeQueue)))
    const queued = holds({ queue, bookmark: config.bookmark })
    const newest = baseline.rows[0]
    // A wake armed after its bookmark already settled would wait for a verdict that never comes: it takes that one instead.
    const settled = !queued && newest !== undefined && final.has(newest.verdict)
    const after = settled ? baseline.total - 1 : baseline.total

    return { type: 'landing', config: { bookmark: config.bookmark, every: config.every ?? '30s', after } }
  }).pipe(Effect.mapError(() => new InvalidTrigger({ message: 'Cannot read the fleet landing ledger.', hint })))

export const landingSource = triggerSource({
  type: 'landing',
  description: 'A fleet bookmark was pushed, refused or cancelled. Checks landing.history every 30 seconds by default.',
  config: Config,
  eventData: Verdict,
  validate: (config: typeof Config.Type) => ((Durations.parse(config.every ?? '30s') ?? 0) < 1000 ? 'Use an interval of at least 1s.' : null),
  describe: config => ({ summary: `landing verdict for ${config.bookmark}`, once: true }),
  events: (config, context) => {
    const interval = Duration.millis(Durations.parse(config.every ?? '30s') ?? 30_000)
    const after = typeof context.cursor === 'number' ? context.cursor : config.after
    const failed = () => new SourceFailed({ type: 'landing', message: 'Cannot read landing.history.', hint })
    const start: Poll = { after, seen: undefined, first: true, goneAt: undefined }
    // Read only once the wake is old enough to end; a queue that cannot be read says nothing about the bookmark.
    const goneSince = (known: number | undefined) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        if (SourceEnd.mayBeAhead({ createdAt: context.createdAt, now })) return undefined
        const queue = yield* Effect.option(queueNow)
        if (Option.isNone(queue) || holds({ queue: queue.value, bookmark: config.bookmark })) return undefined

        return known ?? now
      })
    const nothingNew = (state: Poll, next: Pick<Poll, 'after' | 'seen'>) =>
      Effect.gen(function* () {
        const goneAt = yield* goneSince(state.goneAt)
        const now = yield* Clock.currentTimeMillis
        if (goneAt !== undefined && now - goneAt >= goneAfter)
          return [[SourceEnd.event(`${config.bookmark} is no longer in the landing queue, so no verdict is coming`)], Option.none<Poll>()] as const

        return [[], Option.some<Poll>({ ...next, first: false, goneAt })] as const
      })
    return Stream.paginate(start, (state): Effect.Effect<readonly [ReadonlyArray<SourceEvent>, Option.Option<Poll>], SourceFailed, Kernel> =>
      Effect.gen(function* () {
        if (!state.first) yield* Effect.sleep(interval)
        const everyone = yield* latest.pipe(Effect.mapError(failed))
        if (!mayName({ page: everyone, seen: state.seen, bookmark: config.bookmark }))
          return yield* nothingNew(state, { after: state.after, seen: everyone.total })
        const page = yield* history({ bookmark: config.bookmark, limit: 200 }).pipe(Effect.mapError(failed))
        const events: Array<SourceEvent> = []
        for (const [index, row] of page.rows.entries()) {
          const cursor = page.total - index
          if (cursor <= (state.after ?? page.total)) break
          if (row.bookmark !== config.bookmark || !final.has(row.verdict)) continue
          events.unshift({
            key: `landing:${row.bookmark}:${cursor}`,
            subject: null,
            summary: `${row.bookmark} ${row.verdict} ${row.sha ?? row.gate ?? ''}`.trim(),
            data: row,
            cursor,
          })
        }
        if (events.length === 0) return yield* nothingNew(state, { after: page.total, seen: everyone.total })

        return [events, Option.some({ after: page.total, seen: everyone.total, first: false, goneAt: undefined })] as const
      }),
    )
  },
})
