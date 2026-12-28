import { CurrentApproval } from '@notrecode/kernel/approval'
import { Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, CurrentInvocation, type Participant, Participants } from '@notrecode/kernel/invocation'
import { runtimeSettings } from '@notrecode/runtime-contracts/settings'
import { ConfigStoreFailure, type ConfigStoreShape, type ConfigTarget, type JsonObject } from '@notrecode/runtime-contracts/services'
import { Effect, Equal, Option, type Schema } from 'effect'
import { SettingsRehearsal } from '@notrecode/runtime-contracts/settings-rehearsal'
import { ApprovedSetting } from './approved-setting.ts'
import type { BuiltinPlugin } from './builtins.ts'
import { UserProfiles } from './user-profiles.ts'

/**
 * The settings only a person changes, because they decide what a person is asked: each is marked where it is declared
 * (`RuntimeSetting.person`, `BuiltinPlugin.personSettings`, `BuiltinPlugin.personLoosens`), and every write of a configuration document compares the
 * marked ones before and after. A new setting is covered by its mark, and a new way to write one by the store it goes through.
 */
type Marked = Pick<BuiltinPlugin, 'id' | 'personSettings' | 'personAsks' | 'personLoosens' | 'personStates' | 'asksWhile'>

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

const replacedAt = (document: JsonObject, [first = '', ...rest]: ReadonlyArray<string>, value: Schema.Json): JsonObject => {
  const inner = document[first]
  return { ...document, [first]: rest.length === 0 ? value : replacedAt(isObject(inner) ? inner : {}, rest, value) }
}

/** Where settings sit in one document: at its top, or in a profile under `config` and in each profile it carries by value. */
const roots = (document: JsonObject, profile: boolean): ReadonlyArray<ReadonlyArray<string>> => {
  if (!profile) return [[]]
  const { imports } = document

  return [['config'], ...(isObject(imports) ? Object.keys(imports).map(name => ['imports', name, 'config']) : [])]
}

/**
 * The document a caller who is not a person may store: every value that can say a person made it (`personStates`) is what its
 * entry keeps of it. Read against the same file as it was, so a choice the write does not touch stays the person's.
 */
const stated = (options: {
  readonly catalog: ReadonlyArray<Marked>
  readonly profile: boolean
  readonly before: JsonObject | undefined
  readonly after: JsonObject
}): JsonObject =>
  options.catalog
    .flatMap(entry => Object.entries(entry.personStates ?? {}).map(([field, keeps]) => ({ place: ['plugins', 'builtin', entry.id, 'config', field], keeps })))
    .flatMap(({ place, keeps }) => roots(options.after, options.profile).map(root => ({ path: [...root, ...place], keeps })))
    .reduce((document, { path, keeps }) => {
      const after = at(document, path)
      if (after === undefined) return document
      const kept = keeps(at(options.before ?? {}, path), after)

      return Equal.equals(kept, after) ? document : replacedAt(document, path, kept)
    }, options.after)

/**
 * The document as its caller may store it: a person's as they wrote it, anyone else's as `stated` reads it. The file is read
 * for the second only, so a person can still replace one that cannot be read.
 */
const storable = <E, R>(options: Omit<Parameters<typeof stated>[0], 'before'> & { readonly before: Effect.Effect<Option.Option<JsonObject>, E, R> }) =>
  Effect.flatMap(callerIsPerson, person =>
    person ? Effect.succeed(options.after) : Effect.map(options.before, before => stated({ ...options, before: Option.getOrUndefined(before) })),
  )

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
  Effect.flatMap(CurrentInvocation, ({ participant }) =>
    Participants.actsAsPerson(participant)
      ? Effect.succeed(undefined)
      : SettingsRehearsal.refuse({
          message: `${participant.kind} "${participant.id}" cannot change ${key}`,
          hint: `Only a person changes what they are asked and which profile applies. ${nextStep(key, ask)}`,
        }),
  )

/**
 * `refusal` for a writer that saves through the guarded store: the one write a person's yes covers passes here, because
 * the store holds it to the value they were shown.
 */
const refusalBeforeStore = (key: string, ask?: string): Effect.Effect<PersonRefusal | undefined> =>
  Effect.flatMap(ApprovedSetting.current, allowed => (allowed !== undefined && allowed.key === key ? Effect.succeed(undefined) : refusal(key, ask)))

/** Where a setting an entry relies on sits in a configuration document. */
const reliedPath = (catalog: ReadonlyArray<Marked>, key: string): ReadonlyArray<string> => {
  const [entry = '', ...field] = key.split('.')
  if (!catalog.some(({ id }) => id === entry)) return key.split('.')

  return ['plugins', 'builtin', entry, ...(field[0] === 'enabled' ? field : ['config', ...field])]
}

/** What is read of the running configuration: each entry's own config. */
interface Running {
  readonly plugins: { readonly builtin: Readonly<Record<string, { readonly config?: Schema.Json }>> }
}

interface Relied {
  readonly key: string
  readonly because: string
}

