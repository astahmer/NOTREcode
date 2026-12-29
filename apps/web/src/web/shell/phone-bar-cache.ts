import { Command, Component } from '@effect/ui'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Effect, Schema } from 'effect'
import { RegionPrefs } from './region-prefs.ts'

/**
 * The phone bar's plugin places as this device last drew them, and how the person arranged the bar (`web.regions`). A
 * reload drew the shell's own places alone until the plugins' UI registered, then every place slid aside for PRs. The
 * first paint draws the remembered places, and the registry's own replace them once it loaded.
 */

const KnownPlace = Schema.Struct({
  id: Schema.String,
  title: Schema.optionalKey(Schema.String),
  icon: Schema.optionalKey(Schema.String),
  rank: Schema.optionalKey(Schema.Finite),
  before: Schema.optionalKey(Schema.Array(Schema.String)),
  after: Schema.optionalKey(Schema.Array(Schema.String)),
  replace: Schema.optionalKey(Schema.String),
  hiddenByDefault: Schema.optionalKey(Schema.Boolean),
  command: Schema.Struct({ command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }),
})
type KnownPlace = typeof KnownPlace.Type

export const KnownPhoneBar = Schema.Struct({ places: Schema.Array(KnownPlace), prefs: Schema.optionalKey(RegionPrefs) })
type KnownPhoneBar = typeof KnownPhoneBar.Type

const store = deviceStore('notrecode.phone-bar', KnownPhoneBar, { places: [] })

/** A registry item, whose absent fields may be present and undefined. */
type Registered = { readonly [Key in keyof Omit<KnownPlace, 'id' | 'command'>]?: KnownPlace[Key] | undefined } & {
  readonly id: string
  readonly command?: KnownPlace['command'] | undefined
}

const placeOf = (item: Registered): ReadonlyArray<KnownPlace> =>
  item.command === undefined
    ? []
    : [
        {
          id: item.id,
          ...(item.title === undefined ? {} : { title: item.title }),
          ...(item.icon === undefined ? {} : { icon: item.icon }),
          ...(item.rank === undefined ? {} : { rank: item.rank }),
          ...(item.before === undefined ? {} : { before: item.before }),
          ...(item.after === undefined ? {} : { after: item.after }),
          ...(item.replace === undefined ? {} : { replace: item.replace }),
          ...(item.hiddenByDefault === undefined ? {} : { hiddenByDefault: item.hiddenByDefault }),
          command: { command: item.command.command, input: item.command.input },
        },
      ]

export class PhoneBarCache {
  /** The remembered bar: no place when nothing is stored, the storage is unreadable or holds another shape. */
  static readonly read = (): KnownPhoneBar => store.read()
  static readonly of = (items: ReadonlyArray<Registered>, prefs: RegionPrefs | undefined): KnownPhoneBar => ({
    places: items.flatMap(placeOf),
    ...(prefs === undefined ? {} : { prefs }),
  })
  static readonly same = (a: KnownPhoneBar, b: KnownPhoneBar): boolean => JSON.stringify(a) === JSON.stringify(b)
  static readonly remember = Command.make('RememberPhoneBar', { args: { bar: KnownPhoneBar } }, ({ bar }) =>
    Effect.sync(() => store.write(bar)).pipe(Effect.as(Component.noop)),
  )
}
