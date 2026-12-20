import { Kernel } from '@notrecode/kernel/kernel-service'
import { Duration, Effect, Option, Schema, Stream } from 'effect'
import { type SourceEvent, SourceFailed } from '../contracts.ts'
import { Durations } from '../duration.ts'
import { triggerSource } from '../source.ts'

const Settled = Schema.Literals(['met', 'unmet'])
type Settled = typeof Settled.Type

const Config = Schema.Struct({
  guardId: Schema.NonEmptyString.annotate({ description: 'The guard id, as `notre guards list` prints it.' }),
  every: Schema.optionalKey(Schema.String.annotate({ description: 'How often guards.eval runs (`1m` by default, at least `1s`).' })),
  to: Schema.optionalKey(Settled.annotate({ description: 'Fire only on a flip into this status; omitted fires on both.' })),
  stable: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 10 })).annotate({
      description: 'Reads in a row that must agree before a status counts (2 by default), so one flaky read never fires.',
    }),
  ),
})
type Config = typeof Config.Type

const Flip = Schema.Struct({
  guardId: Schema.String,
  revision: Schema.Int,
  status: Settled,
  from: Settled,
  residual: Schema.Array(Schema.String),
  evidenceHash: Schema.String,
})

const Verdict = Schema.Struct({
  guardId: Schema.String,
  revision: Schema.Int,
  status: Schema.Literals(['met', 'unmet', 'unknown']),
  residual: Schema.Array(Schema.String),
  evidenceHash: Schema.String,
  evaluatedAt: Schema.Number,
})
const decodeVerdict = Schema.decodeUnknownEffect(Verdict)
const decodeCursor = Schema.decodeUnknownOption(Schema.Struct({ status: Settled }))

const hint = 'Load the guards built-in and name a guard `notre guards list` prints; `notre guards eval <id>` shows what it reads.'

const evaluate = (guardId: string) =>
  Kernel.use(kernel => kernel.invokeEncoded('guards.eval', { id: guardId }).pipe(Effect.flatMap(decodeVerdict))).pipe(
    Effect.mapError(error => new SourceFailed({ type: 'guard', message: `guards.eval ${guardId} failed: ${error.message}`, hint })),
  )

interface Watch {
  /** The status the trigger last settled on; null until `stable` reads first agree. */
  readonly settled: Settled | null
  readonly candidate: Settled | null
  readonly streak: number
  readonly first: boolean
}

type Page = readonly [ReadonlyArray<SourceEvent>, Option.Option<Watch>]

const intervalOf = (config: Config) => Durations.parse(config.every ?? '1m') ?? 60_000

/**
 * Plan 32 G5 and G8: a guard fires its trigger on a flip, after `stable` reads in a row agree, never on `unknown`. An
 * `unknown` read breaks the streak instead, so a read that failed once cannot fire, nor hide a flip for long. The first
 * settled status is the baseline and only moves the cursor: a trigger fires on a change it saw, not on the state it was
 * created in.
 */
const step = Effect.fn('guard source read')(function* (input: { readonly config: Config; readonly state: Watch }) {
  const config = input.config
  const state = input.state
  if (!state.first) yield* Effect.sleep(Duration.millis(intervalOf(config)))
  const verdict = yield* evaluate(config.guardId)
  const status = verdict.status === 'unknown' ? null : verdict.status
  const streak = status !== null && status === state.candidate ? state.streak + 1 : 1
  const next: Watch = { settled: state.settled, candidate: status, streak: status === null ? 0 : streak, first: false }
  if (status === null || next.streak < (config.stable ?? 2) || status === state.settled) return [[], Option.some(next)] satisfies Page

  const moved: Watch = { ...next, settled: status }
  const cursor = { status }
  if (state.settled === null || (config.to !== undefined && config.to !== status))
    return [
      [{ key: null, subject: null, summary: `guard ${verdict.guardId} is ${status}`, data: null, cursor, checkpoint: true }],
      Option.some(moved),
    ] satisfies Page

  const flip: typeof Flip.Type = {
    guardId: verdict.guardId,
    revision: verdict.revision,
    status,
    from: state.settled,
    residual: verdict.residual,
    evidenceHash: verdict.evidenceHash,
  }

  return [
    [
      {
        key: `guard:${verdict.guardId}:r${verdict.revision}:${verdict.evaluatedAt}`,
        subject: `guard:${verdict.guardId}`,
        summary: `guard ${verdict.guardId} r${verdict.revision} flipped ${state.settled} → ${status}`,
        data: flip,
        cursor,
      },
    ],
    Option.some(moved),
  ] satisfies Page
})

export const guardSource = triggerSource({
  type: 'guard',
  description: 'A stored guard flipped between met and unmet, after two agreeing reads; unknown never fires. Runs guards.eval every minute by default.',
  config: Config,
  eventData: Flip,
  validate: config => (intervalOf(config) < 1000 ? 'Use an interval of at least 1s.' : null),
  describe: config => ({ summary: `guard ${config.guardId}${config.to === undefined ? ' flips' : ` becomes ${config.to}`}` }),
  events: (config, context) =>
    Stream.paginate<Watch, SourceEvent, SourceFailed, Kernel>(
      { settled: Option.getOrNull(Option.map(decodeCursor(context.cursor), cursor => cursor.status)), candidate: null, streak: 0, first: true },
      state => step({ config, state }),
    ),
})