/** The settings entries rely on now, read from the running configuration: a change never decides whether it is asked about. */
const relied = (catalog: ReadonlyArray<Marked>, running: Running): ReadonlyArray<Relied> =>
  catalog.flatMap(({ id, asksWhile }) =>
    asksWhile === undefined || !asksWhile.when(running.plugins.builtin[id]?.config ?? {})
      ? []
      : asksWhile.settings.map(key => ({ key, because: asksWhile.because })),
  )

/** The first setting an entry relies on that two versions of one document disagree on. */
const changedRelied = (options: {
  readonly catalog: ReadonlyArray<Marked>
  readonly running: Running
  readonly profile: boolean
  readonly before: JsonObject | undefined
  readonly after: JsonObject
}): Relied | undefined => {
  const prefix = options.profile ? ['config'] : []

  return relied(options.catalog, options.running).find(({ key }) => {
    const path = [...prefix, ...reliedPath(options.catalog, key)]
    return !Equal.equals(at(options.before ?? {}, path), at(options.after, path))
  })
}

/** A person, and a server's own job nobody is there to answer for, are not asked; whoever acts for an agent is, as the agent. */
const isAsked = ({ kind, onBehalfOf }: Participant): boolean => {
  if (kind === 'human') return onBehalfOf !== undefined
  if (kind === 'service' || kind === 'webhook' || kind === 'worker') return onBehalfOf !== undefined && isAsked(onBehalfOf)
  if (kind === 'automation') return onBehalfOf === undefined || isAsked(onBehalfOf)

  return true
}

/** The question a change of `relied` asks first; none for a caller nobody is asked about, or once a person said yes. */
const question = Effect.fn('relied setting question')(function* (relied: Relied | undefined) {
  if (relied === undefined || (yield* CurrentApproval) !== undefined) return undefined
  const { participant } = yield* CurrentInvocation

  return isAsked(participant) ? `${participant.kind} "${participant.id}" wants to change ${relied.key} ${relied.because}` : undefined
})

/** Lets a change of a relied setting through once a person said yes; a guard that follows the change asks them instead. */
const questionBeforeStore = Effect.fn('relied setting check')(function* (relied: Relied | undefined) {
  const asked = yield* question(relied)
  if (asked === undefined || (yield* SettingsRehearsal.ask(asked))) return undefined
  const refused: PersonRefusal = {
    message: `${asked}, and nobody was asked`,
    hint: 'Make this change in a call of its own (`config.set`, `plugins.configure`), which asks the user first.',
  }

  return refused
})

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
  readonly running: Effect.Effect<Running>
  readonly project: string | null
  /** The profile this process was started with (`NOTRECODE_PROFILE`). */
  readonly requested: string | undefined
}): ConfigStoreShape => {
  const { store, catalog } = options
  const refuse = (target: ConfigTarget, key: string) => Effect.flatMap(refusal(key, asks(catalog, key)), refused => failed(target, refused))
  const failed = (target: ConfigTarget, refused: PersonRefusal | undefined) =>
    refused === undefined ? Effect.void : Effect.fail(new ConfigStoreFailure({ location: store.location(target), ...refused }))
  /** The refusal itself comes first, so a person's write reads nothing more than before. */
  const unlessPerson = <E>(check: Effect.Effect<void, E>) => Effect.flatMap(callerIsPerson, person => (person ? Effect.void : check))

  return SettingsRehearsal.kept({
    ...store,
    write: (target, document, how) =>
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
            // A profile nothing refers to yet changes nothing that runs.
            if (profile && before === undefined) return
            const running = yield* options.running
            yield* failed(target, yield* questionBeforeStore(changedRelied({ catalog, running, profile, before, after: document })))
          }),
        ),
        SettingsRehearsal.write(
          store.location(target),
          how?.putsBack === true
            ? store.write(target, document)
            : Effect.flatMap(storable({ catalog, profile: target.scope === 'profile', before: store.read(target), after: document }), kept =>
                store.write(target, kept),
              ),
        ),
      ),
    remove: target =>
      Effect.andThen(
        refuse(target, target.scope === 'profile' ? 'profile.default' : 'approvals.mode'),
        SettingsRehearsal.write(store.location(target), store.remove(target)),
      ),
  })
}

/**
 * A refusal as the verdict of a guard: said before anyone is asked, so nobody says yes to a call that is refused after it.
 * The write itself still checks: a guard sees the call, the write sees the file.
 */
const verdict = (refused: PersonRefusal | undefined): Verdict => (refused === undefined ? Verdict.allow : Verdict.deny(`${refused.message}. ${refused.hint}`))

export class PersonSettings {
  static readonly verdict = verdict
  static readonly paths = paths
  static readonly changed = changed
  static readonly storable = storable
  static readonly refusal = refusal
  static readonly refusalBeforeStore = refusalBeforeStore
  static readonly asks = asks
  static readonly guarded = guarded
  static readonly relied = relied
  static readonly changedRelied = changedRelied
  static readonly question = question
  static readonly questionBeforeStore = questionBeforeStore
}
