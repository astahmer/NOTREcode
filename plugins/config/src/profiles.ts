import type { ConfigStoreShape, ConfigTarget, JsonObject } from '@notrecode/runtime-contracts/services'
import { ConfigLayers, distributionProfile, type ProfileConfig, ProfileName, type ResolvedProfile, UserProfileFile, UserProfiles } from '@notrecode/runtime'
import { Effect, Option, Record, Schema, Semaphore } from 'effect'
import { ConfigConfirmationRequired, ConfigImportInvalid, ConfigValueInvalid } from './contracts.ts'
import { ConfigShare, SecretReferences } from './portable.ts'
import {
  type ProfileDetail,
  type ProfileExport,
  type ProfileList,
  type ProfilePlace,
  ProfileRefused,
  type ProfileRow,
  type ProfileSource,
  ProfileUnknown,
  type ProfileWritten,
} from './profile-contracts.ts'
import type { ProfileDiffRow } from './profile-diff.ts'
import type { SettingsRegistry } from './registry.ts'
import { ConfigDocument, type FileLayer, type Layers, type ProfileLayer, resolveSetting, validateDocument } from './resolve.ts'

import { ConfigAccess, type ConfigService } from './service.ts'

export interface ProfileServiceOptions {
  readonly config: ConfigService
  readonly registry: SettingsRegistry
  readonly store: ConfigStoreShape
  /** The runtime's project; `null` when it runs without one. */
  readonly project: string | null
  readonly projectActive: (project: string) => Effect.Effect<boolean>
  readonly env: (name: string) => string | undefined
  /** `packs.list` through the kernel, when the plugin manager serves it. */
  readonly packs: Effect.Effect<Schema.Json | null>
  /**
   * Back to solo before `minimal` becomes the default (multiplayer M64, D155): `sharing.stop` through the kernel when
   * the plugin manager serves it, refused with what still shares; answers whether it stopped sharing. Absent, choosing
   * minimal only writes its name.
   */
  readonly backToSolo?: Effect.Effect<boolean, ProfileRefused>
  /** Held from the installation write through its live apply; the runtime passes the store-keyed lock. */
  readonly writeLock?: Semaphore.Semaphore
}

const sharePrefix = 'notreprofile1.'

/** How large one embedded snapshot may be, in JSON bytes: a pinned profile is settings, not a payload. */
const maxImportBytes = 256 * 1024

/** The fields a snapshot keeps from an export: the flattened envelope, and nothing that could compose further. */
const snapshotFields: ReadonlySet<string> = new Set(['format', 'version', 'name', 'description', 'config', 'accounts'])

/** A JSON object as a share string carries it, narrowed from the decoded JSON so its fields can be read. */
const isJsonObject = (value: Schema.Json): value is { readonly [key: string]: Schema.Json } =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const JsonRecord = Schema.Record(Schema.String, Schema.Json)
const BuiltinSettings = Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean), config: Schema.optionalKey(Schema.Json) }))
const toJson = (value: unknown) => Effect.orDie(Schema.decodeUnknownEffect(JsonRecord)(value))

const decodeProfile = Schema.decodeUnknownEffect(UserProfileFile)
const decodeOptions = { onExcessProperty: 'error', errors: 'all' } as const

const PackRows = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    plugins: Schema.Array(Schema.Struct({ id: Schema.String, config: Schema.optionalKey(Schema.Json) })),
  }),
)

/** What a diff reads of a resolved profile: its effective settings and its own document (theme, layout). */
interface DiffSide {
  readonly config: ProfileConfig
  readonly document: UserProfileFile
}

const emptyLayer = (location: string): FileLayer => ({ document: {}, location, active: true })

/** One reason a `notrecode.profile` may not be committed in a project, as `UserProfiles.sharedProblem` reports it. */
type SharedProblem = NonNullable<ReturnType<typeof UserProfiles.sharedProblem>>

/** What `profiles.import` says about a profile it may not store in the project, by the setting it names. */
const sharedRefusalMessage = (problem: SharedProblem) => {
  switch (problem.kind) {
    case 'accounts':
      // An embedded snapshot names the entry it inherits from (`imports.team/team-default.accounts`).
      return `a profile shared in the project cannot carry accounts${problem.path === 'accounts' ? '' : ` (${problem.path})`}`
    case 'secret':
      return `a profile shared in the project cannot carry a secret reference (${problem.path})`
    case 'model':
      return `a profile shared in the project cannot choose a model (${problem.path})`
    case 'machine-path':
      return `a profile shared in the project cannot name a machine path (${problem.path}: ${problem.value ?? ''})`
  }
}

const importInvalid = (message: string) =>
  new ConfigImportInvalid({
    message,
    hint: 'Pass the JSON `notre profiles export` printed (a notrecode.profile document), or its whole notreprofile1. share string.',
  })

/**
 * What `profiles.import` says next, for every kind: a committed profile holds settings only, and the home profile of the
 * same name lays a person's own accounts, secrets, models and paths over it.
 */
const sharedRefusalHint =
  'Import it into your home instead (--place home): a committed profile holds settings only, and a same-named home profile layers its accounts over it.'

