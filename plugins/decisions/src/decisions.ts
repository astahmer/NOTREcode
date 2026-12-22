import { type Decision, DecisionLog } from '@notrecode/kernel/explain'
import { ContentHash } from '@notrecode/kernel/hash'
import { Clock, Context, Effect, Layer, type Scope } from 'effect'
import type { DecisionEntry } from './decisions-contracts.ts'

/** Which allowed verdicts to keep besides denials, asks and approvals: off by default, sampled per call. */
export interface AllowedPolicy {
  /** Share of calls whose `Allow` verdicts are kept, 0 to 1, decided per call and guard (a hash, so a call is kept or not as a whole). */
  readonly sampleRate: number
}

export interface DecisionRingShape {
  readonly record: (decision: Decision) => void
  /** Whether the kernel should hand over `Allow` verdicts too (`DecisionLog.recordsAllowed`). */
  readonly recordsAllowed: () => boolean
  /** Sets the allowed-verdict policy for the caller's scope; closing it restores the previous one, unless a later call replaced it. */
  readonly allowAllowed: (policy: AllowedPolicy | undefined) => Effect.Effect<void, never, Scope.Scope>
  /** Oldest first; at most `limit` of the newest entries. */
  readonly recent: (limit?: number) => ReadonlyArray<DecisionEntry>
  /** Verdicts any process recorded (`sqlDecisionRing`), oldest first; absent for the in-memory ring. */
  readonly persisted?: (limit?: number) => Effect.Effect<ReadonlyArray<DecisionEntry>>
}

export class DecisionRing extends Context.Service<DecisionRing, DecisionRingShape>()('notrecode/observability/DecisionRing') {}

/** `DecisionEntry` with writable fields, so `approvedBy` is set only on an `Allow` an approval admitted. */
type DecisionEntryFields = { -readonly [Key in keyof DecisionEntry]: DecisionEntry[Key] }

/** Deterministic: the same call and guard are kept or skipped alike in every process. */
const sampled = (decision: Decision, rate: number) =>
  rate >= 1 || (rate > 0 && ContentHash.of(`${decision.correlationId}|${decision.operationId}|${decision.contribution}`) / 0xffffffff < rate)

export const makeRing = (capacity: number) =>
  Effect.map(Clock.Clock, clock => {
    const slots: Array<DecisionEntry> = []
    let sequence = 0
    let allowed: { readonly policy: AllowedPolicy } | undefined
    /** The entry it stored, or `undefined` when an `Allow` was not sampled. */
    const record = (decision: Decision): DecisionEntry | undefined => {
      if (decision.verdict._tag === 'Allow' && decision.approvedBy === undefined && (allowed === undefined || !sampled(decision, allowed.policy.sampleRate)))
        return undefined
      const entry: DecisionEntryFields = {
        sequence,
        at: clock.currentTimeMillisUnsafe(),
        operationId: decision.operationId,
        contribution: decision.contribution,
        verdict: decision.verdict,
        correlationId: decision.correlationId,
      }
      if (decision.approvedBy !== undefined) entry.approvedBy = decision.approvedBy
      slots[sequence % capacity] = entry
      sequence++
      return entry
    }
    return {
      record,
      recordsAllowed: () => allowed !== undefined,
      allowAllowed: (policy: AllowedPolicy | undefined) =>
        Effect.sync(() => {
          const current = policy === undefined ? undefined : { policy }
          // Hot reload is make-before-break: the old generation's release must not undo the new one's policy.
          const restore = (previous: typeof allowed) =>
            Effect.sync(() => {
              if (allowed === current) allowed = previous
            })
          const release = restore(allowed)
          allowed = current
          return release
        }).pipe(Effect.flatMap(release => Effect.addFinalizer(() => release))),
      recent: (limit = capacity) => {
        const count = Math.min(limit, capacity, sequence)
        return Array.from({ length: count }, (_, index) => slots[(sequence - count + index) % capacity]).filter(entry => entry !== undefined)
      },
    } satisfies DecisionRingShape & { readonly record: (decision: Decision) => DecisionEntry | undefined }
  })

/**
 * Keeps the last `capacity` guard verdicts and installs itself as the kernel's `DecisionLog`. Provide it where callers
 * run (the entry point), because the kernel reads `DecisionLog` from the invoking fiber.
 */
export const decisionRing = (options: { readonly capacity?: number } = {}): Layer.Layer<DecisionRing> => {
  const ring = Layer.effect(DecisionRing, makeRing(Math.max(1, options.capacity ?? 256)))
  return Layer.provideMerge(
    Layer.effect(
      DecisionLog,
      Effect.map(DecisionRing, entries => ({ record: entries.record, recordsAllowed: entries.recordsAllowed })),
    ),
    ring,
  )
}
