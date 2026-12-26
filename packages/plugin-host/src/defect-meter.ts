import type { Contribution, EachContribution } from '@notrecode/kernel/contribution'
import { Cause, Effect, Option, Stream, SubscriptionRef } from 'effect'

type Spec = Contribution['spec']

/**
 * Counts defects (thrown exceptions, `Effect.die`) per plugin version. Typed failures are normal behavior and never count.
 *
 * A defect propagates outwards through every contribution around it, so each one is claimed once, by the innermost
 * contribution it passes: the plugin whose code threw it. Calls a contribution forwards (`next`, `previous`) are
 * marked foreign, so a defect from another plugin's impl is never blamed on the decorator wrapping it.
 */
export const makeDefectMeter = Effect.gen(function* () {
  const counts = yield* SubscriptionRef.make<ReadonlyMap<string, number>>(new Map())
  const claimed = new WeakSet<object>()

  const claim = (owner: string | undefined) => (cause: Cause.Cause<unknown>) =>
    Effect.suspend(() => {
      let fresh = 0
      for (const reason of cause.reasons) {
        if (!Cause.isDieReason(reason)) continue
        // Thrown primitives have no identity of their own; the Die reason travels with them instead.
        const key = typeof reason.defect === 'object' && reason.defect !== null ? reason.defect : reason
        if (claimed.has(key)) continue
        claimed.add(key)
        fresh++
      }
      return owner === undefined || fresh === 0
        ? Effect.void
        : SubscriptionRef.update(counts, previous => new Map(previous).set(owner, (previous.get(owner) ?? 0) + fresh))
    })

  /** Works for both unary (Effect) and streaming (Stream) results, which the erased contribution types do not distinguish. */
  // oxlint-disable-next-line typescript/no-explicit-any -- contribution specs are erased by the kernel; the result is an Effect or a Stream of the operation's types
  const meter = (owner: string | undefined, run: any): any => (Effect.isEffect(run) ? Effect.onError(run, claim(owner)) : Stream.onError(run, claim(owner)))

  /**
   * Runs a call that answers an Effect or a Stream. One that throws instead is counted here, for there is nothing to
   * watch, and thrown on: the kernel makes it the caller's defect. A thrown text gets an identity, so no layer around it
   * counts it again.
   */
  // oxlint-disable-next-line typescript/no-explicit-any -- as `meter`: which of the two a call answers is not known when it throws
  const called = (owner: string | undefined, call: () => any): any => {
    try {
      return meter(owner, call())
    } catch (thrown) {
      // oxlint-disable-next-line notrecode/no-raw-error-in-effect -- the plugin's own thrown text, a defect and not a failure anyone recovers from
      const defect = typeof thrown === 'object' && thrown !== null ? thrown : new Error(String(thrown), { cause: thrown })
      Effect.runFork(claim(owner)(Cause.die(defect)))
      throw defect
    }
  }

  // oxlint-disable-next-line typescript/no-explicit-any -- same erased `next` signature as the kernel's contribution spec
  const foreign = (next: (input: any) => any) => (input: Parameters<typeof next>[0]) => called(undefined, () => next(input))

  const instrumentSpec = (owner: string, spec: Spec): Spec => {
    switch (spec.phase) {
      case 'admit':
        return {
          ...spec,
          guard: input =>
            meter(
              owner,
              Effect.suspend(() => spec.guard(input)),
            ),
        }
      case 'prepare':
        return {
          ...spec,
          map: (input: Parameters<typeof spec.map>[0]) =>
            meter(
              owner,
              Effect.suspend(() => spec.map(input)),
            ),
        }
      case 'around':
        return { ...spec, wrap: next => (input: Parameters<typeof next>[0]) => called(owner, () => spec.wrap(foreign(next))(input)) }
      case 'impl':
        return { ...spec, run: (input, previous) => called(owner, () => spec.run(input, Option.map(previous, foreign))) }
      case 'finalize':
        return {
          ...spec,
          map: (output, input) =>
            meter(
              owner,
              Effect.suspend(() => spec.map(output, input)),
            ),
        }
      case 'observe':
        return {
          ...spec,
          tap: event =>
            meter(
              owner,
              Effect.suspend(() => spec.tap(event)),
            ),
        }
    }
  }

  /** Every contribution of the plugin version `owner` (`id@version`), metered. */
  const instrument = (owner: string, contribution: Contribution | EachContribution): Contribution | EachContribution =>
    'select' in contribution
      ? { ...contribution, build: operation => instrumentSpec(owner, contribution.build(operation)) }
      : { operationId: contribution.operationId, spec: instrumentSpec(owner, contribution.spec) }

  return { counts, instrument }
})