/** `profiles.*` over the same store, registry and selection rules as `config.*` and the boot. */
export const makeProfileService = (options: ProfileServiceOptions) => {
  const store = options.store
  const registry = options.registry
  const writeLock = options.writeLock ?? Semaphore.makeUnsafe(1)
  const projectOf = (input: { readonly project?: string | null | undefined }) => (input.project === undefined ? options.project : input.project)
  /** The project whose profiles may be read: an untrusted project's `.notrecode/` never loads. */
  const loadedProject = (project: string | null) =>
    project === null ? Effect.succeed(null) : Effect.map(options.projectActive(project), active => (active ? project : null))

  const storeFailure = (error: { readonly _tag: string; readonly message: string; readonly hint: string }) =>
    new ConfigValueInvalid({ key: 'profile.default', message: error.message, hint: error.hint })

  const available = (project: string | null) => ConfigLayers.profileNames({ store, project })

  /**
   * One profile as boot reads it, through the same read the runtime uses. `candidate` answers for one place and name
   * instead of the store: a profile being previewed is resolved whole, with every parent it composes, before anything
   * is written.
   */
  const resolveNamed = (
    name: string,
    project: string | null,
    candidate?: { readonly where: 'home' | 'project'; readonly name: string; readonly document: UserProfileFile; readonly file: string },
  ) =>
    UserProfiles.resolve({
      name,
      selectedBy: 'invocation',
      read: (where, each) => {
        if (candidate !== undefined && candidate.where === where && candidate.name === each)
          return Effect.succeed(Option.some({ document: candidate.document, file: candidate.file }))
        return ConfigLayers.readProfile({ store, where, project, name: each }).pipe(Effect.mapError(storeFailure))
      },
      available: available(project).pipe(Effect.mapError(storeFailure)),
      distributionFile: distributionProfile.file,
    }).pipe(
      // A composition problem reaches this channel whole: the hint names the file to change and what to write, and the
      // family stays small, so `notre profiles show` never answers with a raw Schema message.
      Effect.catchTags({
        UserProfileProblem: problem =>
          Effect.flatMap(available(project), names =>
            Effect.fail(new ProfileUnknown({ name, available: names, message: problem.message, hint: problem.hint })),
          ),
        ProfileMissing: problem => Effect.fail(new ProfileUnknown({ name, available: [...problem.available], message: problem.message, hint: problem.hint })),
        ProfileCycle: problem =>
          Effect.fail(new ProfileUnknown({ name, available: [...problem.path].filter(each => each !== name), message: problem.message, hint: problem.hint })),
        ProfileOverlayIncomplete: problem => Effect.fail(new ProfileRefused({ name, message: problem.message, hint: problem.hint })),
        ProfileVersionUnsupported: problem => Effect.fail(new ConfigValueInvalid({ key: `profile.${name}`, message: problem.message, hint: problem.hint })),
      }),
    )

  /** A built-in's on/off switch is the plugin set, not a setting: its row says so. */
  const switchIds = new Set(registry.builtins.map(entry => `${entry.id}.enabled`))

  /**
   * Rows for everything `profile` changes against the defaults, or against `base`: its settings, its plugin switches,
   * its theme and its layout preset, each row naming its kind.
   */
  const diffRows = (mineProfile: DiffSide, baseProfile: DiffSide | null) =>
    Effect.gen(function* () {
      const profile = mineProfile.config
      const base = baseProfile?.config ?? null
      const layersOf = (config: ProfileConfig | null, name: string) =>
        Effect.gen(function* () {
          const profileLayer: ProfileLayer | null =
            config === null ? null : { document: yield* toJson(config), location: name, active: true, name, suggested: false }

          const layers: Layers = { installation: emptyLayer('defaults'), profile: profileLayer, project: null, thread: null, env: () => undefined }
          return layers
        })
      const mine = yield* layersOf(profile, 'profile')
      const theirs = yield* layersOf(base, 'base')

      const settings = registry.settings.flatMap((definition): ReadonlyArray<ProfileDiffRow> => {
        const own = resolveSetting(definition, mine)
        const other = resolveSetting(definition, theirs)
        if (own.source !== 'profile' && other.source !== 'profile') return []
        if (ConfigDocument.sameJson(own.value, other.value)) return []
        const kind = switchIds.has(definition.info.key) ? ('plugin' as const) : ('setting' as const)
        return [{ kind, key: own.key, plugin: own.plugin, value: own.value, default: own.default, base: other.value, baseSource: other.source }]
      })
      const named = (kind: 'theme' | 'layout', plugin: string): ReadonlyArray<ProfileDiffRow> => {
        const value = mineProfile.document[kind] ?? null
        const other = baseProfile?.document[kind] ?? null
        if (value === other) return []
        return [{ kind, key: kind, plugin, value, default: null, base: other, baseSource: other === null ? 'default' : 'profile' }]
      }
      const order = { plugin: 0, theme: 1, layout: 2, setting: 3 }
      return [...settings, ...named('theme', 'themes'), ...named('layout', 'docklayout')].sort((left, right) => order[left.kind] - order[right.kind])
    })

  const switches = (config: ProfileConfig) => {
    const entries = Object.entries(config.plugins?.builtin ?? {})
    return {
      enables: entries.filter(([, each]) => each.enabled === true).map(([id]) => id),
      disables: entries.filter(([, each]) => each.enabled === false).map(([id]) => id),
    }
  }

  const sourceOf = (resolved: ResolvedProfile): ProfileSource => (resolved.active.source === 'missing' ? 'builtin' : resolved.active.source)

  const active = (project: string | null) =>
    Effect.gen(function* () {
      const loaded = yield* loadedProject(project)
      const installation = Option.getOrElse(yield* store.read({ scope: 'installation' }), (): JsonObject => ({}))
      const projectDocument = loaded === null ? {} : Option.getOrElse(yield* store.read({ scope: 'project', project: loaded }), (): JsonObject => ({}))
      const read = yield* ConfigAccess.readProfileLayer({
        store,
        installation,
        project: loaded === null ? null : { path: loaded, document: projectDocument, active: true },
        requested: options.env('NOTRECODE_PROFILE'),
        safe: (options.env('NOTRECODE_SAFE') ?? '') !== '',
      })

      return { installation, active: read.resolved?.active ?? null }
    })

  const list = Effect.fn('profiles list')(function* (input: { readonly project?: string | null | undefined }) {
    const project = yield* loadedProject(projectOf(input))
    const current = yield* active(projectOf(input))
    const homeNames = new Set(yield* store.listProfiles({ project: null }))
    const names = yield* available(project)
    const rows = yield* Effect.forEach(names, name =>
      Effect.gen(function* () {
        const resolved = yield* Effect.option(resolveNamed(name, project))
        const projectCopy = project !== null && (yield* store.listProfiles({ project })).includes(name)
        if (Option.isNone(resolved)) {
          const broken: ProfileRow = {
            id: name,
            name,
            description: `cannot be read: \`notre profiles get ${name}\` shows why`,
            source: homeNames.has(name) ? 'home' : 'project',
            file: null,
            extends: null,
            composition: null,
            enables: [],
            disables: [],
            approvals: null,
            active: current.active?.name === name,
            shadowed: false,
          }
          return broken
        }
        const each = resolved.value
        const stacked = homeNames.has(name) && projectCopy
        const row: ProfileRow = {
          id: name,
          name,
          description: each.document.description ?? '',
          source: sourceOf(each),
          file: each.active.file,
          extends: each.document.extends ?? null,
          composition: UserProfiles.describeComposition(each.document),
          ...switches(each.config),
          approvals: each.config.approvals?.mode ?? null,
          active: current.active?.name === name,
          shadowed: false,
        }
        if (!stacked) return [row]
        // The home profile lays over the committed copy instead of hiding it: show the base row with its own settings.
        const base = Option.flatten(yield* ConfigLayers.readProfile({ store, where: 'project', project, name }).pipe(Effect.option))

        const baseDocument = Option.getOrUndefined(base)
        return [
          row,
          baseDocument === undefined
            ? { ...row, source: 'project' as const, file: store.location({ scope: 'profile', name, project }), active: false, shadowed: true }
            : {
                id: name,
                name,
                description: baseDocument.document.description ?? '',
                source: 'project' as const,
                file: baseDocument.file,
                extends: baseDocument.document.extends ?? null,
                composition: UserProfiles.describeComposition(baseDocument.document),
                ...switches(baseDocument.document.config ?? {}),
                approvals: baseDocument.document.config?.approvals?.mode ?? null,
                // The home copy is the one in effect; this is the base it layers over, not a second choice of the same name.
                active: false,
                shadowed: true,
              },
        ]
      }),
    )

    const chosenForProject = projectOf(input) === null ? undefined : ConfigDocument.getAt(current.installation, ['profile', 'projects', projectOf(input) ?? ''])
    const result: ProfileList = {
      active: current.active,
      // The bottom of the stack, and not a choice: the default profile the build ships, under the installation, every
      // profile and the project.
      base: {
        name: distributionProfile.document.name,
        file: distributionProfile.file,
        description: distributionProfile.document.description ?? '',
      },
      chosen: ConfigDocument.getAt(current.installation, ['profile', 'default']) !== undefined || chosenForProject !== undefined,
      profiles: rows.flat(),
    }
    return result
  })

  const get = Effect.fn('profiles get')(function* (input: { readonly name: string; readonly project?: string | null | undefined }) {
    const project = yield* loadedProject(projectOf(input))
    const resolved = yield* resolveNamed(input.name, project)
    const detail: ProfileDetail = {
      name: input.name,
      source: sourceOf(resolved),
      file: resolved.active.file,
      layers: resolved.layers,
      chain: resolved.active.chain,
      contributions: resolved.contributions.map(each => ({
        profile: each.profile,
        source: each.source,
        file: each.file,
        parts: [...each.parts],
        via: each.via,
        order: each.order,
      })),
      document: resolved.document,
      effective: resolved.config,
      diff: yield* diffRows(resolved, null),
    }

    return detail
  })

  const diff = Effect.fn('profiles diff')(function* (input: {
    readonly name: string
    readonly against?: string | undefined
    readonly project?: string | null | undefined
  }) {
    const project = yield* loadedProject(projectOf(input))
    const resolved = yield* resolveNamed(input.name, project)
    const base = input.against === undefined ? null : yield* resolveNamed(input.against, project)
    const rows = yield* diffRows(resolved, base)

    return { name: input.name, against: input.against ?? null, rows, count: rows.length }
  })

  const placeOf = (place: ProfilePlace | undefined, project: string | null) =>
    Effect.gen(function* () {
      const chosen = place ?? (project === null ? 'home' : 'project')
      if (chosen === 'project' && project === null)
        return yield* new ProfileRefused({
          name: '',
          message: 'storing a profile in the project needs a trusted project',
          hint: 'Run it inside the project after `notre trust`, or pass --place home to keep it in your home.',
        })

      return chosen
    })

  const targetOf = (name: string, place: ProfilePlace, project: string | null): ConfigTarget => ({
    scope: 'profile',
    name,
    project: place === 'project' ? project : null,
  })

  const refuseReserved = (name: string) =>
    UserProfiles.reserved.includes(name)
      ? Effect.fail(
          new ProfileRefused({
            name,
            message: `${name} is a built-in profile`,
            hint: `Pick another name; \`--extends ${name}\` starts from it.`,
          }),
        )
      : Effect.void

  /** Validates a profile's settings as boot will: the profile Schema, known built-in ids, each built-in's own config Schema. */
  const validateConfig = (config: ProfileConfig) => Effect.flatMap(toJson(config), document => validateDocument({ registry, scope: 'profile', document }))

  const packPlugins = (names: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (names.length === 0) return { builtin: {}, outside: [] }
      const listed = Option.getOrElse(Schema.decodeUnknownOption(PackRows)(yield* options.packs), () => [])
      const builtin: { [id: string]: { enabled: true; config?: Schema.Json } } = {}
      const outside: Array<string> = []
      for (const name of names) {
        const pack = listed.find(each => each.name === name)
        if (pack === undefined)
          return yield* new ProfileUnknown({
            name,
            available: listed.map(each => each.name),
            message: `no pack is named ${name}`,
            hint:
              listed.length === 0
                ? 'The plugin manager is not loaded here; enable it, or list plugins with --enable instead.'
                : `Use one of ${listed.map(each => each.name).join(', ')}.`,
          })
        for (const plugin of pack.plugins) {
          if (registry.builtins.some(entry => entry.id === plugin.id))
            builtin[plugin.id] = plugin.config === undefined ? { enabled: true } : { enabled: true, config: plugin.config }
          else outside.push(plugin.id)
        }
      }

      return { builtin, outside }
    })

  const knownIds = (ids: ReadonlyArray<string>) =>
    Effect.forEach(ids, id =>
      registry.builtins.some(entry => entry.id === id)
        ? Effect.succeed(id)
        : Effect.fail(
            new ConfigValueInvalid({
              key: `${id}.enabled`,
              message: `no built-in plugin is named ${id}`,
              hint: `Use one of ${registry.builtins.map(entry => entry.id).join(', ')}.`,
            }),
          ),
    )

  /**
   * One `--imports <origin>=<share>` entry: a resolved export of another installation's profile, unpacked and reduced
   * to the snapshot envelope — its settings, its account references, nothing that could compose further. The origin is a
   * local alias this installation chooses; it is never an identity, a path or a URL.
   */
  const importSnapshot = (input: { readonly name: string; readonly entry: string }) =>
    Effect.gen(function* () {
      const separator = input.entry.indexOf('=')
      const origin = separator < 0 ? '' : input.entry.slice(0, separator).trim()
      const share = separator < 0 ? '' : input.entry.slice(separator + 1).trim()
      if (origin === '' || share === '')
        return yield* new ProfileRefused({
          name: input.name,
          message: `${input.entry} is not <origin>=<share>`,
          hint: `Pass --imports team=<the share string \`notre profiles export --resolved <name>\` printed there>, once per installation.`,
        })
      if (!Schema.is(ProfileName)(origin))
        return yield* new ProfileRefused({
          name: input.name,
          message: `${JSON.stringify(origin)} is not an origin name`,
          hint: 'An origin is a local alias for where the snapshot came from: lower-case letters, digits and dashes, such as `team`.',
        })
      const raw = yield* ConfigShare.unpack(sharePrefix, share).pipe(Effect.mapError(error => importInvalid(error.message)))
      const decoded = yield* decodeProfile(raw, decodeOptions).pipe(
        Effect.mapError(error => importInvalid(`not a notrecode.profile document: ${error.message}`)),
      )
      // A snapshot is flattened data: a share that still composes has parents this installation cannot look up.
      if (decoded.extends !== undefined || decoded.use !== undefined || decoded.imports !== undefined)
        return yield* new ProfileRefused({
          name: input.name,
          message: `${decoded.name} is not a resolved export: it still composes ${decoded.extends ?? decoded.use?.join(', ') ?? 'other snapshots'}`,
          hint: `Export it resolved there (\`notre profiles export --resolved ${decoded.name}\`), and pass that share.`,
        })
      // Only what a snapshot is made of travels: no parents, no imports, no appearance — pinned settings and references.
      if (!isJsonObject(raw)) return yield* importInvalid('a share string holds a JSON object and this one does not')
      const snapshot = Record.filter(raw, (_, key) => snapshotFields.has(key))
      const bytes = JSON.stringify(snapshot).length
      if (bytes > maxImportBytes)
        return yield* new ProfileRefused({
          name: input.name,
          message: `the snapshot of ${decoded.name} is ${bytes} bytes, over the ${maxImportBytes} a profile embeds`,
          hint: 'Embed the settings a profile needs, not everything an installation has: export a smaller profile, or keep this one on its own installation.',
        })
      // Its settings are checked exactly as the document's own are: they apply through the same registry.
      yield* validateConfig(decoded.config ?? {})

      return { key: `${origin}/${decoded.name}`, snapshot }
    })

  const create = Effect.fn('profiles create')(function* (input: {
    readonly name: string
    readonly description?: string | undefined
    readonly place?: ProfilePlace | undefined
    readonly extends?: string | undefined
    readonly use?: ReadonlyArray<string> | undefined
    /** `<origin>=<share>`: a resolved export of another installation's profile, embedded under a local alias. */
    readonly imports?: ReadonlyArray<string> | undefined
    readonly fromCurrent?: boolean | undefined
    readonly enable?: ReadonlyArray<string> | undefined
    readonly disable?: ReadonlyArray<string> | undefined
    readonly packs?: ReadonlyArray<string> | undefined
    readonly approvals?: 'ask' | 'auto-edit' | 'auto-review' | 'full-access' | undefined
    readonly layout?: string | undefined
    readonly theme?: string | undefined
    readonly overwrite?: boolean | undefined
    readonly project?: string | null | undefined
  }) {
    yield* refuseReserved(input.name)
    if (input.extends !== undefined && input.use !== undefined)
      return yield* new ProfileRefused({
        name: input.name,
        message: 'pass --extends for one parent, or --use for a composition, not both',
        hint: `Use \`--use ${input.extends}\` for the same result: --extends is the one-profile spelling of --use.`,
      })
    const project = yield* loadedProject(projectOf(input))
    const place = yield* placeOf(input.place, project)
    const target = targetOf(input.name, place, project)
    const existing = yield* store.read(target)
    if (Option.isSome(existing) && input.overwrite !== true)
      return yield* new ProfileRefused({
        name: input.name,
        message: `a profile named ${input.name} already exists at ${store.location(target)}`,
        hint: 'Pass --overwrite to replace it, or pick another name.',
      })
    if (input.extends !== undefined && !input.extends.includes('/')) yield* resolveNamed(input.extends, project)
    // Every snapshot arrives before an entry is checked, since a qualified entry resolves against this document's own
    // map: the pinned data is unpacked, flattened and validated first, and an unusable one writes nothing.
    const pinned = yield* Effect.forEach(input.imports ?? [], entry => importSnapshot({ name: input.name, entry }))
    let embedded: JsonObject = {}
    for (const each of pinned) {
      if (each.key in embedded)
        return yield* new ProfileRefused({
          name: input.name,
          message: `two imports pin ${each.key}`,
          hint: 'Name each installation once: `--imports team=… --imports other=…`.',
        })
      embedded = ConfigDocument.setAt(embedded, [each.key], each.snapshot)
    }
    const entries = [...(input.extends === undefined ? [] : [input.extends]), ...(input.use ?? [])]
    for (const entry of entries) {
      const parsed = UserProfiles.parseExtendsEntry(entry)
      if (!parsed.name.includes('/')) continue
      if (embedded[parsed.name] !== undefined) continue
      const origin = parsed.name.slice(0, parsed.name.indexOf('/'))
      return yield* new ProfileRefused({
        name: input.name,
        message: `${entry} names a snapshot this profile does not embed`,
        hint: `Pass --imports ${origin}=<the share \`notre profiles export --resolved ${parsed.name.slice(parsed.name.indexOf('/') + 1)}\` printed there>, and re-run.`,
      })
    }
    const unused = Object.keys(embedded).filter(key => !entries.some(entry => UserProfiles.parseExtendsEntry(entry).name === key))
    if (unused.length > 0)
      return yield* new ProfileRefused({
        name: input.name,
        message: `${unused.join(', ')} is embedded but no entry composes it`,
        hint: `Add \`${unused[0] ?? ''}\` to --use, or drop its --imports entry: a pinned snapshot nothing composes is dead weight in the file.`,
      })
    // Every entry, and every part it names, is checked before the document is written: a typo, a loop or a part the
    // parent never sets fails here, so a refused `create` leaves no half-made profile behind.
    for (const entry of input.use ?? []) {
      // A qualified entry resolves against the snapshot map, which cannot be missing: it was checked just above.
      if (UserProfiles.parseExtendsEntry(entry).name.includes('/')) continue
      const parent = yield* resolveNamed(UserProfiles.parseExtendsEntry(entry).name, project)
      yield* UserProfiles.partsFor({ profile: input.name, entry, document: parent.document })
    }
    if (input.approvals !== undefined) yield* ConfigAccess.ensurePerson('approvals.mode', 'profile')
    const builtin: { [id: string]: { enabled?: boolean; config?: Schema.Json } } = {}
    let mode = input.approvals
    if (input.fromCurrent === true) {
      const layers = yield* options.config.readLayers({ project })
      for (const document of [layers.installation.document, layers.project?.active === true ? layers.project.document : {}]) {
        const entries = ConfigDocument.getAt(document, ['plugins', 'builtin'])
        const decoded = Option.getOrElse(Schema.decodeUnknownOption(BuiltinSettings)(entries ?? {}), () => ({}))
        for (const [id, settings] of Object.entries(decoded)) builtin[id] = { ...builtin[id], ...settings }
      }
      const current = registry.find('approvals.mode')
      const currentMode = current === undefined ? undefined : resolveSetting(current, { ...layers, profile: null, thread: null }).value
      if (mode === undefined && (currentMode === 'auto-edit' || currentMode === 'full-access')) mode = currentMode
    }
    const packed = yield* packPlugins(input.packs ?? [])
    Object.assign(builtin, packed.builtin)
    for (const id of yield* knownIds(input.enable ?? [])) builtin[id] = { ...builtin[id], enabled: true }
    for (const id of yield* knownIds(input.disable ?? [])) builtin[id] = { ...builtin[id], enabled: false }
    const config: ProfileConfig = {
      ...(Object.keys(builtin).length === 0 ? {} : { plugins: { builtin } }),
      ...(mode === undefined ? {} : { approvals: { mode } }),
    }
    yield* validateConfig(config)
    // The composition is a field like any other: added only when one was asked for, since `use: []` would read as a
    // composition of nothing at all.
    const use = input.use === undefined || input.use.length === 0 ? undefined : [...input.use]
    const withoutUse: UserProfileFile = {
      format: 'notrecode.profile',
      version: 1,
      name: input.name,
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.extends === undefined ? {} : { extends: input.extends }),
      ...(Object.keys(config).length === 0 ? {} : { config }),
      ...(input.packs === undefined || input.packs.length === 0 ? {} : { packs: input.packs }),
      ...(input.layout === undefined ? {} : { layout: input.layout }),
      ...(input.theme === undefined ? {} : { theme: input.theme }),
      ...(packed.outside.length === 0 ? {} : { notes: [`Not built in, install with \`notre packs install\`: ${packed.outside.join(', ')}`] }),
    }
    const composed = (document: JsonObject) => {
      const withUse = use === undefined ? document : ConfigDocument.setAt(document, ['use'], [...use])
      return Object.keys(embedded).length === 0 ? withUse : ConfigDocument.setAt(withUse, ['imports'], embedded)
    }
    const document = yield* Schema.decodeUnknownEffect(UserProfileFile)(yield* toJson(composed(yield* toJson(withoutUse))), decodeOptions).pipe(
      Effect.mapError(error => importInvalid(`not a notrecode.profile document: ${error.message}`)),
    )
    // The whole candidate is resolved before the file exists: its entries, the parts they narrow to and the snapshots
    // they pin all apply here, so a refused `create` writes nothing.
    const candidate = { where: place, name: input.name, document, file: store.location(target) }
    const resolved = yield* resolveNamed(input.name, project, candidate)
    // Saving an approval mode a snapshot carries changes what agents may do: a person decides, like any other write of it.
    if (resolved.contributions.some(each => each.profile.includes('/') && each.parts.includes('approvals')))
      yield* ConfigAccess.ensurePerson('approvals.mode', 'profile')
    // A committed profile is shared with every collaborator, snapshots included: one person's accounts and secrets stay home.
    const shared = place === 'project' ? UserProfiles.sharedProblem({ document, project }) : undefined
    if (shared !== undefined) return yield* new ProfileRefused({ name: input.name, message: sharedRefusalMessage(shared), hint: sharedRefusalHint })
    yield* store.write(target, yield* toJson(document))
    const result: ProfileWritten = {
      name: input.name,
      place,
      file: store.location(target),
      document,
      replaced: Option.isSome(existing),
      diff: yield* diffRows(resolved, null),
      hint: `Try it once with \`notre --profile ${input.name} …\`; make it your default with \`notre profiles use ${input.name}\`.${place === 'project' ? ' Commit the file so collaborators see it.' : ''}`,
    }

    return result
  })

  /** The installation document with `profile.default` (or this project's entry) set to `name`, or removed. */
  const choose = (installation: JsonObject, path: ReadonlyArray<string>, name: string | null) =>
    name === null ? ConfigDocument.unsetAt(installation, path) : ConfigDocument.setAt(installation, path, name)

  /** Edits the installation document as it is now, then applies it; `live` is `null` when the edit changed nothing. */
  const editInstallation = (
    edit: (installation: JsonObject) => JsonObject,
    /** What applies the edit; `use` puts the choice back when the plugins it turns on are refused. */
    apply: (before: JsonObject, after: JsonObject) => typeof options.config.applyLive | ReturnType<typeof options.config.applyOrPutBack> = () =>
      options.config.applyLive,
  ) =>
    Semaphore.withPermit(writeLock)(
      Effect.gen(function* () {
        const { before, after } = yield* store.exclusive(
          Effect.gen(function* () {
            const before = Option.getOrElse(yield* store.read({ scope: 'installation' }), (): JsonObject => ({}))
            const after = edit(before)
            if (ConfigDocument.sameJson(before, after)) return { before, after: before }
            yield* validateDocument({ registry, scope: 'installation', document: after })
            yield* store.write({ scope: 'installation' }, after)

            return { before, after }
          }),
        )

        return { before, live: before === after ? null : yield* apply(before, after) }
      }),
    )

  /** Where the installation chooses the profile `name`: its default, and each project's entry. */
  const choicesOf = (installation: JsonObject, name: string): ReadonlyArray<ReadonlyArray<string>> => {
    const projects = ConfigDocument.getAt(installation, ['profile', 'projects'])
    return [
      ...(ConfigDocument.getAt(installation, ['profile', 'default']) === name ? [['profile', 'default']] : []),
      ...(typeof projects === 'object' && projects !== null && !Array.isArray(projects)
        ? Object.entries(projects)
            .filter(([, value]) => value === name)
            .map(([path]) => ['profile', 'projects', path])
        : []),
    ]
  }

  const use = Effect.fn('profiles use')(function* (input: {
    readonly name?: string | undefined
    readonly thisProject?: boolean | undefined
    readonly clear?: boolean | undefined
    readonly project?: string | null | undefined
  }) {
    const projectPath = projectOf(input)
    const project = yield* loadedProject(projectPath)
    if (input.clear !== true && input.name === undefined)
      return yield* new ProfileRefused({ name: '', message: 'name a profile, or pass --clear', hint: '`notre profiles list` shows them.' })
    if (input.thisProject === true && projectPath === null)
      return yield* new ProfileRefused({
        name: input.name ?? '',
        message: '--this-project needs a project',
        hint: 'Run it inside the project, or pass --project <dir>.',
      })
    const name = input.clear === true ? null : (input.name ?? null)
    if (name !== null) yield* resolveNamed(name, project)
    // `minimal` is the solo set's name (M61, D148): choosing it as the default is the way back to solo by name, so the
    // switches sharing turned on go first, through the same `sharing.stop` as Switch back to solo (M64, D155). One project's
    // choice does not decide whether the installation shares.
    const solo = name === 'minimal' && input.thisProject !== true && options.backToSolo !== undefined
    const stopped = solo ? yield* options.backToSolo : false
    const path = input.thisProject === true ? ['profile', 'projects', projectPath ?? ''] : ['profile', 'default']
    const { before, live } = yield* editInstallation(
      installation => choose(installation, path, name),
      (before, after) =>
        options.config.applyOrPutBack([
          {
            key: input.thisProject === true ? 'profile.projects' : 'profile.default',
            target: { scope: 'installation' },
            path,
            before: ConfigDocument.getAt(before, path),
            after: ConfigDocument.getAt(after, path),
          },
        ]),
    ).pipe(
      Effect.catchTag('ConfigValueInvalid', error =>
        stopped
          ? Effect.fail(
              new ConfigValueInvalid({
                key: error.key,
                message: error.message,
                hint: `${error.hint} Sharing was stopped before this choice; run \`notre sharing start\` to share again.`,
              }),
            )
          : Effect.fail(error),
      ),
    )
    const previous = ConfigDocument.getAt(before, path)
    yield* options.config.publish({ key: input.thisProject === true ? 'profile.projects' : 'profile.default', scope: 'installation', value: name })
    const after = yield* active(projectPath)

    const overridden = options.env('NOTRECODE_PROFILE')
    const hint = (() => {
      if (overridden !== undefined && overridden !== '')
        return `NOTRECODE_PROFILE=${overridden} still wins in this process; unset it to use ${name ?? 'the defaults'}.`
      if (name === null) return 'Reset to default (minimal).'
      if (solo) return 'minimal is the solo set: sharing is off and minimal applies from now on; the next Share turns the people plugins back on.'
      return `${name} applies from now on${input.thisProject === true ? ' in this project' : ''}; \`notre profiles use --clear\` returns to the defaults.`
    })()
    return {
      name,
      previous: typeof previous === 'string' ? previous : null,
      key: input.thisProject === true ? 'profile.projects' : 'profile.default',
      active: after.active,
      live,
      hint,
    }
  })

  const references = (document: UserProfileFile) => [
    ...(document.accounts ?? []).map(account => `${account.provider}:${account.name}`),
    ...SecretReferences.aliases([JSON.stringify(document)]).map(alias => `secret:${alias}`),
  ]

  /**
   * `narrow` is what this caller may read of a document before it is scrubbed and packed: a member's export leaves out
   * other people's rows of a per-person setting, the share string included (M56). Identity for the owner.
   */
  const exportProfile = Effect.fn('profiles export')(function* (
    input: {
      readonly name: string
      readonly resolved?: boolean | undefined
      readonly project?: string | null | undefined
    },
    narrow: (document: UserProfileFile) => UserProfileFile = document => document,
  ) {
    const project = yield* loadedProject(projectOf(input))
    const resolved = yield* resolveNamed(input.name, project)
    const own = resolved.document
    // A resolved export carries what the composition declares, not just the leaf's own: the accounts a snapshot inherits
    // are references too, and they are what a resolved share is for.
    const accounts = input.resolved === true ? resolved.accounts : (own.accounts ?? [])
    const flattened: UserProfileFile = {
      format: own.format,
      version: own.version,
      name: own.name,
      ...(own.description === undefined ? {} : { description: own.description }),
      ...(Object.keys(resolved.config).length === 0 ? {} : { config: resolved.config }),
      ...(own.packs === undefined ? {} : { packs: own.packs }),
      ...(own.layout === undefined ? {} : { layout: own.layout }),
      ...(own.theme === undefined ? {} : { theme: own.theme }),
      ...(accounts.length === 0 ? {} : { accounts: [...accounts] }),
      ...(own.notes === undefined ? {} : { notes: own.notes }),
    }
    // The same scrub as `config.export`: a profile holds references by Schema, and this is the backstop for a value that
    // slipped through (an installed plugin's untyped config).
    const redacted: Array<string> = []
    const scrubbed = SecretReferences.redact(yield* toJson(narrow(input.resolved === true ? flattened : own)), `profile:${own.name}`, redacted)
    const document = yield* decodeProfile(scrubbed).pipe(Effect.orDie)
    const result: ProfileExport = { document, share: yield* ConfigShare.pack(sharePrefix, document), references: references(document), redacted }

    return result
  })

  const importProfile = Effect.fn('profiles import')(function* (input: {
    readonly document?: Schema.Json | undefined
    readonly share?: string | undefined
    readonly name?: string | undefined
    readonly place?: ProfilePlace | undefined
    readonly apply?: boolean | undefined
    readonly confirm?: boolean | undefined
    readonly project?: string | null | undefined
  }) {
    if ((input.document === undefined) === (input.share === undefined)) return yield* importInvalid('profiles.import takes exactly one of document or share')
    const raw =
      input.share !== undefined
        ? yield* ConfigShare.unpack(sharePrefix, input.share).pipe(Effect.mapError(error => importInvalid(error.message)))
        : input.document
    const decoded = yield* decodeProfile(raw, decodeOptions).pipe(Effect.mapError(error => importInvalid(`not a notrecode.profile document: ${error.message}`)))
    if (input.apply === true && input.confirm !== true)
      return yield* new ConfigConfirmationRequired({
        message: 'saving an imported profile writes a file and needs confirm: true',
        hint: 'Preview it first without apply, then re-run with apply: true and confirm: true (`notre profiles import <share> --apply --confirm`).',
      })
    const name = input.name ?? decoded.name
    yield* refuseReserved(name)
    const known = new Set(registry.builtins.map(entry => entry.id))
    const builtin = decoded.config?.plugins?.builtin ?? {}
    const unknownBuiltins = Object.keys(builtin).filter(id => !known.has(id))
    // Ids this installation does not ship are skipped at boot; validate the rest as boot would.
    const checked: ProfileConfig = {
      ...decoded.config,
      ...(decoded.config?.plugins === undefined ? {} : { plugins: { ...decoded.config.plugins, builtin: Record.filter(builtin, (_, id) => known.has(id)) } }),
    }
    yield* validateConfig(checked)
    // A snapshot's settings apply through the same registry as the leaf's: validate them like the leaf's own.
    for (const snapshot of Object.values(decoded.imports ?? {})) yield* validateConfig(snapshot.config ?? {})
    const project = yield* loadedProject(projectOf(input))
    const place = yield* placeOf(input.place, project)
    // A committed profile is shared: it never carries one person's accounts, secrets, models or machine paths.
    const shared = place === 'project' ? UserProfiles.sharedProblem({ document: decoded, project }) : undefined
    if (shared !== undefined) return yield* new ProfileRefused({ name, message: sharedRefusalMessage(shared), hint: sharedRefusalHint })
    const target = targetOf(name, place, project)
    const replaces = Option.isSome(yield* store.read(target))
    const document: UserProfileFile = { ...decoded, name }
    if (document.extends !== undefined && document.use !== undefined)
      return yield* new ProfileRefused({
        name,
        message: `${name} sets both extends and use`,
        hint: `Keep \`extends\` for one parent, or \`use\` for several: \`"use": ["${document.extends}"]\` reads the same.`,
      })
    // The preview resolves the document as boot will, with the parents it composes in turn: a document that is not on
    // disk yet answers for itself, so a composed profile previews its real effect and a loop is named as one.
    const resolved = yield* resolveNamed(name, project, { where: place, name, document: { ...document, config: checked }, file: store.location(target) })
    const rows = yield* diffRows(resolved, null)
    if (input.apply === true) {
      if (decoded.config?.approvals?.mode !== undefined) yield* ConfigAccess.ensurePerson('approvals.mode', 'profile')
      // An approval mode an embedded snapshot carries is the same decision, and only a person makes it.
      if (Object.values(decoded.imports ?? {}).some(snapshot => snapshot.config?.approvals?.mode !== undefined))
        yield* ConfigAccess.ensurePerson('approvals.mode', 'profile')
      yield* store.write(target, yield* toJson(document))
    }

    return {
      applied: input.apply === true,
      name,
      place,
      file: store.location(target),
      replaces,
      diff: rows,
      unknownBuiltins,
      hint:
        input.apply === true
          ? `Saved. Try it with \`notre --profile ${name} …\`, or \`notre profiles use ${name}\`.`
          : `Nothing was written. ${replaces ? `It replaces the ${name} profile at ${store.location(target)}. ` : ''}Re-run with apply and confirm (\`notre profiles import <share> --apply --confirm\`).`,
    }
  })

  const remove = Effect.fn('profiles remove')(function* (input: {
    readonly name: string
    readonly place?: ProfilePlace | undefined
    readonly project?: string | null | undefined
  }) {
    yield* refuseReserved(input.name)
    const projectPath = projectOf(input)
    const project = yield* loadedProject(projectPath)
    const inHome = (yield* store.listProfiles({ project: null })).includes(input.name)
    const inProject = project !== null && (yield* store.listProfiles({ project })).includes(input.name)
    const place = input.place ?? (inHome ? 'home' : inProject ? 'project' : undefined)
    if (place === undefined || (place === 'home' && !inHome) || (place === 'project' && !inProject))
      return yield* new ProfileUnknown({
        name: input.name,
        available: yield* available(project),
        message: `no stored profile is named ${input.name}${input.place === undefined ? '' : ` in the ${input.place}`}`,
        hint: '`notre profiles list` shows where each one lives.',
      })
    const target = targetOf(input.name, place, project)
    yield* store.remove(target)
    // A same-named copy elsewhere still answers the choice: keep it then.
    const stillThere = Option.isSome(yield* Effect.option(resolveNamed(input.name, project)))
    const edited = stillThere ? null : yield* editInstallation(installation => choicesOf(installation, input.name).reduce(ConfigDocument.unsetAt, installation))
    const cleared = edited === null ? [] : choicesOf(edited.before, input.name)

    return {
      name: input.name,
      file: store.location(target),
      cleared: cleared.map(path => path.join('.')),
      hint: stillThere
        ? `Another ${input.name} profile still exists; \`notre profiles list\` shows it.`
        : cleared.length > 0
          ? 'Your default was this profile: reset to default (minimal).'
          : 'Removed.',
    }
  })

  /**
   * Edits a stored profile where it lives: only the fields given change. `use: []` drops the composition, `inherit` takes
   * a plugin's switch back out (the composition or the installation decides again), `approvals: null` drops the mode. A
   * `rename` moves the document and every installation choice that named it, so the active profile stays active.
   */
  const update = Effect.fn('profiles update')(function* (input: {
    readonly name: string
    readonly rename?: string | undefined
    readonly description?: string | undefined
    readonly use?: ReadonlyArray<string> | undefined
    readonly enable?: ReadonlyArray<string> | undefined
    readonly disable?: ReadonlyArray<string> | undefined
    readonly inherit?: ReadonlyArray<string> | undefined
    readonly approvals?: 'ask' | 'auto-edit' | 'auto-review' | 'full-access' | null | undefined
    readonly place?: ProfilePlace | undefined
    readonly project?: string | null | undefined
  }) {
    yield* refuseReserved(input.name)
    const name = input.rename ?? input.name
    if (input.rename !== undefined) yield* refuseReserved(input.rename)
    // A rename writes the new file, removes the old one and moves every choice: refused before the first of the three.
    if (name !== input.name) yield* ConfigAccess.ensurePerson('profile.default', 'profile')
    const project = yield* loadedProject(projectOf(input))
    const inHome = (yield* store.listProfiles({ project: null })).includes(input.name)
    const inProject = project !== null && (yield* store.listProfiles({ project })).includes(input.name)
    const place = input.place ?? (inHome ? 'home' : inProject ? 'project' : undefined)
    if (place === undefined || (place === 'home' && !inHome) || (place === 'project' && !inProject))
      return yield* new ProfileUnknown({
        name: input.name,
        available: yield* available(project),
        message: `no stored profile is named ${input.name}${input.place === undefined ? '' : ` in the ${input.place}`}`,
        hint: '`notre profiles list` shows where each one lives; `notre profiles create` writes a new one.',
      })
    const from = targetOf(input.name, place, project)
    const to = targetOf(name, place, project)
    if (input.rename !== undefined && input.rename !== input.name && Option.isSome(yield* store.read(to)))
      return yield* new ProfileRefused({
        name: input.rename,
        message: `a profile named ${input.rename} already exists at ${store.location(to)}`,
        hint: 'Pick another name, or remove that profile first.',
      })
    const { document, resolved } = yield* store.exclusive(
      Effect.gen(function* () {
        const stored = Option.getOrElse(yield* store.read(from), (): JsonObject => ({}))
        // The stored file decodes first: an edit never builds on a document this build cannot read.
        yield* decodeProfile(stored, decodeOptions).pipe(Effect.mapError(error => importInvalid(`not a notrecode.profile document: ${error.message}`)))
        if (input.approvals !== undefined) yield* ConfigAccess.ensurePerson('approvals.mode', 'profile')
        const switchAt = (id: string) => ['config', 'plugins', 'builtin', id, 'enabled']
        // Each asked-for change is one write into the stored document; an unset drops the parents it leaves empty.
        let edited = ConfigDocument.setAt(stored, ['name'], name)
        if (input.description !== undefined)
          edited = input.description === '' ? ConfigDocument.unsetAt(edited, ['description']) : ConfigDocument.setAt(edited, ['description'], input.description)
        if (input.use !== undefined) {
          edited = ConfigDocument.unsetAt(ConfigDocument.unsetAt(edited, ['extends']), ['use'])
          if (input.use.length > 0) edited = ConfigDocument.setAt(edited, ['use'], [...input.use])
        }
        for (const id of yield* knownIds(input.enable ?? [])) edited = ConfigDocument.setAt(edited, switchAt(id), true)
        for (const id of yield* knownIds(input.disable ?? [])) edited = ConfigDocument.setAt(edited, switchAt(id), false)
        for (const id of input.inherit ?? []) edited = ConfigDocument.unsetAt(edited, switchAt(id))
        if (input.approvals === null) edited = ConfigDocument.unsetAt(edited, ['config', 'approvals'])
        if (input.approvals !== undefined && input.approvals !== null) edited = ConfigDocument.setAt(edited, ['config', 'approvals', 'mode'], input.approvals)
        const document = yield* decodeProfile(edited, decodeOptions).pipe(
          Effect.mapError(error => importInvalid(`not a notrecode.profile document: ${error.message}`)),
        )
        yield* validateConfig(document.config ?? {})
        // The edited document resolves before anything is written: a typo in the composition writes nothing.
        const resolved = yield* resolveNamed(name, project, { where: place, name, document, file: store.location(to) })
        const shared = place === 'project' ? UserProfiles.sharedProblem({ document, project }) : undefined
        if (shared !== undefined) return yield* new ProfileRefused({ name, message: sharedRefusalMessage(shared), hint: sharedRefusalHint })
        yield* store.write(to, yield* toJson(document))

        return { document, resolved }
      }),
    )
    if (name !== input.name) {
      yield* store.remove(from)
      yield* editInstallation(installation => choicesOf(installation, input.name).reduce((document, path) => choose(document, path, name), installation))
    }
    const result: ProfileWritten = {
      name,
      place,
      file: store.location(to),
      document,
      replaced: true,
      diff: yield* diffRows(resolved, null),
      hint: name === input.name ? 'Saved; a running notrecode applies it on its next read.' : `Renamed ${input.name} to ${name}; every choice of it follows.`,
    }

    return result
  })

  return { list, get, diff, create, use, update, export: exportProfile, import: importProfile, remove }
}
