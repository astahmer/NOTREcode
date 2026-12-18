import { ModelError, ModelErrorReason, providerOf } from '@notrecode/models/contracts'
import type { WaitReason } from '@notrecode/runs/contracts'
import { Duration, Effect, Fiber, Option, Ref, Schema } from 'effect'

/**
 * A model step that failed in a way time can fix (owner round 52, after Claude Code, Codex and t3code): a rate limit, an
 * overload, a provider or network error, or a quota that names when it resets. It is committed as the step's result, so
 * a run resumed from its journal knows how many attempts already failed and never calls the model again for them.
 */
export const LimitedStep = Schema.TaggedStruct('Limited', {
  model: Schema.String,
  provider: Schema.String,
  reason: Schema.String,
  message: Schema.String,
  hint: Schema.String,
  retryAfterMillis: Schema.NullOr(Schema.Number),
})
export type LimitedStep = typeof LimitedStep.Type

const isModelErrorReason = Schema.is(ModelErrorReason)

/** `agent-loop.modelRetry` with its defaults filled. */
export interface ModelRetrySettings {
  readonly maxAttempts: number
  readonly maxWaitMillis: number
  readonly baseDelayMillis: number
  /** One attempt's wall-clock ceiling, pre-call waits included; `0` leaves it unbounded. */
  readonly stepTimeoutMillis: number
  /** How long an attempt may go, from its start, before the provider streams its first part; `0` leaves it unbounded. */
  readonly firstPartTimeoutMillis: number
}

export const modelRetryDefaults: ModelRetrySettings = {
  maxAttempts: 8,
  maxWaitMillis: 10 * 60_000,
  baseDelayMillis: 5_000,
  stepTimeoutMillis: 60 * 60_000,
  firstPartTimeoutMillis: 15 * 60_000,
}

/** Reasons a wait can fix on its own: the models plugin's retryable ones. */
const transient: ReadonlySet<string> = new Set(['rate-limited', 'overloaded', 'server', 'network', 'stalled'])

const labels = new Map([
  ['rate-limited', 'Rate limited'],
  ['overloaded', 'Provider overloaded'],
  ['server', 'Provider error'],
  ['network', 'Network error'],
  ['stalled', 'Provider stalled'],
  ['quota', 'Quota exhausted'],
])

/** Whether the step waits instead of failing: a transient failure, or a quota whose reset the provider named. */
const waitable = (error: ModelError): boolean => transient.has(error.reason) || (error.reason === 'quota' && error.retryAfterMillis !== undefined)

/** The failure as the step's committed result, or `undefined` when no wait fixes it and the run fails as before. */
const limitedOf = (error: ModelError): LimitedStep | undefined =>
  waitable(error)
    ? {
        _tag: 'Limited',
        model: error.model,
        provider: error.provider,
        reason: error.reason,
        message: error.message,
        hint: error.hint,
        retryAfterMillis: error.retryAfterMillis ?? null,
      }
    : undefined

/**
 * What the run does after attempt `attempt` failed: wait `waitMillis` and try again, or fail with `error`. The deadline
 * itself is computed and journaled by the wait (`awaitEvent`), so a replay waits for the same instant.
 */
type RetryPlan = { readonly _tag: 'Wait'; readonly waitMillis: number; readonly reason: WaitReason } | { readonly _tag: 'Fail'; readonly error: ModelError }

/** What the two ceiling failures say: `plan` gives each its own, smaller retry budget. */
const ceilingMarker = "(the step's ceiling, waits before the call included)"
const firstPartMarker = '(no first part from the provider, waits before the call included)'
const ceilingRetries = 1
const firstPartRetries = 3

/**
 * The provider's `retry-after` when it gave one, else exponential backoff capped at `maxWaitMillis`. A wait longer than
 * `maxWaitMillis` (a spent quota or a rate limit resetting hours away) or the last of `maxAttempts` fails the run with
 * the provider's reason: a run parked with no deadline sat `waiting` for hours with nobody told (2026-12-17).
 */
