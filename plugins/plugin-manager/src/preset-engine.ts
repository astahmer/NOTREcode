import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import {
  type AnyPack,
  type ConfigScope,
  type FileChange,
  type GenerationChange,
  type LockEntry,
  type PackApplyResult,
  type PackPlan,
  type PackPlugin,
  type PlanItem,
  type PresetChoice,
  type PresetInstall,
  type PresetLeaveResult,
  type PresetPlan,
  type PresetSource,
  type PresetSummary,
  type RevertedItem,
  packFormat,
  packSchema,
} from './contracts.ts'
import { PresetDocument, Presets, presetOfUser, type Preset } from './preset-document.ts'
import { Store } from './store.ts'

const failed = Store.failed

/** What the preset engine needs from the pack engine: the same pack, applied, undone, previewed and listed. */
export interface PresetDeps<E, R> {
  readonly preview: (input: { readonly name: string; readonly scope?: ConfigScope | undefined }) => Effect.Effect<PackPlan, E, R>
  /**
   * The pack a preset's document is: `packs.preview` resolves a preset by its name without one. `merge` sets the preset's
   * config keys over what each plugin has, so applying one never drops an account, a secret name or a theme.
   */
  readonly previewDocument: (input: { readonly pack: AnyPack; readonly merge: true; readonly scope?: ConfigScope | undefined }) => Effect.Effect<PackPlan, E, R>
  /** `keepEdited`: a newer version over its own installation keeps a key or switch the person changed since. */
  readonly install: (input: {
    readonly pack: AnyPack
    readonly merge: true
    readonly scope?: ConfigScope | undefined
    readonly keepEdited?: true | undefined
  }) => Effect.Effect<PackApplyResult, E, R>
  readonly remove: (input: {
    readonly name: string
    readonly restore: 'patched' | 'restored' | 'unedited'
    readonly choices?: ReadonlyArray<PresetChoice> | undefined
  }) => Effect.Effect<
    {
      readonly pack: string
      readonly items: ReadonlyArray<RevertedItem>
      readonly files: ReadonlyArray<FileChange>
      readonly generation: GenerationChange | null
    },
    E,
    R
  >
  /** What leaving would do, read without writing a file or a record. */
  readonly previewRemove: (input: {
    readonly name: string
    readonly restore: 'patched' | 'restored' | 'unedited'
    readonly choices?: ReadonlyArray<PresetChoice> | undefined
  }) => Effect.Effect<{ readonly pack: string; readonly items: ReadonlyArray<RevertedItem> }, E, R>
  /** The plugins this installation has, with the lock entry a restart reinstalls (a built-in has none). */
  readonly installed: () => Effect.Effect<ReadonlyArray<{ readonly id: string; readonly lock: LockEntry | undefined }>, E, R>
  /** `applied`: the pack engine's own answer for this pack name (a record, or every plugin enabled with its config). */
  readonly applied: (name: string) => Effect.Effect<boolean, E, R>
  /** The version and scope the installation of `name` recorded, or none when nothing is installed under it. */
  readonly recorded: (name: string) => Effect.Effect<Option.Option<{ readonly version: string | null; readonly scope: ConfigScope }>, E, R>
}

/** One file a layer declares its presets in. */
interface DocumentLocation {
  readonly source: PresetSource
  readonly file: string
}

/**
 * Where a person declares presets of their own: one document per layer, beside the config they already edit —
 * `<home>/presets.json`, and `.notrecode/presets.json` in a project. A project that is not trusted contributes nothing:
 * its `.notrecode/` is only read once a human grants it (`notre trust`).
 */
const documentLocations = Effect.gen(function* () {
  const control = yield* PluginControl
  const path = yield* Path.Path
  const installation: DocumentLocation = { source: 'installation', file: path.join(control.home, 'presets.json') }
  const projectFile: string | null = control.files.project
  if (projectFile === null || !(yield* control.projectTrusted)) return [installation]

  return [installation, { source: 'project' as const, file: path.join(path.dirname(projectFile), 'presets.json') }]
})

