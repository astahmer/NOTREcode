import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { runtimeSettings } from '@notrecode/runtime-contracts/settings'
import { ConfigStoreFailure, type ConfigStoreShape, type ConfigTarget, type JsonObject } from '@notrecode/runtime-contracts/services'
import { Effect, Equal, Option, type Schema } from 'effect'
import { ApprovedSetting } from './approved-setting.ts'
import type { BuiltinPlugin } from './builtins.ts'
import { UserProfiles } from './user-profiles.ts'

/**
 * The settings only a person changes, because they decide what a person is asked: each is marked where it is declared
 * (`RuntimeSetting.person`, `BuiltinPlugin.personSettings`, `BuiltinPlugin.personLoosens`), and every write of a configuration document compares the
 * marked ones before and after. A new setting is covered by its mark, and a new way to write one by the store it goes through.
 */
type Marked = Pick<BuiltinPlugin, 'id' | 'personSettings' | 'personAsks' | 'personLoosens'>

const isObject = (value: Schema.Json | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

const at = (document: JsonObject, path: ReadonlyArray<string>) =>
  path.reduce<Schema.Json | undefined>((value, segment) => (isObject(value) ? value[segment] : undefined), document)

/** The marked keys and where each sits in a configuration document. */
const paths = (catalog: ReadonlyArray<Marked>): ReadonlyArray<{ readonly key: string; readonly path: ReadonlyArray<string> }> => [
  ...Object.entries(runtimeSettings).flatMap(([key, setting]) => (setting.person === true ? [{ key, path: key.split('.') }] : [])),
  ...catalog.flatMap(entry =>
    (entry.personSettings ?? []).map(field => ({
      key: `${entry.id}.${field}`,
      path: ['plugins', 'builtin', entry.id, ...(field === 'enabled' ? [field] : ['config', field])],
    })),
  ),
]

/** The first field one document sets looser than the other, among those anyone may tighten. */
const loosened = (catalog: ReadonlyArray<Marked>, value: (path: ReadonlyArray<string>) => readonly [Schema.Json | undefined, Schema.Json | undefined]) =>
  catalog
    .flatMap(entry => Object.entries(entry.personLoosens ?? {}).map(([field, loosens]) => ({ id: entry.id, field, loosens })))
    .find(({ id, field, loosens }) => {
      const [before, after] = value(['plugins', 'builtin', id, 'config', field])
      return !Equal.equals(before, after) && loosens(before, after)
    })

/** What a profile takes from others: changing it in an existing profile changes what a person already chose. */
const composition = ['extends', 'use', 'imports']

/** The first marked setting two versions of one document disagree on. `profile`: the settings sit under `config`. */
const changed = (options: {
  readonly catalog: ReadonlyArray<Marked>
  readonly profile: boolean
  readonly before: JsonObject | undefined
  readonly after: JsonObject
}): string | undefined => {
  const { before, after } = options
  const prefix = options.profile ? ['config'] : []
  const values = (path: ReadonlyArray<string>) => [at(before ?? {}, path), at(after, path)] as const
  const differs = (path: ReadonlyArray<string>) => !Equal.equals(...values(path))
  const looser = loosened(options.catalog, path => values([...prefix, ...path]))
  const setting = paths(options.catalog).find(({ path }) => differs([...prefix, ...path]))?.key ?? (looser && `${looser.id}.${looser.field}`)
  if (setting !== undefined || !options.profile || before === undefined) return setting

  return composition.some(field => differs([field])) ? 'profile.default' : undefined
}

/** How an agent asks a person for a marked setting instead, when its plugin has a card for it. */
const asks = (catalog: ReadonlyArray<Marked>, key: string): string | undefined =>
  catalog.find(entry => key.startsWith(`${entry.id}.`))?.personAsks?.[key.slice(key.indexOf('.') + 1)]

/** The one next step a refusal names. */
const nextStep = (key: string, ask: string | undefined) => {
  if (ask !== undefined) return ask
  if (key.startsWith('profile.')) return 'Ask the user to do it themselves: `notre profiles use <name>` chooses a profile.'
  if (key.endsWith('.enabled')) return `Ask the user to switch it themselves: \`notre plugins enable|disable ${key.slice(0, -'.enabled'.length)}\`.`
  return `Ask the user to run \`notre config set ${key} …\` themselves.`
}

interface PersonRefusal {
  readonly message: string
  readonly hint: string
}

/** Why the caller may not change `key`, or `undefined` for a person (and the process itself). */
const refusal = (key: string, ask?: string): Effect.Effect<PersonRefusal | undefined> =>
  Effect.map(Effect.service(CurrentInvocation), ({ participant }) =>
    participant.kind === 'human'
      ? undefined
      : {
          message: `${participant.kind} "${participant.id}" cannot change ${key}`,
          hint: `Only a person changes what they are asked and which profile applies. ${nextStep(key, ask)}`,
        },
  )

/**
 * `refusal` for a writer that saves through the guarded store: the one write a person's yes covers passes here, because
 * the store holds it to the value they were shown.
 */
const refusalBeforeStore = (key: string, ask?: string): Effect.Effect<PersonRefusal | undefined> =>
  Effect.flatMap(ApprovedSetting.current, allowed => (allowed !== undefined && allowed.key === key ? Effect.succeed(undefined) : refusal(key, ask)))

/** The profile names something already refers to: a choice in the configuration, or another profile that builds on it. */
const referredTo = Effect.fn('profile references')(function* (options: {
  readonly store: ConfigStoreShape
  readonly project: string | null
  readonly requested: string | undefined
}) {
  const { store, project, requested } = options
  const places = project === null ? [null] : [null, project]
  const names = new Set<string>(requested === undefined ? [] : [requested])
  const add = (value: Schema.Json | undefined) => {
    if (typeof value === 'string') names.add(UserProfiles.parseExtendsEntry(value).name)
  }
  const targets: ReadonlyArray<ConfigTarget> = [{ scope: 'installation' }, ...(project === null ? [] : [{ scope: 'project' as const, project }])]
  for (const document of yield* Effect.forEach(targets, target => store.read(target))) {
    const profile = Option.getOrElse(document, (): JsonObject => ({}))['profile']
    if (!isObject(profile)) continue
    add(profile['default'])
    if (isObject(profile['projects'])) Object.values(profile['projects']).forEach(add)
  }
  const stored = yield* Effect.forEach(places, place =>
    Effect.flatMap(store.listProfiles({ project: place }), found =>
      Effect.forEach(found, name => Effect.map(store.read({ scope: 'profile', name, project: place }), document => ({ name, document }))),
    ),
  )
  for (const { name, document } of stored.flat()) {
    names.add(name)
    const { extends: parent, use } = Option.getOrElse(document, (): JsonObject => ({}))
    add(parent)
    if (Array.isArray(use)) use.forEach(add)
  }

  return names
})

const catalogWithout = (catalog: ReadonlyArray<Marked>, key: string): ReadonlyArray<Marked> =>
  catalog.map(entry =>
    entry.personSettings === undefined ? entry : { ...entry, personSettings: entry.personSettings.filter(field => `${entry.id}.${field}` !== key) },
  )

/** The runtime's store as plugins write through it: a caller that is not a person cannot change a marked setting. */
const guarded = (options: {
  readonly store: ConfigStoreShape
  readonly catalog: ReadonlyArray<Marked>
  readonly project: string | null
  /** The profile this process was started with (`NOTRECODE_PROFILE`). */
  readonly requested: string | undefined
}): ConfigStoreShape => {
  const { store, catalog } = options
  const refuse = (target: ConfigTarget, key: string) =>
    Effect.flatMap(refusal(key, asks(catalog, key)), refused =>
      refused === undefined ? Effect.void : Effect.fail(new ConfigStoreFailure({ location: store.location(target), ...refused })),
    )
  /** The refusal itself comes first, so a person's write reads nothing more than before. */
  const unlessPerson = <E>(check: Effect.Effect<void, E>) => Effect.flatMap(refusal(''), refused => (refused === undefined ? Effect.void : check))

  return {
    ...store,
    write: (target, document) =>
      Effect.andThen(
        unlessPerson(
          Effect.gen(function* () {
            const profile = target.scope === 'profile'
            const before = Option.getOrUndefined(yield* store.read(target))
            const allowed = yield* ApprovedSetting.current
            const prefix = profile ? ['config'] : []
            const path = allowed === undefined ? undefined : paths(catalog).find(marked => marked.key === allowed.key)?.path
            const covered =
              allowed !== undefined &&
              path !== undefined &&
              ApprovedSetting.covers(allowed, at(before ?? {}, [...prefix, ...path]), at(document, [...prefix, ...path]))
            // The yes covers its own setting; every other marked one still needs a person.
            const rest = covered ? catalogWithout(catalog, allowed.key) : catalog
            const key = changed({ catalog: rest, profile, before, after: document })
            if (key !== undefined) return yield* refuse(target, key)
            if (profile && before === undefined && (yield* referredTo(options)).has(target.name)) return yield* refuse(target, 'profile.default')
          }),
        ),
        store.write(target, document),
      ),
    remove: target => Effect.andThen(refuse(target, target.scope === 'profile' ? 'profile.default' : 'approvals.mode'), store.remove(target)),
  }
}

export class PersonSettings {
  static readonly paths = paths
  static readonly changed = changed
  static readonly refusal = refusal
  static readonly refusalBeforeStore = refusalBeforeStore
  static readonly asks = asks
  static readonly guarded = guarded
}
