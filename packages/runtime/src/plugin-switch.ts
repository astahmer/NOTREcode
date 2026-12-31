import { PluginControl, type PluginControlShape } from '@notrecode/runtime-contracts/services'
import type { PluginSurface } from '@notrecode/runtime-contracts/plugin-surface'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { Kernel, type GenerationInfo } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Option, Path } from 'effect'
import { isBuiltinEnabled } from './builtin-enabled.ts'
import { requestedBuiltinIds } from './builtin-closure.ts'
import { ConfigFile } from './config-file.ts'
import { PersonSettings } from './person-settings.ts'
import {
  PluginNotFound,
  pluginsDisable,
  pluginsEnable,
  pluginsList,
  type PluginStatus,
  type PluginSummary,
  type SwitchScope,
} from './plugin-switch-contracts.ts'

/**
 * The core runtime's own `plugins.list` / `plugins.enable` / `plugins.disable` (golden rule 1, plans/work/any-plugin-off.md
 * S3): the switches in the config files, read and written by the core itself, so turning every plugin off (the plugin
 * manager included) still leaves the way back. Strength `default`: the plugin-manager built-in, when it is on, replaces
 * all three with its full version (requirements, grants, dependents, onboarding, versions).
 */

const managerHint = 'the plugin manager is off: `notre plugins enable plugin-manager` adds requirements, versions and onboarding'

interface Entry {
  readonly id: string
  readonly section: 'builtin' | 'installed'
  readonly name: string
  readonly description: string
  readonly configured: boolean
  readonly members: ReadonlyArray<string>
  /** This build does not ship its plugin package. */
  readonly notInstalled: boolean
  readonly version: string | null
  readonly core: boolean
  readonly hosts: ReadonlyArray<PluginSurface>
  /** The operations its manifest declares: what a client asks to learn which turned-off plugin serves an operation. */
  readonly declares: ReadonlyArray<string>
  /** What its row says beside the hint to turn the plugin manager on: why it was turned off again, or how it loads. */
  readonly note: string | undefined
}

const entriesOf = Effect.fn('entries of')(function* (control: PluginControlShape) {
  const config = yield* control.read.pipe(Effect.mapError(error => ConfigFile.failed(error.message, error.hint)))
  const active = yield* control.active

  // `configured` is what the boot loads: a built-in its requirement turns on counts as on (builtin-closure.ts).
  const requested = requestedBuiltinIds(control.catalog, config)
  const builtins: ReadonlyArray<Entry> = control.catalog.map(entry => ({
    id: entry.id,
    section: 'builtin',
    name: entry.manifest?.name ?? entry.id,
    description: entry.description,
    configured: requested.has(entry.id),
    members: active.members[entry.id] ?? [],
    notInstalled: active.notInstalled.includes(entry.id),
    version: entry.manifest?.version ?? null,
    core: entry.manifest?.core === true,
    hosts: entry.manifest?.hosts ?? [],
    declares: entry.manifest?.capabilities?.operations ?? [],
    note: active.reverted[entry.id],
  }))
  // A built-in this build names but carries no entry for (a core-only build): only its id is known here.
  const catalogIds = new Set(control.catalog.map(entry => entry.id))
  const uncarried: ReadonlyArray<Entry> = active.notInstalled
    .filter(id => !catalogIds.has(id))
    .map(id => ({
      id,
      section: 'builtin',
      name: id,
      description: '',
      configured: config.plugins.builtin[id]?.enabled !== false,
      members: [],
      notInstalled: true,
      version: null,
      core: false,
      hosts: [],
      declares: [],
      note: undefined,
    }))
  const fallback = active.importsFallback
  const installed: ReadonlyArray<Entry> = Object.entries(config.plugins.installed).map(([id, settings]) => ({
    id,
    section: 'installed',
    name: id,
    description: '',
    configured: settings.enabled !== false,
    members: [id],
    notInstalled: false,
    version: null,
    core: false,
    hosts: [],
    declares: [],
    note: fallback === null || settings.enabled === false ? undefined : `${fallback.reason}. ${fallback.hint}`,
  }))
  return [...builtins, ...uncarried, ...installed]
})

const statusOf = (entry: Entry, loaded: ReadonlySet<string>): PluginStatus => {
  if (!entry.configured) return 'disabled'
  if (entry.notInstalled) return 'not-installed'
  if (entry.section === 'builtin' && entry.members.length === 0) return 'settings-only'
  return entry.members.every(member => loaded.has(member)) ? 'enabled' : 'failed'
}

const summaryOf = (entry: Entry, loaded: ReadonlySet<string>): PluginSummary => ({
  id: entry.id,
  name: entry.name,
  description: entry.description,
  kind: entry.section,
  status: statusOf(entry, loaded),
  version: entry.version,
  source: entry.section === 'builtin' ? 'builtin' : 'installed',
  exposes: entry.declares,
  calls: [],
  permissions: [],
  missing: [],
  placement: 'local',
  configurable: false,
  area: null,
  tags: [],
  icon: null,
  screenshots: 0,
  core: entry.core,
  hosts: entry.hosts,
  onboarding: 0,
  diagnostics: entry.note === undefined ? [managerHint] : [entry.note, managerHint],
})