const decodeDocument = Schema.decodeUnknownEffect(Schema.fromJsonString(PresetDocument))

/** One file's presets, as the engine plans them; a file that does not decode says what to write instead. */
const readLayer = Effect.fn('layer read')(function* (entry: DocumentLocation) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(entry.file))) return []
  const document = yield* decodeDocument(yield* fs.readFileString(entry.file)).pipe(
    Effect.mapError(error =>
      failed(
        `${entry.file} is not a preset document: ${error.message}`,
        `Fix ${entry.file}: it holds a presets list, each preset with an id, a one-line sentence saying what it is for, and its plugins, each true (enabled) or false (disabled) — rename or remove whatever the message above refuses — then run notre presets catalog.`,
      ),
    ),
  )

  return document.presets.map(declared => presetOfUser({ declared, source: entry.source }))
})

/**
 * Every preset a person declared, with the file it came from. A name this build already has is refused, naming the file:
 * `presetOrFail` answers with the built-in first, so a declared one of that name would be listed and never applied.
 */
const declaredPresets = Effect.gen(function* () {
  const located = yield* documentLocations
  const layers = yield* Effect.forEach(located, entry => Effect.map(readLayer(entry), presets => presets.map(preset => ({ preset, file: entry.file }))))
  const seen = new Map<string, string>()
  for (const { preset, file } of layers.flat()) {
    if (Presets.has(preset.name))
      return yield* failed(
        `${file} declares a preset named ${preset.name}, which this build already has`,
        'A built-in of that name resolves first, so the one in this file would be listed and never applied: rename it, then run notre presets catalog.',
      )
    const first = seen.get(preset.name)
    if (first !== undefined)
      return yield* failed(
        `the preset ${preset.name} is declared twice: ${first} and ${file}`,
        'Keep one: rename or remove the other, then run notre presets catalog.',
      )
    seen.set(preset.name, file)
  }

  return layers.flat()
})

/** The preset by name, this build's own first, or the failure naming what the caller can do next. */
const presetOrFail = Effect.fn('preset or fail')(function* (name: string) {
  const builtin = Presets.byName(name)
  if (builtin !== undefined) return builtin
  const declared = yield* declaredPresets
  const found = declared.find(entry => entry.preset.name === name)
  if (found !== undefined) return found.preset
  const known = [...Presets.all.map(preset => preset.name), ...declared.map(entry => entry.preset.name)]
  return yield* failed(
    `no preset named ${name}: the presets are ${known.join(', ')}`,
    'For any other pack use `notre packs preview <name>` then `notre packs install <name>`, a built-in pack such as coding-default included. A preset of your own is listed from <home>/presets.json, or .notrecode/presets.json in a trusted project: each preset there has an id, a one-line sentence and its plugin switches, and notre presets catalog lists it once it reads.',
  )
})

/**
 * A preset plan lists every plugin the preset names, `unchanged` ones included: the answer to "what does this preset
 * do" is the exact set, and an `unchanged` switch is one it would leave as it is. A preset carries no removal, so a
 * plan that named a `remove` item would be a different behaviour and a test pins that it never does.
 */
const withUnchanged = (preset: Preset, plan: PackPlan): PresetPlan => {
  const named = new Set(plan.items.filter(item => item.kind === 'plugin').map(item => item.id))
  const kept: ReadonlyArray<PlanItem> = preset.pack.plugins
    .filter(plugin => !named.has(plugin.id))
    .map(plugin => ({ kind: 'plugin', id: plugin.id, action: 'unchanged', detail: `plugin ${plugin.id}, as it is now`, operation: null, reason: null }))
  return {
    preset: preset.name,
    version: preset.version,
    description: preset.description,
    scope: plan.scope ?? 'installation',
    items: [...plan.items, ...kept],
    installed: plan.installed,
    warnings: plan.warnings,
  }
}

/**
 * The token binds an apply to the preset, its version, the scope its preview used and the state that preview was read
 * on: applying refuses when what it saw is not what it would write. It is derived from those, so an apply without a
 * preview is still possible (`token` is optional) but never silently applied to another scope or another state.
 */
