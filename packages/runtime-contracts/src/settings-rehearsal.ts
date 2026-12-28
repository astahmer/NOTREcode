import { Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Context, Effect, Option } from 'effect'
import { ConfigStore, ConfigStoreFailure, type ConfigStoreShape } from './services.ts'

interface SettingRefusal {
  readonly message: string
  readonly hint: string
}

/** The change of the settings a guard follows before anyone is asked about it: what it was refused, or asks a person for. */
interface Rehearsal {
  refused: SettingRefusal | undefined
  asked: string | undefined
}

const Current = Context.Reference<Rehearsal | undefined>('notrecode/runtime-contracts/SettingsRehearsal', { defaultValue: () => undefined })

/** The stores that keep to a rehearsal; a change through any other store is not followed, because it would be written. */
const keeping = new WeakSet<ConfigStoreShape>()

/** Marks a store whose every write goes through `write` below. */
const kept = (store: ConfigStoreShape): ConfigStoreShape => {
  keeping.add(store)

  return store
}

/** Notes a refusal for the guard that follows this change, if one does. */
const refuse = <R extends SettingRefusal>(refused: R): Effect.Effect<R> =>
  Effect.map(Current, rehearsal => {
    if (rehearsal !== undefined) rehearsal.refused ??= refused

    return refused
  })

/** Notes what a person is asked first, for the guard that follows this change; `false` when none does. */
const ask = (reason: string): Effect.Effect<boolean> =>
  Effect.map(Current, rehearsal => {
    if (rehearsal !== undefined) rehearsal.asked ??= reason

    return rehearsal !== undefined
  })

const stopped = (location: string) => new ConfigStoreFailure({ location, message: 'this was only a check', hint: 'Nothing was written.' })

/** Writes, or stops there while a guard follows the change: every check has passed by then and the file stays as it is. */
const write = <A>(location: string, change: Effect.Effect<A, ConfigStoreFailure>): Effect.Effect<A, ConfigStoreFailure> =>
  Effect.flatMap(Current, rehearsal => (rehearsal === undefined ? change : Effect.fail(stopped(location))))

/** Every write of one change, in order. A guard that follows it reads the checks of each, and the change always stops here. */
const writes = <A>(location: string, changes: ReadonlyArray<Effect.Effect<A, ConfigStoreFailure>>): Effect.Effect<ReadonlyArray<A>, ConfigStoreFailure> =>
  Effect.flatMap(Current, rehearsal =>
    rehearsal === undefined
      ? Effect.forEach(changes, change => change)
      : Effect.andThen(
          Effect.forEach(changes, change => Effect.exit(change), { discard: true }),
          Effect.fail(stopped(location)),
        ),
  )

/**
 * What a call that changes settings will be refused or asked for, as the verdict of a guard, so nobody says yes to a call that is
 * refused after it: the change runs up to the first file it would write. A refusal wins over a question. A call a plugin makes for its own operation
 * (`Participants.asPartOf`) asks nobody, so it keeps its own refusal.
 */
const verdict = Effect.fn('settings change rehearse')(function* <A, E, R>(store: Option.Option<ConfigStoreShape>, change: Effect.Effect<A, E, R>) {
  const { participant } = yield* CurrentInvocation
  if (participant.kind === 'service' || !Option.exists(store, each => keeping.has(each)) || (yield* callerIsPerson)) return Verdict.allow
  const rehearsal: Rehearsal = { refused: undefined, asked: undefined }
  yield* Effect.exit(Effect.provideService(change, Current, rehearsal))
  const { refused, asked } = rehearsal
  if (refused !== undefined) return Verdict.deny(`${refused.message}. ${refused.hint}`)

  return asked === undefined ? Verdict.allow : Verdict.ask(asked)
})

/** The runtime's store, for a plugin whose operation changes settings through another one. */
const store = Effect.serviceOption(ConfigStore)

export class SettingsRehearsal {
  static readonly kept = kept
  static readonly refuse = refuse
  static readonly ask = ask
  static readonly write = write
  static readonly writes = writes
  static readonly verdict = verdict
  static readonly store = store
}
