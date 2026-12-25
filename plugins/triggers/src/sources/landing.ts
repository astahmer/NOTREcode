import { Kernel } from '@notrecode/kernel/kernel-service'
import { processState } from '@notrecode/kernel/process-state'
import { Clock, Duration, Effect, Exit, Option, Schema, Stream } from 'effect'
import { InvalidTrigger, type SourceEvent, SourceFailed, type TriggerSource } from '../contracts.ts'
import { Durations } from '../duration.ts'
import { triggerSource } from '../source.ts'

const Config = Schema.Struct({
  bookmark: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  every: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** The commit the name stood for when the wait was armed: what it follows once the branch is gone. */
  commit: Schema.optionalKey(Schema.String),
  /** When the wait was armed; absent on a wait armed before this was recorded, which has waited long enough. */
  since: Schema.optionalKey(Schema.Number),
  /** How long the change may be in no landing line before the wait ends and says so. Default 30m. */
  unqueuedFor: Schema.optionalKey(Schema.String),
})
const Verdict = Schema.Struct({ bookmark: Schema.String, verdict: Schema.String, sha: Schema.NullOr(Schema.String), gate: Schema.NullOr(Schema.String) })
/** A verdict as the wake tells it: `note` says what the ledger does not, where the change is when its line is not. */
const Told = Schema.Struct({ ...Verdict.fields, note: Schema.NullOr(Schema.String) })
const decodePlace = Schema.decodeUnknownEffect(
  Schema.Struct({ commit: Schema.NullOr(Schema.String), main: Schema.NullOr(Schema.String), lines: Schema.Array(Schema.String) }),
)
const decodeHistory = Schema.decodeUnknownEffect(Schema.Struct({ total: Schema.Int, rows: Schema.Array(Verdict) }))
const decodeQueue = Schema.decodeUnknownEffect(Schema.Struct({ entries: Schema.Array(Schema.Struct({ bookmark: Schema.String, status: Schema.String })) }))
/** The verdicts that end a bookmark's wait: `host-failed` requeues it, so a wake keeps waiting through one. */
const final = new Set(['pushed', 'refused', 'cancelled'])
/** A queue line still settled by its last verdict: a requeued refusal keeps `refused` until the gate picks it up again. */
const closed = new Set(['pushed', 'cancelled'])
const hint =
  'Enable integration-queue and set both fleet paths in the Fleet landing queue panel (or `notre config set integration-queue.fleet \'{"queue":"/path/to/land-queue.txt","ledger":"/path/to/ledger.tsv"}\'`); the panel lists the verdicts.'
const history = (input: { readonly bookmark?: string; readonly limit: number }) =>
  Kernel.use(kernel => kernel.invokeEncoded('landing.history', input).pipe(Effect.flatMap(decodeHistory)))

const queueNow = Kernel.use(kernel =>
  kernel.invokeEncoded('landing.queue', {}).pipe(
    Effect.flatMap(decodeQueue),
    Effect.map(answer => answer.entries),
  ),
)
const placeOf = (config: { readonly bookmark: string; readonly commit?: string | undefined }) =>
  Kernel.use(kernel =>
    kernel
      .invokeEncoded('landing.place', { name: config.bookmark, ...(config.commit === undefined ? {} : { commit: config.commit }) })
      .pipe(Effect.flatMap(decodePlace)),
  )

type Place = Effect.Success<ReturnType<typeof placeOf>>
type Queue = Effect.Success<typeof queueNow>

const isOpen = (queue: Queue, bookmark: string) => queue.some(entry => entry.bookmark === bookmark && !closed.has(entry.status))
const short = (commit: string) => commit.slice(0, 12)
const askWith = 'ask who lands it which line has the change, then wait for that line or for its commit'

type History = Effect.Success<ReturnType<typeof history>>

interface Poll {
  readonly after: number | undefined
  /** Every bookmark's verdict count when this trigger last looked; undefined until its first read. */
  readonly seen: number | undefined
  readonly first: boolean
  /** When the change was last looked for outside its own line. */
  readonly placedAt: number
  /** The last time an open line held the change, and which. */
  readonly held: { readonly at: number; readonly lines: ReadonlyArray<string> } | undefined
  /** The wait said where the change ended without a verdict of its own line: said once. */
  readonly told: boolean
}

const latestPage = 20
const latestTtl = Duration.seconds(15)
/** Main can move without a verdict (a push by hand), so a change nobody queued is looked for again after this long. */
const placeEvery = 300_000
const latestReads = processState({
  key: '@notrecode/triggers/sources/landing#latestReads',
  make: () => new WeakMap<object, Effect.Effect<History, unknown, Kernel>>(),
})
const queueReads = processState({
  key: '@notrecode/triggers/sources/landing#queueReads',
  make: () => new WeakMap<object, Effect.Effect<Queue, unknown, Kernel>>(),
})