const tokenOf = (preset: Preset, scope: ConfigScope, fingerprint: string | undefined) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest
    const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(`${preset.name}@${preset.version}/${scope}/${fingerprint ?? ''}`))

    return `preset-${hash.slice(0, 32)}`
  }).pipe(Effect.provide(Digest.layerWebCrypto))

/** The plugins a preset installation records: one with a lock entry this installation has, so a restart reinstalls it. */
const lockable = (preset: Preset, installed: ReadonlyArray<{ readonly id: string; readonly lock: LockEntry | undefined }>): ReadonlyArray<PackPlugin> => {
  const byId = new Map(installed.map(each => [each.id, each.lock]))
  return preset.pack.plugins.flatMap(plugin => {
    const lock = byId.get(plugin.id)
    return lock === undefined ? [] : [{ ...plugin, lock }]
  })
}

/** What a preset installs: its pack as a document that carries the preset's version, so the record keeps it. */
const documentOf = (preset: Preset, plugins: ReadonlyArray<PackPlugin> = preset.pack.plugins): AnyPack => ({
  format: packFormat,
  schema: packSchema,
  name: preset.name,
  description: preset.description,
  version: preset.version,
  plugins: [...plugins],
})

export const makePresets = <E, R>(deps: PresetDeps<E, R>) => {
  /**
   * Presets are not packs, so the pack engine resolves the document explicitly: a name lookup would find only the
   * built-in packs. The document is the preset's, which is why its plan and its installation are the same thing. The
   * state the plan was read on comes back with it: the token an apply answers to is made from both.
   */
  const planAndState = (preset: Preset, scope: ConfigScope | undefined) =>
    Effect.map(deps.previewDocument({ pack: documentOf(preset), merge: true, scope }), plan => ({
      plan: withUnchanged(preset, plan),
      scope: scope ?? plan.scope ?? 'installation',
      fingerprint: plan.fingerprint,
    }))

  const planOf = (preset: Preset, scope: ConfigScope | undefined) => Effect.map(planAndState(preset, scope), state => state.plan)

  const summaryOf = (preset: Preset, applied: boolean): PresetSummary => ({
    name: preset.name,
    version: preset.version,
    description: preset.description,
    plugins: preset.pack.plugins.map(plugin => plugin.id),
    applied,
    source: preset.source,
  })

  /** A preset of a person's own has no installation record to ask: it is applied when its plan changes nothing. */
  const appliedOf = (preset: Preset) => Effect.map(planOf(preset, undefined), plan => plan.items.every(item => item.action === 'unchanged'))

  const list = Effect.gen(function* () {
    const builtin = yield* Effect.forEach(Presets.all, preset => Effect.map(deps.applied(preset.name), applied => summaryOf(preset, applied)))
    const declared = yield* declaredPresets
    const custom = yield* Effect.forEach(declared, entry => Effect.map(appliedOf(entry.preset), applied => summaryOf(entry.preset, applied)))

    return [...builtin, ...custom]
  })

  const preview = (input: { readonly name: string; readonly scope?: ConfigScope | undefined }) =>
    Effect.flatMap(presetOrFail(input.name), preset => planOf(preset, input.scope))

  const apply = (input: { readonly name: string; readonly scope?: ConfigScope | undefined; readonly token?: string | undefined }) =>
    Effect.gen(function* () {
      const preset = yield* presetOrFail(input.name)
      // An apply that says which preview it answers to writes nothing when the state moved since: the plan is read
      // again here, so a switch, a config or an installation record someone changed in between is refused rather than
      // written over. Without a token the apply still writes exactly the plan it would preview now.
      if (input.token !== undefined) {
        const state = yield* planAndState(preset, input.scope)
        const fresh = yield* tokenOf(preset, state.scope, state.fingerprint)
        if (fresh !== input.token)
          return yield* failed(
            `${preset.name} changed since the preview`,
            'Nothing was written. Preview it again and apply the token that plan returned: `notre presets catalog` then `notre presets preview <name>`; another caller previews with presets.installPreview.',
          )
      }
      // Applied again over its own installation, the record keeps the values from before the first time: leaving still
      // puts back a plugin the preset switched on, and a switch the user made since is applied again.
      return yield* deps.install({ pack: documentOf(preset), merge: true, scope: input.scope })
    })

  const installPreview = (input: { readonly name: string; readonly scope?: ConfigScope | undefined; readonly apply?: boolean | undefined }) =>
    Effect.flatMap(presetOrFail(input.name), preset =>
      Effect.gen(function* () {
        const state = yield* planAndState(preset, input.scope)
        const { plan } = state
        const record: PresetInstall = {
          name: preset.name,
          version: preset.version,
          description: preset.description,
          plugins: preset.pack.plugins.map(plugin => plugin.id),
          token: yield* tokenOf(preset, state.scope, state.fingerprint),
        }

        const items = plan.items.filter(item => item.action === 'add' || item.action === 'change')
        return {
          preset: record,
          items,
          skipped: plan.items.filter(item => item.action !== 'add' && item.action !== 'change'),
          warnings: plan.warnings,
        }
      }),
    )

  /**
   * Installs the preset as a pack named after it: the plugins it switches, each with the lock entry this installation
   * already has (a preset names no source: it switches what the runtime ships), so a later restart or `plugins.sync`
   * reinstalls exactly that content. Applying it is `packs.install` of that document, which records every item — and
   * that record is what `pack restore: restored` puts back.
   */
  const install = (input: { readonly name: string; readonly scope?: ConfigScope | undefined }) =>
    Effect.flatMap(presetOrFail(input.name), preset =>
      Effect.gen(function* () {
        const plugins = lockable(preset, yield* deps.installed())
        if (plugins.length === 0)
          return yield* failed(
            `preset ${preset.name} names no plugin this installation has a lock entry for`,
            'A preset install carries the locked content of the plugins it switches: install them first (notre plugins install), then retry; notre presets catalog prints the plugins each preset names.',
          )
        return yield* deps.install({ pack: documentOf(preset, plugins), merge: true, scope: input.scope })
      }),
    )

  /** The presets that are on: what the page checks for whether to draw its leave control. */
  const active = (input: { readonly name?: string | undefined }) =>
    Effect.map(list, listed => listed.filter(preset => preset.applied && (input.name === undefined || preset.name === input.name)).map(preset => preset.name))

  /**
   * Leaving is `packs.remove <name>` with `unedited` by default, keeping values changed since: without `confirm` the same
   * read answers the preview and writes nothing (golden rule 17), with `confirm: true` the removal writes and returns
   * the files and generation.
   */
  const leave = (input: { readonly name: string; readonly restore?: 'patched' | 'restored' | 'unedited' | undefined; readonly confirm?: true | undefined }) =>
    Effect.gen(function* () {
      const restore = input.restore ?? 'unedited'
      if (input.confirm !== true) {
        const previewed = yield* deps.previewRemove({ name: input.name, restore })
        return { pack: previewed.pack, items: previewed.items, files: [], generation: null } satisfies PresetLeaveResult
      }
      const left = yield* deps.remove({ name: input.name, restore })

      return { pack: left.pack, items: left.items, files: left.files, generation: left.generation } satisfies PresetLeaveResult
    })

  /**
   * Brings every built-in preset an installation applied to this build's version of it: a key or switch the newer version
   * changes is updated where it still holds what the earlier version set, and one the person changed since stays theirs.
   * A record that names no version predates versioned presets and counts as older. Returns the presets it brought up.
   */
  const refresh = Effect.gen(function* () {
    const refreshed: Array<string> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each refresh writes the config and a record, so two run one after the other
    for (const preset of Presets.all) {
      const recorded = yield* deps.recorded(preset.name)
      if (Option.isNone(recorded) || recorded.value.version === preset.version) continue
      yield* deps.install({ pack: documentOf(preset), merge: true, scope: recorded.value.scope, keepEdited: true })
      refreshed.push(preset.name)
    }

    return refreshed
  })

  return { list, preview, apply, leave, active, installPreview, install, refresh }
}