const plan = (input: {
  readonly limited: LimitedStep
  readonly attempt: number
  readonly settings: ModelRetrySettings
  readonly retryNow: string
  /** A number in [0, 1) spreading the backoff; `0` keeps it exact (tests, replays). */
  readonly jitter: number
}): RetryPlan => {
  const { limited, attempt, settings } = input
  const label = labels.get(limited.reason) ?? 'Model unavailable'
  const asked = limited.retryAfterMillis
  const quota = limited.reason === 'quota'
  // Up to a quarter more, so turns stalled on one shared wait do not all retry at the same instant.
  const backoff = Math.min(Math.round(settings.baseDelayMillis * 2 ** (attempt - 1) * (1 + input.jitter * 0.25)), settings.maxWaitMillis)
  const wait = asked ?? backoff
  const reason = (hint: string | null): WaitReason => ({
    label,
    detail: limited.message,
    hint,
    attempt,
    attempts: settings.maxAttempts,
    retryNow: input.retryNow,
  })
  const fail = (why: string): RetryPlan => ({
    _tag: 'Fail',
    error: new ModelError({
      model: limited.model,
      provider: limited.provider,
      reason: isModelErrorReason(limited.reason) ? limited.reason : 'unknown',
      message: `${limited.message} (${why})`,
      hint: limited.hint,
      ...(asked === null ? {} : { retryAfterMillis: asked }),
    }),
  })
  if (wait > settings.maxWaitMillis)
    return fail(`it asked to wait ${Math.ceil(wait / 60_000)} min, over the ${Math.ceil(settings.maxWaitMillis / 60_000)} min limit`)
  if (quota && asked !== null) return { _tag: 'Wait', waitMillis: asked, reason: reason(limited.hint) }
  const ceilingHit = limited.reason === 'stalled' && limited.message.includes(ceilingMarker)
  const firstPartHit = limited.reason === 'stalled' && limited.message.includes(firstPartMarker)
  const capped = (ceilingHit && attempt > ceilingRetries) || (firstPartHit && attempt > firstPartRetries)
  if (attempt >= settings.maxAttempts || capped) return fail(`gave up after ${attempt} attempt${attempt === 1 ? '' : 's'}`)
  return { _tag: 'Wait', waitMillis: wait, reason: reason(null) }
}

/** What a step tells its ceiling: `streaming` on every part the provider sends, `answered` once the call settled. */
export interface CeilingSignals {
  readonly streaming: Effect.Effect<void>
  readonly answered: Effect.Effect<void>
}

type CeilingPhase = 'waiting' | 'streaming' | 'answered'

/**
 * Bounds one attempt in two phases. Until the provider streams a first part, `firstPartTimeoutMillis` from the start:
 * the provider's own first-byte bound starts only once the request is sent, and a wait in front of it (account pick,
 * admission, a `models.invoke` wrapper) or in the step around it had no bound at all, so a step could sit `running` for
 * hours with no call made. Then `stepTimeoutMillis` from the start, as a last-resort backstop over a stream the
 * provider's idle bound keeps alive. Either one ends the attempt as `stalled` for `plan` to retry. Once the call
 * answered, the step posts its message: neither bound counts then, so a retry never posts the same step twice.
 */
const withinCeiling =
  (input: { readonly model: string; readonly settings: ModelRetrySettings }) =>
  <A, E, R>(attempt: (signals: CeilingSignals) => Effect.Effect<A, E, R>): Effect.Effect<A, E | ModelError, R> =>
    Effect.gen(function* () {
      const total = input.settings.stepTimeoutMillis
      const first = input.settings.firstPartTimeoutMillis
      const firstBound = first > 0 && (total === 0 || first < total) ? first : 0
      if (total === 0 && firstBound === 0) return yield* attempt({ streaming: Effect.void, answered: Effect.void })
      const phase = yield* Ref.make<CeilingPhase>('waiting')
      const fiber = yield* Effect.forkChild(
        attempt({
          streaming: Ref.update(phase, current => (current === 'waiting' ? 'streaming' : current)),
          answered: Ref.set(phase, 'answered'),
        }),
      )
      const stalled = (seconds: number, marker: string) =>
        Effect.andThen(
          Fiber.interrupt(fiber),
          Effect.fail(
            new ModelError({
              model: input.model,
              provider: providerOf(input.model),
              reason: 'stalled',
              message: `${input.model} gave no answer within ${seconds}s ${marker}`,
              hint: 'The step is retried; raise agent-loop.modelRetry.firstPartTimeoutSeconds or stepTimeoutSeconds if a step legitimately waits longer.',
            }),
          ),
        )
      if (firstBound > 0) {
        const early = yield* Fiber.await(fiber).pipe(Effect.timeoutOption(Duration.millis(firstBound)))
        if (Option.isSome(early)) return yield* early.value
        if ((yield* Ref.get(phase)) === 'waiting') return yield* stalled(firstBound / 1000, firstPartMarker)
      }
      if (total === 0) return yield* Fiber.join(fiber)
      const late = yield* Fiber.await(fiber).pipe(Effect.timeoutOption(Duration.millis(total - firstBound)))
      if (Option.isSome(late)) return yield* late.value
      if ((yield* Ref.get(phase)) === 'answered') return yield* Fiber.join(fiber)

      return yield* stalled(total / 1000, ceilingMarker)
    })

/** The event that ends a retry wait at once: Retry now on any surface sends it with `runs.signal`. */
const retryNowEvent = (runId: string) => `agent.retry-now:${runId}`

export class ModelRetry {
  static readonly limitedOf = limitedOf
  static readonly plan = plan
  static readonly retryNowEvent = retryNowEvent
  static readonly withinCeiling = withinCeiling
}