const shared = Effect.fn('landing shared read')(function* <A, E>(reads: WeakMap<object, Effect.Effect<A, unknown, Kernel>>, read: Effect.Effect<A, E, Kernel>) {
  const kernel = yield* Kernel
  const known = reads.get(kernel)
  if (known !== undefined) return yield* known
  const cached = yield* Effect.cachedWithTTL(read, exit => (Exit.isSuccess(exit) ? latestTtl : Duration.zero))
  reads.set(kernel, cached)

  return yield* cached
})

/**
 * The ledger's newest verdicts for every bookmark, one read per kernel every 15 seconds however many landing triggers
 * wait: each trigger reads its own bookmark only when a new verdict names it, instead of each polling on its own.
 */
const latest = shared(latestReads, history({ limit: latestPage }))
/** The open lines, shared the same way. */
const latestQueue = shared(queueReads, queueNow)

/** Whether the verdicts settled since `seen` (every bookmark's count) may name `bookmark`; unknown when more settled than one page shows. */
const mayName = (input: { readonly page: History; readonly seen: number | undefined; readonly bookmark: string }) => {
  if (input.seen === undefined) return true
  const settled = input.page.total - input.seen
  if (settled === 0) return false
  if (settled < 0 || settled > input.page.rows.length) return true
  return input.page.rows.slice(0, settled).some(row => row.bookmark === input.bookmark)
}

const unreadable = () => new InvalidTrigger({ message: 'Cannot read the fleet landing ledger.', hint })

// Snapshot before saving, not when the supervisor first sees the trigger: a verdict can arrive between those two calls.
export const armLanding = Effect.fn('landing wait arm')(function* (source: TriggerSource) {
  const config = yield* Schema.decodeUnknownEffect(Config)(source.config).pipe(Effect.mapError(unreadable))
  const baseline = yield* history({ bookmark: config.bookmark, limit: 1 }).pipe(Effect.mapError(unreadable))
  const queue = yield* queueNow.pipe(Effect.mapError(unreadable))
  const newest = baseline.rows[0]
  const named = newest !== undefined || queue.some(entry => entry.bookmark === config.bookmark)
  const place = yield* placeOf(config).pipe(Effect.option)
  // A name no line ever had and no change answers to can never settle: 38 waits were armed on one, and none ever woke.
  if (!named && Option.isNone(place)) return yield* Effect.fail(unreadable())
  const commit = Option.getOrNull(Option.map(place, found => found.commit))
  if (!named && commit === null)
    return yield* Effect.fail(
      new InvalidTrigger({
        message: `No landing line is called "${config.bookmark}", and it names no branch or commit here, so nothing would ever wake this thread.`,
        hint: 'Pick a line from `notre landing queue`. For a change someone else will queue, pass its commit id: the wait then follows it into whatever line it lands in.',
      }),
    )
  const elsewhere = Option.exists(place, found => found.main !== null || found.lines.length > 0)
  // A wake armed after its bookmark already settled would wait for a verdict that never comes: it takes that one instead,
  // unless the refused or cancelled change went on in another line.
  const settled = !isOpen(queue, config.bookmark) && newest !== undefined && final.has(newest.verdict) && (newest.verdict === 'pushed' || !elsewhere)

  return {
    type: 'landing',
    config: {
      ...config,
      every: config.every ?? '30s',
      after: settled ? baseline.total - 1 : baseline.total,
      since: yield* Clock.currentTimeMillis,
      ...(commit === null ? {} : { commit }),
    },
  }
})

/** Where a change went, in the words the woken agent reads; null when its place says nothing. */
const whereabouts = (place: Place) =>
  place.main !== null
    ? `the change is on main as ${short(place.main)}`
    : place.lines.length > 0
      ? `the change goes on in ${place.lines.join(', ')}: wait for that line`
      : null

/** What the wait of a change without an open line of its own ends with; undefined while it can still land. */
const endOf = (input: {
  readonly config: typeof Config.Type
  readonly place: Place
  readonly known: boolean
  readonly held: Poll['held']
  readonly now: number
}): typeof Told.Type | undefined => {
  const { config, place } = input
  const told = { bookmark: config.bookmark, sha: place.main, gate: null }
  if (place.main !== null) return { ...told, verdict: 'pushed', note: `landed in another line; ${whereabouts(place) ?? ''}` }
  if (place.lines.length > 0) return undefined
  // Only a wait armed before names were checked (no `since`) can stand on a name nothing ever had.
  if (place.commit === null && config.since === undefined && !input.known && input.held === undefined)
    return { ...told, verdict: 'unqueued', note: `no landing line has this name and no branch or commit answers to it; ${askWith}` }
  const patience = config.unqueuedFor ?? '30m'
  if (input.now - Math.max(config.since ?? 0, input.held?.at ?? 0) < (Durations.parse(patience) ?? 0)) return undefined
  const last = input.held === undefined ? '' : ` (it was last in ${input.held.lines.join(', ')})`

  return { ...told, verdict: 'unqueued', note: `the change is in no landing line${last} and not on main; ${askWith}` }
}

