import { Clock, Duration, Effect, Schema } from 'effect'

/** Work nobody waits for, done a small step at a time and only while the server has nothing else to do. */

/** A pause that ends this much late waited for something else the server was doing. */
const busyAfterMs = 20
/** Quiet pauses in a row before the first step, and again after a busy one: a second of them at 25 ms. */
const quietPauses = 40

/** A step that held the server longer than this ends the work: it goes on in a calmer moment. */
const maxStepMs = 200

/** What such work cost the server so far, in milliseconds. */
export interface QuietTimes {
  /** The longest the work itself kept the server from everything else. */
  longestHoldMs: number
  /** The longest a pause ended late: the server was held by something else. */
  longestWaitMs: number
}

interface QuietPause {
  readonly pause: Duration.Input
  readonly times: QuietTimes
}

/** Leaves the server to others for `pauses` pauses, and for as long as it has other work: any late pause starts a quiet second over. */
const giveWay = Effect.fnUntraced(function* (options: QuietPause & { readonly pauses?: number }) {
  const pauseMs = Duration.toMillis(options.pause)
  let left = options.pauses ?? 1
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waiting is the point
  while (left > 0) {
    const from = yield* Clock.currentTimeMillis
    yield* Effect.sleep(options.pause)
    const late = (yield* Clock.currentTimeMillis) - from - pauseMs
    options.times.longestWaitMs = Math.max(options.times.longestWaitMs, late)
    left = late > busyAfterMs ? quietPauses : left - 1
  }
})

/** One step of the work, its time kept when it is the longest. */
const step = Effect.fnUntraced(function* <A, E, R>(times: QuietTimes, work: Effect.Effect<A, E, R>) {
  const from = yield* Clock.currentTimeNanos
  const answer = yield* work
  times.longestHoldMs = Math.max(times.longestHoldMs, Number((yield* Clock.currentTimeNanos) - from) / 1_000_000)

  return answer
})

/** Why the work ended early. */
// audit-justified error-hint: the plugin maps it to UsageArchiveFailure, whose hint says to run the work again
class StepTooLong extends Schema.TaggedError<StepTooLong>()('StepTooLong', { ms: Schema.Number }) {
  override get message() {
    return `one step held the server ${this.ms} ms, longer than the ${maxStepMs} ms allowed`
  }
}

const tooLong = (times: QuietTimes) => times.longestHoldMs > maxStepMs
/** Gives way like `giveWay`, or fails when a step so far was too long. */
const giveWayWithin = (options: QuietPause) =>
  Effect.suspend(() => (tooLong(options.times) ? Effect.fail(new StepTooLong({ ms: Math.ceil(options.times.longestHoldMs) })) : giveWay(options)))

/** Its times, as the line a work ends with says them. */
const told = ({ longestHoldMs, longestWaitMs }: QuietTimes) =>
  `longest hold ${Math.round(longestHoldMs)} ms, longest wait for the server's other work ${Math.round(longestWaitMs)} ms`

export class UsageQuiet {
  static readonly giveWay = giveWay
  /** Waits for the quiet second work starts after. */
  static readonly quietSecond = (options: QuietPause) => giveWay({ ...options, pauses: quietPauses })
  static readonly giveWayWithin = giveWayWithin
  static readonly tooLong = tooLong
  static readonly step = step
  static readonly told = told
}
