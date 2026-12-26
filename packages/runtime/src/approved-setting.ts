import type { ChangedSetting } from '@notrecode/runtime-contracts/approved-changes'
import { Context, Effect, Equal, type Schema } from 'effect'

type Allowed = Pick<ChangedSetting, 'key' | 'before' | 'after'>

const Current = Context.Reference<Allowed | undefined>('notrecode/runtime/ApprovedSetting', { defaultValue: () => undefined })

/** The settings writes a yes started: a value of the same shape put in context by anyone else counts for nothing. */
const started = new WeakSet<Allowed>()

/** Runs the write of one setting a person said yes to; only that key, from that value to that value, passes. */
const allowing =
  (setting: ChangedSetting) =>
  <A, E, R>(write: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const allowed: Allowed = Object.freeze({ key: setting.key, before: setting.before, after: setting.after })
      started.add(allowed)

      return Effect.ensuring(
        Effect.provideService(write, Current, allowed),
        Effect.sync(() => started.delete(allowed)),
      )
    })

const current = Effect.map(Effect.service(Current), allowed => (allowed !== undefined && started.has(allowed) ? allowed : undefined))

/** Whether a document may go from `before` to `after` there: a document that did not set it yet starts from what applied. */
const covers = (allowed: Allowed, before: Schema.Json | undefined, after: Schema.Json | undefined) =>
  Equal.equals(after, allowed.after) && (before === undefined || Equal.equals(before, allowed.before))

/** The one settings write a person's yes lets an agent make. It is used by `ApprovedChanges` alone and exported by nothing. */
export class ApprovedSetting {
  static readonly allowing = allowing
  static readonly current = current
  static readonly covers = covers
}