const scopeFile = Effect.fn('scope file')(function* (control: PluginControlShape, scope: SwitchScope | undefined) {
  if (scope === 'profile')
    return yield* ConfigFile.failed(
      'saving a plugin switch to a profile needs the plugin manager, which is off here',
      'Enable it (`notre plugins enable plugin-manager`), or save the switch for this machine (drop --scope).',
    )
  if (scope !== 'project') return control.files.installation
  if (control.files.project === null)
    return yield* ConfigFile.failed('this runtime has no project', 'Run the command from the project folder, or use the installation layer.')
  if (!(yield* control.projectTrusted))
    return yield* ConfigFile.failed('this project is not trusted, so its .notrecode/config.json is not read', 'Trust it first: notre trust.')

  return control.files.project
})

const changeOf = (info: GenerationInfo) => ({ generation: info.id, ...info.changes })

/** Writes one `enabled` switch and applies it as one generation; the file is put back when the generation is rejected. */
const setEnabled = (control: PluginControlShape, input: { readonly id: string; readonly scope?: SwitchScope | undefined; readonly enabled: boolean }) =>
  Effect.gen(function* () {
    const entry = (yield* entriesOf(control)).find(each => each.id === input.id)
    if (entry === undefined)
      return yield* new PluginNotFound({ id: input.id, message: `no plugin named ${input.id}`, hint: '`notre plugins list` shows every plugin.' })
    if (!input.enabled && entry.core)
      return yield* ConfigFile.failed(
        `${entry.id} is a core plugin: notrecode cannot run without it`,
        `Set plugins.builtin.${entry.id}.enabled to false in ${control.files.installation} by hand if you really want it off.`,
      )
    const file = yield* scopeFile(control, input.scope)
    const previous = yield* ConfigFile.snapshot(file)
    const current = Option.getOrElse(yield* ConfigFile.readJsonObject(file), () => ({}))
    const next = ConfigFile.withPluginSetting({ config: current, section: entry.section, id: entry.id, key: 'enabled', value: input.enabled })
    const key = PersonSettings.changed({ catalog: control.catalog, profile: false, before: current, after: next })
    const refused = key === undefined ? undefined : yield* PersonSettings.refusal(key, PersonSettings.asks(control.catalog, key))
    if (refused !== undefined) return yield* ConfigFile.failed(refused.message, refused.hint)
    const running = yield* control.running
    const unasked = yield* PersonSettings.questionBeforeStore(
      PersonSettings.changedRelied({ catalog: control.catalog, running, profile: false, before: current, after: next }),
    )
    if (unasked !== undefined) return yield* ConfigFile.failed(unasked.message, unasked.hint)
    yield* ConfigFile.writeJson(file, next)
    const info = yield* control.apply.pipe(
      Effect.mapError(error => ConfigFile.failed(error.message, error.hint)),
      Effect.tapError(() => ConfigFile.restore(file, previous)),
    )

    return {
      id: entry.id,
      files: [ConfigFile.describeChange(file, `plugins.${entry.section}.${entry.id}.enabled = ${input.enabled}`)],
      generation: changeOf(info),
    }
  }).pipe(Effect.mapError(error => (error._tag === 'PlatformError' ? ConfigFile.failed(error.message, 'Check that the config file is writable.') : error)))

/** Whether the caller may turn `id` on or off, for a plugin whose switch only a person changes; one that is already so changes nothing. */
const mayToggle = Effect.fn('plugin switch check')(function* (control: PluginControlShape, id: string, enabled: boolean) {
  const key = `${id}.enabled`
  const entry = control.catalog.find(each => each.id === id)
  if (entry === undefined || !PersonSettings.paths(control.catalog).some(marked => marked.key === key)) {
    const setting = entry === undefined ? 'plugins.installed' : key
    const relied = PersonSettings.relied(control.catalog, yield* control.running).find(each => each.key === setting)
    const question = yield* PersonSettings.question(relied)
    return question === undefined ? Verdict.allow : Verdict.ask(question)
  }
  const config = yield* Effect.option(control.read)
  if (Option.isSome(config) && isBuiltinEnabled(entry, config.value) === enabled) return Verdict.allow

  return PersonSettings.verdict(yield* PersonSettings.refusal(key, PersonSettings.asks(control.catalog, key)))
})

export const pluginSwitch = Effect.gen(function* () {
  const control = yield* PluginControl
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>()

  const toggle = (input: { readonly id: string; readonly scope?: SwitchScope | undefined }, enabled: boolean) =>
    setEnabled(control, { ...input, enabled }).pipe(Effect.provideContext(platform))
  return [
    contribute(pluginsList).impl({
      name: 'core',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const generation = yield* (yield* Kernel).generation

          const loaded = new Set(generation.plugins.map(plugin => plugin.id))
          const query = input.query?.trim().toLowerCase() ?? ''
          return (yield* entriesOf(control))
            .filter(entry => query === '' || `${entry.id} ${entry.name} ${entry.description}`.toLowerCase().includes(query))
            .map(entry => summaryOf(entry, loaded))
        }),
    }),
    contribute(pluginsEnable).admit({ name: 'person-settings', guard: input => mayToggle(control, input.id, true) }),
    contribute(pluginsDisable).admit({ name: 'person-settings', guard: input => mayToggle(control, input.id, false) }),
    contribute(pluginsEnable).impl({ name: 'core', strength: 'default', run: input => toggle(input, true) }),
    contribute(pluginsDisable).impl({ name: 'core', strength: 'default', run: input => toggle(input, false) }),
  ]
})