const eventOf = (row: typeof Told.Type, cursor: number, key = String(cursor)): SourceEvent => ({
  key: `landing:${row.bookmark}:${key}`,
  subject: null,
  summary: `${row.bookmark} ${row.verdict} ${row.sha ?? row.gate ?? ''}`.trim() + (row.note === null ? '' : `: ${row.note}`),
  data: row,
  cursor,
  // A refused or cancelled change may still come back, by its own name or in another line.
  ...(row.verdict === 'pushed' || row.verdict === 'unqueued' ? { last: true } : {}),
})

export const landingSource = triggerSource({
  type: 'landing',
  description:
    'A fleet bookmark was pushed, refused or cancelled, or its change landed in another line. Follows the change by its commit, and ends with `unqueued` when no landing line has it any more. Checks landing.history every 30 seconds by default.',
  config: Config,
  eventData: Told,
  validate: (config: typeof Config.Type) =>
    (Durations.parse(config.every ?? '30s') ?? 0) < 1000
      ? 'Use an interval of at least 1s.'
      : Durations.parse(config.unqueuedFor ?? '30m') === undefined
        ? 'Write unqueuedFor as a duration like 30m or 2h.'
        : null,
  describe: config => ({ summary: `landing verdict for ${config.bookmark}`, once: true }),
  events: (config, context) => {
    const interval = Duration.millis(Durations.parse(config.every ?? '30s') ?? 30_000)
    const after = typeof context.cursor === 'number' ? context.cursor : config.after
    const failed = () => new SourceFailed({ type: 'landing', message: 'Cannot read landing.history.', hint })
    const start: Poll = { after, seen: undefined, first: true, placedAt: 0, held: undefined, told: false }

    /** The verdicts of the line itself since the last look. */
    const ownVerdicts = Effect.fn('landing wait verdicts')(function* (state: Poll) {
      const page = yield* history({ bookmark: config.bookmark, limit: 200 })
      const events: Array<SourceEvent> = []
      for (const [index, row] of page.rows.entries()) {
        const cursor = page.total - index
        if (cursor <= (state.after ?? page.total)) break
        if (row.bookmark !== config.bookmark || !final.has(row.verdict)) continue
        const place = row.verdict === 'cancelled' ? yield* placeOf(config).pipe(Effect.option) : Option.none()
        events.unshift(eventOf({ ...row, note: Option.getOrNull(Option.map(place, whereabouts)) }, cursor))
      }

      return { events, total: page.total }
    })

    /** Looks for the change outside its own line: that line may never be queued, or be regrouped under another name. */
    const follow = Effect.fn('landing wait follow')(function* (state: Poll) {
      const now = yield* Clock.currentTimeMillis
      if (isOpen(yield* latestQueue, config.bookmark))
        return { events: [], after: state.after, placedAt: now, held: { at: now, lines: [config.bookmark] }, told: false }
      const place = yield* placeOf(config)
      const held = place.lines.length > 0 ? { at: now, lines: place.lines } : state.held
      const end = endOf({ config, place, known: (state.after ?? 0) > 0, held, now })
      if (end === undefined) return { events: [], after: state.after, placedAt: now, held, told: false }
      // The line may have settled between the two reads: its own verdict says more than its absence from the queue.
      const own = yield* ownVerdicts(state)
      if (own.events.length > 0) return { events: own.events, after: own.total, placedAt: now, held, told: false }

      return { events: [eventOf(end, state.after ?? 0, `${end.verdict}:${place.commit ?? 'unknown'}`)], after: state.after, placedAt: now, held, told: true }
    })

    return Stream.paginate(start, (state): Effect.Effect<readonly [ReadonlyArray<SourceEvent>, Option.Option<Poll>], SourceFailed, Kernel> =>
      Effect.gen(function* () {
        if (!state.first) yield* Effect.sleep(interval)
        const everyone = yield* latest.pipe(Effect.mapError(failed))
        const own = mayName({ page: everyone, seen: state.seen, bookmark: config.bookmark })
          ? yield* ownVerdicts(state).pipe(Effect.mapError(failed))
          : { events: [], total: state.after }
        const next: Poll = { ...state, after: own.total, seen: everyone.total, first: false }
        const settledSince = everyone.total !== state.seen
        const now = yield* Clock.currentTimeMillis
        const due = settledSince || now - state.placedAt >= placeEvery
        if (own.events.length > 0 || state.told || !due) return [own.events, Option.some(next)] as const
        // A checkout that cannot answer says nothing about the change: the wait goes on and asks again later.
        const followed = yield* follow(next).pipe(Effect.option)
        if (Option.isNone(followed)) return [[], Option.some({ ...next, placedAt: now })] as const
        const { events, ...rest } = followed.value

        return [events, Option.some({ ...next, ...rest })] as const
      }),
    )
  },
})
