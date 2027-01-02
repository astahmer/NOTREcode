import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { configGet, configSchema, configSet, configUnset, EffectiveSetting, PluginSettings, SettingInfo } from '@notrecode/config/contracts'
import { Effect, Option, Record, Schema, Stream } from 'effect'
import {
  type IncomingRevision,
  InstallationVersion,
  installationUpdates,
  installationVersion,
  type PluginDetail,
  pluginsConfigure,
  pluginsInfo,
  UpdateStatus,
} from '@notrecode/plugin-manager/contracts'
import { PluginVersions } from '@notrecode/plugin-manager/plugin-versions'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { SettingsFormProps } from '@notrecode/web-plugin/settings-form'
import { registryVersions } from '@notrecode/web-plugin/slot-items'
import { classes, inlineError, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { settingLabel } from '@notrecode/web-plugin/settings-form/labels'
import { descriptionNodes, fieldId, shapeControl } from '@notrecode/web-plugin/settings-form/controls'
import { RegionSlotItem, type Shape, SettingShape, type SourceItem } from '@notrecode/web-plugin/settings-form/shape'
import { SettingSource } from '@notrecode/runtime-contracts/settings'
import { TextKit } from '@notrecode/runtime-contracts/text'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { pluginsList } from '@notrecode/plugin-manager/contracts'
import { ThemeCardView } from '@notrecode/themes/theme-card-view'
import { ThemeCard, ThemeCards } from '@notrecode/themes/theme-cards'
import { FrameRate, ThemePicker } from '@notrecode/themes/theme-picker'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { ProfileTarget, SaveTarget, SaveTargets } from './save-target.ts'
import { codeSettingKeysShown } from '../ui-metadata.ts'

const { applyAt, invalidText, isWide, omitIn, parseText, problemOf, at: shapeAt, of: shapeOf } = SettingShape

/**
 * Settings' settings forms as an Effect UI island: one plugin's settings (`plugin`), or every
 * plugin's (General and the search results), each from its Schema with what differs from the defaults and a Reset,
 * over `config.schema`, `config.get`, `config.set` and `config.unset`; exporting and importing the whole setup is the
 * config plugin's own Settings section (`@notrecode/config/ui/portable`). Settings' list owns the search and the
 * Modified filter and hands them in; it reads and writes through the page's connection (`plans/30-effect-ui.md`, phase 1).
 */
const ThemeChoice = {
  mode: Schema.optionalKey(Schema.Literals(['system', 'light', 'dark'])),
  name: Schema.optionalKey(Schema.String),
  motion: Schema.optionalKey(Schema.Boolean),
  /** A frame cap for a moving decoration; `null` gives each decoration its own again. */
  fps: Schema.optionalKey(Schema.NullOr(FrameRate)),
}
const decodeFrameRate = Schema.decodeUnknownOption(Schema.NumberFromString.pipe(Schema.decodeTo(FrameRate)))

export const ConfigMessage = UiSchema.TaggedEnum({
  Loaded: {
    plugins: Schema.Array(PluginSettings),
    settings: Schema.Array(EffectiveSetting),
    themes: Schema.Array(ThemeCard),
    /** Which notrecode this is (`installation.version`), for General's About; absent when nothing answered. */
    version: Schema.optionalKey(InstallationVersion),
    /** What its checkout runs against its remote (`installation.updates`), for About's latest release; absent when nothing answered. */
    latest: Schema.optionalKey(UpdateStatus),
    /** The profile that applies here (`profiles.list`); absent when nothing answered. */
    profile: Schema.optionalKey(Schema.NullOr(ProfileTarget)),
    /** The slot items the registry holds, by slot, as their plugins declare them (`ui.contributions`). */
    slotItems: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(RegionSlotItem))),
    /** Each plugin's name, by id: what a region card shows beside an item. */
    pluginNames: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  },
  /** The Saving to picker: where the next writes go. */
  ChoseTarget: { target: SaveTarget },
  /** New profile's name as typed; `null` closes it. */
  ProfileDrafted: { name: Schema.NullOr(Schema.String) },
  CreateProfileAsked: {},
  /** New profile was made and applies now (or why not). */
  ProfileCreated: { error: Schema.String },
  Failed: { message: Schema.String },
  /** Retry, after a first read that failed. */
  Retried: {},
  /** A group's head was pressed: its rows are shown, or hidden again. */
  ToggledGroup: { plugin: Schema.String },
  Drafted: { key: Schema.String, value: Schema.String },
  Committed: { key: Schema.String, value: Schema.String },
  /** Text typed into the field at `path` inside a setting (an object's field, a list item, a record entry). */
  EditedAt: { key: Schema.String, path: Schema.Array(Schema.String), text: Schema.String },
  /** The field at `path` left or Enter pressed: its text becomes the value its Schema takes, then the setting is saved. */
  CommittedAt: { key: Schema.String, path: Schema.Array(Schema.String), text: Schema.String },
  /** A switch, select, add or remove: the value at `path` is replaced and the setting saved. */
  SetAt: { key: Schema.String, path: Schema.Array(Schema.String), value: Schema.Json },
  /** A field's `(default)` entry: the value at `path` is taken back out and the setting saved. */
  UnsetAt: { key: Schema.String, path: Schema.Array(Schema.String) },
  Reset: { key: Schema.String },
  /** The notice's Undo: the last saved edit's setting written back as it was before. */
  Undid: {},
  Saved: { key: Schema.String, notice: Schema.String },
  Refused: { key: Schema.String, message: Schema.String },
  /** Plugin UI registered or left: a field a plugin draws (`SettingControl`) draws with its control, or without it. */
  RegistryChanged: { version: Schema.Number },
  /** An Appearance card or the Motion switch: the page's theme command paints and saves it. */
  ChoseTheme: ThemeChoice,
  /** About's next step: the page opens Update NOTREcode, the view that moves this installation's checkout. */
  OpenedUpdate: {},
  /**
   * The theme the picker's preview pane draws (the pointer or the focus moved to it), `null` for none: the pane alone
   * repaints, so looking at a theme costs no page repaint until a pick.
   */
  HoveredTheme: { name: Schema.NullOr(Schema.String) },
  /** Appearance's theme search: the list narrows to the themes a word of the query names. */
  SearchedThemes: { text: Schema.String },
  /** A plugin the settings registry does not list (installed, or a plugin file): its rows, read from `plugins.info`. */
  LoadedOutside: { plugin: PluginSettings, settings: Schema.Array(EffectiveSetting) },
  /** The ids a setting's declared source lists (`x-source`); `null`: it could not be read, and the list stays free text. */
  LoadedSource: { key: Schema.String, items: Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String }))) },
})
export type ConfigMessage = typeof ConfigMessage.Type

/**
 * What the form asks of the page: Appearance's choice goes to the page's one theme command (`page.theme.choose`, the
 * rail switch's and the palette's), which paints at once and saves `web.theme`; the form only shows it as chosen. About's
 * next step opens the view that moves this installation (`kind`, a panel the layout registered), which the page opens the
 * one way every island asks for a panel.
 */
export const ConfigEvents = UiSchema.TaggedEnum({
  ThemeChose: ThemeChoice,
  OpenedPanel: { kind: Schema.NonEmptyString, params: Schema.Record(Schema.String, Schema.Json) },
})
type ConfigEvents = typeof ConfigEvents.Type

const savedNotice = (result: Pick<typeof configSet.output.Type, 'key' | 'live' | 'note' | 'restartRequired'>) =>
  [
    `Saved ${result.key}.`,
    // Saved but not serving: the file was refused before this change too, or the server kept its address or tokens.
    result.live?.failed ? `Not applied yet: ${result.live.failed.message}. ${result.live.failed.hint}` : '',
    result.restartRequired ? 'Applies after a restart.' : '',
    result.note ?? '',
  ]
    .filter(part => part !== '')
    .join(' ')

/** Everything the form draws, read again when a setting is written anywhere: another client, the CLI, an agent. */
const configRead = () =>
  LiveRead.follow({
    changes: changeEvents({ settings: () => true }),
    read: Effect.gen(function* () {
      const client = yield* KernelClient
      const [schema, values, entries, plugins, version, latest, profile] = yield* Effect.all(
        [
          client.invoke(configSchema, {}),
          client.invoke(configGet, {}),
          // The themes plugins contribute, for Appearance's picker; a page whose layout lists none offers the built-in ones.
          client.invoke(uiContributions, { evaluated: false }).pipe(Effect.orElseSucceed(() => [])),
          // Every plugin's name, for Page regions' rows; without it an item still reads by its id.
          client.invoke(pluginsList, {}).pipe(Effect.orElseSucceed(() => [])),
          // Which notrecode this is, for General's About: the same answer the CLI and agents get.
          client.invoke(installationVersion, {}).pipe(Effect.option),
          // What that checkout runs against its remote, for About's latest release: the answer Update NOTREcode reads,
          // which never fetches (only a person's Check for updates does) so a Settings page asks no service anything.
          client.invoke(installationUpdates, {}).pipe(Effect.option),
          // The profile Saving to names; without the config plugin's profiles the picker offers this machine only.
          SaveTargets.load(client),
        ],
        { concurrency: 'unbounded' },
      )
      const loaded = {
        plugins: schema.plugins,
        settings: values.settings,
        themes: ThemeCards.of(entries),
        profile,
        slotItems: slotItemsOf(entries),
        pluginNames: Object.fromEntries(plugins.map(plugin => [plugin.id, plugin.name] as const)),
      }

      return ConfigMessage.Loaded({
        ...loaded,
        ...(Option.isSome(version) ? { version: version.value } : {}),
        ...(Option.isSome(latest) ? { latest: latest.value } : {}),
      })
    }),
    failed: error => ConfigMessage.Failed({ message: describeError(error) }),
  })

/** A write's file: `null` lets `config.set` choose where it wins. */
const WriteTarget = Schema.NullOr(Schema.Literals(['profile', 'installation']))
type WriteTarget = typeof WriteTarget.Type

export class SetConfigValue extends Command.Service<SetConfigValue>()('config-island/SetConfigValue', {
  args: { key: Schema.String, value: Schema.Json, scope: WriteTarget },
  success: ConfigMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, value, scope }: { readonly key: string; readonly value: Schema.Json; readonly scope: WriteTarget }) =>
        client.invoke(configSet, scope === null ? { key, value } : { key, value, scope }).pipe(
          Effect.map(result => ConfigMessage.Saved({ key, notice: savedNotice(result) })),
          Effect.catch(error => Effect.succeed(ConfigMessage.Refused({ key, message: describeError(error) }))),
        )
    }),
  )
}

export class UnsetConfigValue extends Command.Service<UnsetConfigValue>()('config-island/UnsetConfigValue', {
  args: { key: Schema.String, scope: WriteTarget },
  success: ConfigMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, scope }: { readonly key: string; readonly scope: WriteTarget }) =>
        client.invoke(configUnset, scope === null ? { key } : { key, scope }).pipe(
          Effect.map(result => ConfigMessage.Saved({ key, notice: `Reset ${key}.${result.restartRequired ? ' Applies after a restart.' : ''}` })),
          Effect.catch(error => Effect.succeed(ConfigMessage.Refused({ key, message: describeError(error) }))),
        )
    }),
  )
}

/** New profile: one of the person's own, from the built-in that applies, made the one that applies (R14). */
export class CreateProfile extends Command.Service<CreateProfile>()('config-island/CreateProfile', {
  args: { name: Schema.String, from: Schema.NullOr(ProfileTarget) },
  success: ConfigMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, from }: { readonly name: string; readonly from: ProfileTarget | null }) =>
        SaveTargets.create(client, { name, from }).pipe(
          Effect.as(ConfigMessage.ProfileCreated({ error: '' })),
          Effect.catch(error => Effect.succeed(ConfigMessage.ProfileCreated({ error: describeError(error) }))),
        )
    }),
  )
}

const isRecord = (value: unknown): value is { readonly [key: string]: Schema.Json } => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * A plugin outside the settings registry as the same rows: one per top-level field of its config Schema, each set
 * value read from the config it runs with. Its writes go through `plugins.configure`, the whole config at once.
 */
export const outsideRows = (detail: PluginDetail) => {
  const schema = isRecord(detail.configSchema) ? detail.configSchema : {}
  const defs = schema['$defs']
  const config = isRecord(detail.config) ? detail.config : {}
  const fields = Object.entries(isRecord(schema['properties']) ? schema['properties'] : {}).flatMap(([name, field]) =>
    isRecord(field) ? [[name, field] as const] : [],
  )
  const infos = fields.map(([name, field]): SettingInfo => {
    const fallback = field['default']
    return {
      key: `${detail.id}.${name}`,
      plugin: detail.id,
      description: typeof field['description'] === 'string' ? field['description'] : '',
      path: [name],
      scopes: ['installation'],
      saves: 'installation',
      apply: 'live',
      secret: false,
      hasDefault: fallback !== undefined,
      default: fallback ?? null,
      env: null,
      jsonSchema: defs === undefined ? field : { ...field, $defs: defs },
    }
  })
  return {
    plugin: { id: detail.id, title: detail.name, description: detail.description, settings: infos } satisfies PluginSettings,
    settings: infos.map(info => {
      const set = config[info.path[0] ?? '']
      return {
        key: info.key,
        plugin: detail.id,
        value: set ?? info.default,
        source: set === undefined ? 'default' : 'installation',
        default: info.default,
        hasDefault: info.hasDefault,
        modified: set !== undefined,
        layers: [],
        apply: 'live',
        scopes: info.scopes,
        secret: false,
        description: info.description,
        note: null,
      } satisfies EffectiveSetting
    }),
  }
}

/** One declared source's query (`x-source`), by id: the ids a setting's list may hold. */
export class LoadSource extends Command.Service<LoadSource>()('config-island/LoadSource', {
  args: { source: SettingSource },
  success: ConfigMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source }: { readonly source: SettingSource }) =>
        client.invokeById(source.operation, source.input ?? {}).pipe(
          Effect.map(answer => ConfigMessage.LoadedSource({ key: SettingShape.sourceKey(source), items: [...SettingShape.sourceItems(source, answer)] })),
          Effect.orElseSucceed(() => ConfigMessage.LoadedSource({ key: SettingShape.sourceKey(source), items: null })),
        )
    }),
  )
}

export class LoadOutside extends Command.Service<LoadOutside>()('config-island/LoadOutside', {
  args: { id: Schema.String },
  success: ConfigMessage,
  // The read asked last is the one that saw every save before it.
  mode: 'switch',
  group: ['id'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(pluginsInfo, { id }).pipe(
          Effect.map(detail => ConfigMessage.LoadedOutside(outsideRows(detail))),
          Effect.catch(error => Effect.succeed(ConfigMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * A plugin outside the registry saves its whole config: `null` restores its defaults. Its saves reach the server in the
 * order they were made, because the last one to arrive decides every field.
 */
export class ConfigureOutside extends Command.Service<ConfigureOutside>()('config-island/ConfigureOutside', {
  args: { id: Schema.String, key: Schema.String, config: Schema.NullOr(Schema.Json) },
  success: ConfigMessage,
  mode: 'queue',
  group: ['id'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, key, config }: { readonly id: string; readonly key: string; readonly config: Schema.Json | null }) =>
        client.invoke(pluginsConfigure, { id, config }).pipe(
          Effect.map(() => ConfigMessage.Saved({ key, notice: `Saved ${key}.` })),
          Effect.catch(error => Effect.succeed(ConfigMessage.Refused({ key, message: describeError(error) }))),
        )
    }),
  )
}

const ConfigModel = Schema.Struct({
  plugins: Schema.Array(PluginSettings),
  /** Plugins the registry does not list, whose rows came from `plugins.info` and save through `plugins.configure`. */
  outside: Schema.Array(Schema.String),
  /** Which notrecode this is, for General's About; `null` until read. */
  version: Schema.NullOr(InstallationVersion),
  /** What its checkout runs against its remote, for About's latest release; `null` until read, or when the read failed. */
  latest: Schema.NullOr(UpdateStatus),
  /** The ids each declared source listed, by source; `null`: unreadable, so its lists stay free text. */
  sources: Schema.Record(Schema.String, Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })))),
  settings: Schema.Array(EffectiveSetting),
  /** The slot items the registry holds, by slot, as their plugins declare them (`ui.contributions`). */
  slotItems: Schema.Record(Schema.String, Schema.Array(RegionSlotItem)),
  /** Each plugin's name, by id: the caption beside a region item. */
  pluginNames: Schema.Record(Schema.String, Schema.String),
  /** The themes Appearance offers: the built-in ones, then the contributed ones. */
  themes: Schema.Array(ThemeCard),
  /** The theme the picker's preview pane draws: what the pointer or the keyboard's focus is over, `null` for none. */
  hovered: Schema.NullOr(Schema.String),
  /** Appearance's theme search; empty keeps every theme. */
  themeQuery: Schema.String,
  /** The groups a person opened, by plugin id: presentation only, so it stays out of the address bar. */
  expanded: Schema.Array(Schema.String),
  /** Text a field holds while it is edited, by key; committed on change (Enter or leaving the field). */
  drafts: Schema.Record(Schema.String, Schema.String),
  /** A refused value's reason, under its row. */
  errors: Schema.Record(Schema.String, Schema.String),
  /** A setting's whole value as the form last edited it, until the next read: a second edit builds on the first. */
  pending: Schema.Record(Schema.String, Schema.Json),
  /** The settings with a save on its way, one entry per save. */
  saving: Schema.Array(Schema.String),
  notice: Schema.String,
  /** What the last write replaced, for the notice's Undo: its value, or none when it was the default. */
  undo: Schema.NullOr(Schema.Struct({ key: Schema.String, value: Schema.optionalKey(Schema.Json) })),
  error: Schema.String,
  /** Counts this form's own writes and its Retry: each reads the settings again at once. */
  reads: Schema.Int,
  /** The page registry's version the form last drew with. */
  registry: Schema.Number,
  /** Where the next writes go (the Saving to picker). */
  saveTo: SaveTarget,
  /** The profile that applies here, `null` when none does. */
  profile: Schema.NullOr(ProfileTarget),
  /** Once per open form, including when the person opened New profile themselves and cancelled. */
  profileOffered: Schema.Boolean,
  /** New profile's name while it is open. */
  profileDraft: Schema.NullOr(Schema.String),
  profileError: Schema.String,
})
type ConfigModel = typeof ConfigModel.Type

/** The Commands the panel runs, and the services their layers provide at mount. */
type ConfigService = SetConfigValue | UnsetConfigValue | LoadOutside | ConfigureOutside | LoadSource | CreateProfile

/** A step the panel takes: the Model it holds, and the one Command it runs when the step writes something. */
interface ConfigStep {
  readonly model: ConfigModel
  readonly command?: Command.Command<ConfigMessage, ConfigService>
}

/** What an update handler changes: the step a decision becomes, with its Command when the decision writes. */
interface ConfigSetter {
  set(model: ConfigModel): Component.Step<ConfigModel, ConfigMessage, ConfigEvents, any, any>
}

const step = (apply: ConfigSetter, next: ConfigStep): Component.Step<ConfigModel, ConfigMessage, ConfigEvents, any, any> =>
  next.command === undefined ? apply.set(next.model) : apply.set(next.model).run(next.command)

const infoOf = (model: ConfigModel, key: string): SettingInfo | undefined => model.plugins.flatMap(plugin => plugin.settings).find(info => info.key === key)

const shapes = new WeakMap<SettingInfo, Shape>()
/** A setting's shape, read once per registry entry. */
const shapeFor = (info: SettingInfo): Shape => {
  const known = shapes.get(info)
  if (known !== undefined) return known
  const shape = shapeOf(info.jsonSchema, { secret: info.secret })
  shapes.set(info, shape)
  return shape
}

/** The slot items the registry holds, by slot, in their declared order: what Page regions names its rows from. */
const slotItemsOf = (entries: ReadonlyArray<UiContribution>) => {
  const bySlot: { [slot: string]: Array<RegionSlotItem> } = {}
  for (const entry of entries)
    if (entry._tag === 'SlotItem')
      (bySlot[entry.slot] ??= []).push({
        id: entry.id,
        title: entry.title ?? entry.id,
        plugin: entry.plugin,
        ...(entry.rank === undefined ? {} : { rank: entry.rank }),
        ...(entry.hideable === undefined ? {} : { hideable: entry.hideable }),
        ...(entry.hiddenByDefault === true ? { hiddenByDefault: true } : {}),
      })
  return bySlot
}

/** Every source a shape declares, nested ones too. */
const sourcesIn = (shape: Shape): ReadonlyArray<SettingSource> => {
  switch (shape.kind) {
    case 'list':
      return [...(shape.source === undefined ? [] : [shape.source]), ...sourcesIn(shape.item)]
    case 'object':
      return [...(shape.source === undefined ? [] : [shape.source]), ...shape.fields.flatMap(field => sourcesIn(field.shape))]
    case 'nullable':
      return sourcesIn(shape.inner)
    case 'record':
      return sourcesIn(shape.value)
    case 'union':
      return shape.variants.flatMap(variant => sourcesIn(variant.shape))
    default:
      return []
  }
}

/** The sources these settings declare that nobody asked for yet, by key: one read each. */
const unaskedSources = (plugins: ReadonlyArray<PluginSettings>, sources: ConfigModel['sources']): ReadonlyMap<string, SettingSource> => {
  const asked = new Map<string, SettingSource>()
  for (const info of plugins.flatMap(plugin => plugin.settings))
    for (const source of sourcesIn(shapeFor(info))) {
      const key = SettingShape.sourceKey(source)
      if (!(key in sources) && !asked.has(key)) asked.set(key, source)
    }
  return asked
}

/** The ids a source listed, for the controls: `undefined` until read or when unreadable. */
const sourceOf =
  (model: ConfigModel) =>
  (source: SettingSource): ReadonlyArray<SourceItem> | undefined =>
    model.sources[SettingShape.sourceKey(source)] ?? undefined

const withoutKey = <A>(record: { readonly [key: string]: A }, key: string) => Record.filter(record, (_, name) => name !== key)
const withoutPrefix = <A>(record: { readonly [key: string]: A }, prefix: string) => Record.filter(record, (_, name) => !name.startsWith(prefix))

const draftKey = (key: string, path: ReadonlyArray<string>) => `${key}::${path.join('/')}`

/** A setting's value once the saves on their way are done, `undefined` at its default. A refused edit is never part of it. */
const savedValue = (model: ConfigModel, setting: EffectiveSetting): Schema.Json | undefined => {
  const { key } = setting
  if (model.errors[key] === undefined) {
    const edited = model.pending[key]
    if (edited !== undefined) return edited
    // On its way with no value: a reset.
    if (model.saving.includes(key)) return undefined
  }
  return setting.modified ? setting.value : undefined
}

/** The config an outside plugin saves after one field changed: every field it sets, this one replaced (or left out). */
const outsideConfig = (model: ConfigModel, plugin: string, key: string, value: Schema.Json | undefined): Schema.Json | null => {
  const entries = model.settings.flatMap(setting => {
    const name = infoOf(model, setting.key)?.path[0]
    if (setting.plugin !== plugin || name === undefined) return []
    const saved = setting.key === key ? value : savedValue(model, setting)
    return saved === undefined ? [] : [[name, saved] as const]
  })
  return entries.length === 0 ? null : Object.fromEntries(entries)
}

/** The write a setting's new value (`undefined`: its default again) takes: `config.set` / `config.unset`, or `plugins.configure`. */
const writeOf = (model: ConfigModel, key: string, value: Schema.Json | undefined) => {
  const plugin = infoOf(model, key)?.plugin ?? ''
  if (model.outside.includes(plugin)) return ConfigureOutside.make({ id: plugin, key, config: outsideConfig(model, plugin, key, value) })
  // A target the profile can no longer take (another profile applies now) falls back to where the value wins.
  // `auto` lets config.set put it where it wins; this machine names the installation.
  const scope: WriteTarget = model.saveTo === 'installation' ? 'installation' : null
  return value === undefined ? UnsetConfigValue.make({ key, scope }) : SetConfigValue.make({ key, value, scope })
}

/** The saves on their way once `key` is written. */
const savingWith = (model: ConfigModel, key: string) => [...model.saving, key]

/** The saves still on their way once one of `key` was answered. */
const savingWithout = (saving: ReadonlyArray<string>, key: string) => {
  const answered = saving.indexOf(key)
  return saving.filter((_, index) => index !== answered)
}

/** What a write to `key` replaces: the value a file layer sets, or nothing when the setting is at its default. */
const undoOf = (model: ConfigModel, key: string): ConfigModel['undo'] => {
  const setting = model.settings.find(entry => entry.key === key)
  if (setting === undefined) return null
  return setting.modified ? { key, value: setting.value } : { key }
}

/** A setting's whole value after an edit: refused (reason under the row, nothing sent) or saved and read again. */
const applyRoot = (model: ConfigModel, key: string, root: Schema.Json): ConfigStep => {
  const info = infoOf(model, key)
  if (info === undefined) return { model }
  const drafts = withoutPrefix(model.drafts, `${key}::`)
  const problem = problemOf(shapeFor(info), root)
  if (problem !== undefined) {
    return { model: { ...model, notice: '', drafts, pending: { ...model.pending, [key]: root }, errors: { ...model.errors, [key]: problem } } }
  }
  // The offer opens the existing inline form. Editing still saves immediately and never creates a profile by itself.
  const offer = !model.profileOffered && model.profile?.own === false && info.saves === 'profile'
  return {
    model: {
      ...model,
      profileOffered: model.profileOffered || offer,
      profileDraft: offer ? '' : model.profileDraft,
      drafts,
      pending: { ...model.pending, [key]: root },
      saving: savingWith(model, key),
      errors: withoutKey(model.errors, key),
      undo: undoOf(model, key),
    },
    command: writeOf(model, key, root),
  }
}

/**
 * Replaces the value at `path` inside a setting and saves the whole setting, unless its shape refuses it: then the
 * edit stays on screen with what to enter instead, and nothing is sent. A `$on` last segment is a value that may be
 * off (`null`) switched on (its default) or off.
 */
const setAt = (model: ConfigModel, key: string, path: ReadonlyArray<string>, value: Schema.Json): ConfigStep => {
  const info = infoOf(model, key)
  const setting = model.settings.find(entry => entry.key === key)
  if (info === undefined || setting === undefined) return { model }
  const root = applyAt({ shape: shapeFor(info), root: model.pending[key] ?? setting.value, path, value, rootDefault: setting.default })
  return applyRoot(model, key, root)
}

/** Takes the value at `path` back out (an optional field's `(default)` entry) and saves the whole setting. */
const unsetAt = (model: ConfigModel, key: string, path: ReadonlyArray<string>): ConfigStep => {
  const setting = model.settings.find(entry => entry.key === key)
  if (setting === undefined || infoOf(model, key) === undefined) return { model }
  return applyRoot(model, key, omitIn(model.pending[key] ?? setting.value, path))
}

const reset = (apply: ConfigSetter & { readonly model: ConfigModel }, key: string) =>
  apply
    .set({
      ...apply.model,
      pending: withoutKey(apply.model.pending, key),
      saving: savingWith(apply.model, key),
      drafts: withoutPrefix(apply.model.drafts, `${key}::`),
      errors: withoutKey(apply.model.errors, key),
      undo: undoOf(apply.model, key),
    })
    .run(writeOf(apply.model, key, undefined))

const commitAt = (model: ConfigModel, key: string, path: ReadonlyArray<string>, text: string): ConfigStep => {
  const info = infoOf(model, key)
  const setting = model.settings.find(entry => entry.key === key)
  if (info === undefined || setting === undefined) return { model }
  const root = model.pending[key] ?? setting.value
  const shape = shapeAt(shapeFor(info), path, root)
  if (shape === undefined) return { model }
  return Option.match(parseText(shape, text, SettingShape.getIn(root, path)), {
    onNone: () => ({
      model: {
        ...model,
        notice: '',
        drafts: { ...model.drafts, [draftKey(key, path)]: text },
        errors: { ...model.errors, [key]: invalidText(shape, path) },
      },
    }),
    onSome: value => setAt(model, key, path, value),
  })
}

const styles = {
  notice: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0 }),
  groupHead: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0 }),
  // The title and its count on one line; the description and the id below, as before.
  groupHeadRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 1 }),
  groupCount: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  groupTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  // A sidebar-wide Settings lists the plugins as an extension list does (VS Code): one line each, the whole text its tooltip.
  groupDescription: css.class({
    margin: 0,
    color: 'fg-muted',
    fontSize: 'sm',
    paneTight: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  }),
  // DSH's settings rows: no box around them, a hairline between, the words left and the control right.
  // The rows measure the list, not the window: a Settings dialog, tab or docked half each has its own width.
  list: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    containerType: 'inline-size',
    // `web.settingsChrome: crumb` (t3code's settings): each group's rows sit in one bordered list under its heading.
    '[data-settings-chrome="crumb"] &': { borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', backgroundColor: 'bg-raised' },
  }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 260px)',
    alignItems: 'center',
    columnGap: 4,
    rowGap: 1,
    paddingBlock: 2,
    paddingInline: 0,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    // DSH's override mark: a thin accent rule at the row's start while it differs from the default.
    '&[data-modified="true"]': { paddingLeft: 1.5, borderLeftWidth: '2px', borderLeftStyle: 'solid', borderLeftColor: 'accent' },
    // Inside the crumb chrome's bordered list the rows keep off its edge, and a changed row carries no accent rule.
    '[data-settings-chrome="crumb"] &': { paddingInline: 2, paddingBlock: 1.5, '&[data-modified="true"]': { paddingLeft: 2, borderLeftWidth: 0 } },
    // A group, list or JSON value takes its own line under the text.
    '&[data-wide="true"]': { gridTemplateColumns: 'minmax(0, 1fr)' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
    // A docked Settings (sidebar, stacked half): the control goes under the words, as on a phone.
    paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr)' },
    // Beside its words only while the row holds both, else under them (VS Code's settings editor): a 260 px control
    // column left the desktop dialog's words a ~90 px column.
    '@container (inline-size < 40rem)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  text: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  label: css.class({ color: 'fg', fontSize: 'md', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  // A line a person reads in one sweep however wide the content is dragged (VS Code keeps its descriptions short).
  description: css.class({
    maxWidth: '72ch',
    color: 'fg-muted',
    fontSize: 'sm',
    lineHeight: 'normal',
    // `web.settingsChrome: crumb`: t3code's descriptions, a step smaller and running the row's width.
    '[data-settings-chrome="crumb"] &': { maxWidth: '100ch', fontSize: 'xs' },
  }),
  source: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  // `web.settingsRows: bare`: where a value comes from stays out of the row (its name's tip still says it).
  sourced: css.class({ '[data-settings-rows="bare"] &': { display: 'none' } }),
  // Beside the words, the controls end on the row's right edge, one column down the page (VS Code's and DSH's settings);
  // a field still fills its column, a segmented choice keeps its own width at that edge.
  control: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'flex-end',
    gap: 1,
    minWidth: 0,
    '& > :first-child': { flex: '0 1 auto', minWidth: 0 },
    // A table, group or list keeps the row's whole width once Reset would squeeze it (a phone, a docked half): Reset wraps under.
    '[data-wide="true"] > &': { justifyContent: 'flex-start', flexWrap: 'wrap', '& > :first-child': { flex: '1 1 420px' } },
    // Under the words (a phone, a docked half, a narrow row) the control starts where they do.
    phone: { justifyContent: 'flex-start' },
    paneNarrow: { justifyContent: 'flex-start' },
    '@container (inline-size < 40rem)': { justifyContent: 'flex-start' },
    // `web.settingsControls: switches`: t3code's switch stands alone, with no On or Off word beside it.
    '[data-settings-controls="switches"] &': { '& [data-setting-switch]': { gap: 0, $raw: { fontSize: '0px' } } },
  }),
  // A font-size row's sample: a card of conversation text across the row, at the size being typed.
  preview: css.class({
    gridColumn: '1 / -1',
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    lineHeight: 'base',
  }),
  // DSH's General: a topic heading over its rows, the rows always shown.
  topic: css.class({ display: 'flex', flexDirection: 'column', margin: 0 }),
  offRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, paddingLeft: 3 }),
  // The column's gap already parts the topics (DSH's General): a heading adds no space of its own above it.
  topicTitle: css.class({ margin: 0, paddingBottom: 0.5, fontSize: 'lg', fontWeight: 'semibold' }),
  mode: css.class({ marginBlock: 1.5 }),
  // The theme list and its preview pane: the list scrolls on the left, one theme at a size worth looking at on the right
  // (Raycast's theme store, VS Code's theme picker beside its preview). A phone stacks the pane above the list.
  picker: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 200px',
    alignItems: 'start',
    gap: 2,
    paddingBlock: 1,
    paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 1.5 },
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 1.5 },
  }),
  themeList: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  themeSearch: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    minHeight: '32px',
    phone: { minHeight: 'tap' },
  }),
  themeSearchIcon: css.class({ flex: 'none', width: '14px', height: '14px', color: 'fg-muted' }),
  themeSearchInput: css.class({
    flex: 1,
    minWidth: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    outlineWidth: 0,
  }),
  themeGroup: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  themeGroupTitle: css.class({ margin: 0, fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted' }),
  themeEmpty: css.class({ margin: 0, paddingBlock: 1.5, fontSize: 'sm', color: 'fg-muted' }),
  // The Motion switch and its frame rate on one line that never wraps; a phone puts the line under the row's words.
  motionLine: css.class({ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'nowrap', whiteSpace: 'nowrap', minWidth: 0 }),
  frameRate: css.class({ display: 'inline-flex', alignItems: 'center', gap: 1, flex: 'none' }),
  frameRateLabel: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  // A collapsible group: the whole head is the button, its chevron turning as it opens.
  groupButton: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1,
    width: '100%',
    minHeight: '44px',
    paddingBlock: 1,
    paddingInline: 1,
    marginInline: -1,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    boxSizing: 'content-box',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  groupChevron: css.class({
    flex: 'none',
    width: '16px',
    height: '16px',
    marginTop: 0.25,
    color: 'fg-muted',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    '[aria-expanded="true"] > &': { transform: 'rotate(90deg)' },
  }),
  groupText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  // About's facts: a term column and its value, as the plugin sheet lists a plugin's (VS Code's About dialog in a row).
  facts: css.class({
    display: 'grid',
    gridTemplateColumns: 'max-content minmax(0, 1fr)',
    columnGap: 3,
    rowGap: 0.75,
    margin: 0,
    paddingBlock: 1.5,
    fontSize: 'md',
    // A term sits on its value's line, even where the value is a link with a phone's 44 px target (`commit`): without it
    // the term reads at the top of that box, a line above the words it names.
    '& dt': { color: 'fg-muted', alignSelf: 'center' },
    '& dd': { margin: 0, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' },
  }),
  // Two facts on one line (a commit and its time): both on the middle of it, and a phone keeps the 44 px target of the link.
  fact: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 0.5 }),
  commit: css.class({
    fontFamily: 'mono',
    fontSize: 'sm',
    color: 'accent',
    _hover: { textDecoration: 'underline' },
    phone: { display: 'inline-flex', alignItems: 'center', minHeight: 'tap' },
  }),
  // A view a state names, pressable in the sentence itself, so the words that name the next step are the step.
  // Underlined at rest, because a word inside a sentence is not a link otherwise; a phone's 44 px press area reaches over
  // the line without spacing it (the message list's tally link).
  panelOpener: css.class({
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'accent',
    font: 'inherit',
    textDecorationLine: 'underline',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
    _hover: { color: 'accent-ink' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '2px' },
    position: 'relative',
    phone: { '&::after': { content: '""', position: 'absolute', insetInline: '-4px', insetBlock: '-14px' } },
  }),
}

/**
 * Settings › General as DSH's General draws it: the web UI's own settings under topic headings, always open, each with
 * a name a person reads. A `web.*` setting no topic names lands under More, so a new one is never dropped.
 */
const generalTopics: ReadonlyArray<{
  readonly title: string
  readonly keys: ReadonlyArray<{ readonly key: string; readonly label: string; readonly unit?: string; readonly preview?: 'font-size' }>
}> = [
  {
    title: 'Basics',
    keys: [
      { key: 'web.settingsOpensIn', label: 'Open Settings in' },
      { key: 'web.maxTabs', label: 'Maximum open tabs' },
      { key: 'web.busyEnter', label: 'Enter while a turn runs' },
      { key: 'web.tintOwnMessages', label: 'Tint your messages' },
      { key: 'web.afterSend', label: 'After you send a message' },
      { key: 'web.forceStopAfter', label: 'Offer Force stop after', unit: 's' },
      { key: 'web.pageFreezeRecorder', label: 'Record page freezes' },
      { key: 'web.reloadOnUpdate', label: 'Reload onto a new build by itself' },
    ],
  },
  {
    title: 'Appearance',
    keys: [
      { key: 'web.theme', label: 'Appearance' },
      { key: 'web.fontSize', label: 'Font size', unit: 'px', preview: 'font-size' },
      { key: 'web.density', label: 'Density' },
      { key: 'web.newestAtBottom', label: 'Newest at the bottom' },
      { key: 'web.floatingPhoneLook', label: 'Floating phone look' },
    ],
  },
  {
    title: 'Transcript',
    keys: [
      { key: 'web.toolCalls', label: 'Finished turns' },
      { key: 'web.threadMarks', label: 'Marks beside a thread' },
      { key: 'web.threadMarksPlace', label: 'Where Your messages stands' },
    ],
  },
  {
    title: 'Layout',
    keys: [
      { key: 'web.regions', label: 'Page regions' },
      { key: 'web.statusChips', label: 'Status bar chips' },
      { key: 'web.documentWidth', label: 'Panel widths' },
      { key: 'web.subagentsShown', label: 'Subagents shown' },
      { key: 'web.subagentsMore', label: 'Subagents per Show more' },
    ],
  },
  { title: 'Phone', keys: [{ key: 'web.quickActions', label: 'Quick actions' }] },
]
const generalPlugin = 'web'

const themeModes = [
  { mode: 'light', label: 'Light', icon: iconMasks.sun },
  { mode: 'dark', label: 'Dark', icon: iconMasks.moon },
  { mode: 'system', label: 'System', icon: iconMasks.monitor },
] as const

const themeKey = 'web.theme'
const ThemeValue = Schema.Struct({
  mode: Schema.String,
  name: Schema.optionalKey(Schema.String),
  motion: Schema.optionalKey(Schema.Boolean),
  fps: Schema.optionalKey(FrameRate),
})
const themeModeOf = (value: Schema.Json): string =>
  Option.match(Schema.decodeUnknownOption(ThemeValue)(value), { onNone: () => 'system', onSome: theme => theme.mode })
const themeNameOf = (value: Schema.Json): string =>
  Option.match(Schema.decodeUnknownOption(ThemeValue)(value), { onNone: () => 'default', onSome: theme => theme.name ?? 'default' })

/** Motion is on unless saved as false (the page moves an animated theme then), so the switch shows on with nothing saved. */
const motionShown = (value: Schema.Json): Schema.Json =>
  Option.match(Schema.decodeUnknownOption(ThemeValue)(value), {
    onNone: () => value,
    onSome: theme => (theme.motion === undefined ? { ...theme, motion: true } : value),
  })

const motionOn = (value: Schema.Json): boolean =>
  Option.match(Schema.decodeUnknownOption(ThemeValue)(value), { onNone: () => true, onSome: theme => theme.motion !== false })

/** The saved frame cap as the select's value; `''` is Auto, each decoration at its own. */
const frameRateOf = (value: Schema.Json): string =>
  Option.match(Schema.decodeUnknownOption(ThemeValue)(value), { onNone: () => '', onSome: theme => (theme.fps === undefined ? '' : String(theme.fps)) })

const frameRateOptions = [{ value: '', label: 'Auto' }, ...FrameRate.literals.map(rate => ({ value: String(rate), label: `${rate} fps` }))]

/** `web.theme` as the form shows it once a choice lands on what it read: the value the page's theme command saves. */
const themeAfter = (
  model: ConfigModel,
  asked: { readonly mode?: string; readonly name?: string; readonly motion?: boolean; readonly fps?: typeof FrameRate.Type | null },
): Schema.Json => {
  const current = model.pending[themeKey] ?? model.settings.find(setting => setting.key === themeKey)?.value ?? null
  const read = Option.getOrElse(Schema.decodeUnknownOption(ThemeValue)(current), (): typeof ThemeValue.Type => ({ mode: 'system' }))
  const [mode, name, motion] = [asked.mode ?? read.mode, asked.name ?? read.name ?? 'default', asked.motion ?? read.motion]
  const fps = asked.fps === undefined ? read.fps : (asked.fps ?? undefined)
  const moving = motion === undefined ? { mode, name } : { mode, name, motion }
  return fps === undefined ? moving : { ...moving, fps }
}

/**
 * The `<id>.enabled` switches this page leaves out: a core plugin cannot be turned off, and a plugin that hosts the web
 * UI would pull the page out from under the person pressing it (owner r26 #6). `notre plugins disable <id>` still does.
 */
const lockedSwitches = (plugins: ReadonlyArray<PluginSettings>): ReadonlySet<string> =>
  new Set(plugins.flatMap(plugin => (plugin.core === true || plugin.hosts?.includes('web') === true ? [`${plugin.id}.enabled`] : [])))

const show = (value: Schema.Json) => (typeof value === 'string' ? value : JSON.stringify(value))

/**
 * A refused value's reason as the field's one sentence. The operation's tag, the hint naming a CLI command, the config
 * path it writes and the Schema trace under it serve the CLI and the MCP tool; a person reading the form gets the
 * reason, and nothing they cannot act on from here.
 */
const refusalSentence = (message: string): string => {
  const reason = (message.split(' — ')[0] ?? message).split('\n')[0] ?? message
  return reason
    .replace(/^[A-Za-z][\w.]*: /u, '')
    .replace(/^[\w.]+: /u, '')
    .replace(/^plugins\.builtin\.[\w.-]+\.config is invalid: /u, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

const layerWords = {
  default: 'Default',
  installation: 'Installation',
  profile: 'Profile',
  project: 'Project',
  thread: 'Thread',
  env: 'Environment',
} satisfies Record.ReadonlyRecord<EffectiveSetting['source'], string>

/** The strongest loaded layer that sets the value at `path` inside a setting, in a person's words. */
const layerOf = (setting: EffectiveSetting, path: ReadonlyArray<string>): string | undefined => {
  const layer = setting.layers.findLast(each => each.active && SettingShape.getIn(each.value, path) !== null)
  return layer === undefined ? undefined : layerWords[layer.source]
}

/** The words a shape's nested fields carry (their keys, titles and descriptions), so a search finds a setting by what is inside it. */
const nestedWords = (shape: Shape): ReadonlyArray<string> => {
  switch (shape.kind) {
    case 'object':
      return shape.fields.flatMap(field => [field.name, field.title, field.description, ...nestedWords(field.shape)])
    case 'nullable':
      return nestedWords(shape.inner)
    case 'list':
      return nestedWords(shape.item)
    case 'record':
      return nestedWords(shape.value)
    case 'union':
      return shape.variants.flatMap(variant => [variant.label, ...nestedWords(variant.shape)])
    default:
      return []
  }
}

const matches = (props: SettingsFormProps, setting: EffectiveSetting, info: SettingInfo | undefined) => {
  if (props.plugin !== '' && setting.plugin !== props.plugin) return false
  if (props.modifiedOnly && !setting.modified) return false
  if (props.omit?.includes(setting.key) === true) return false
  const nested = info === undefined || props.query === '' ? [] : nestedWords(shapeFor(info))
  const haystack = [settingLabel(setting.key), setting.key, setting.plugin, setting.description, ...nested].join(' ').toLowerCase()
  return props.query
    .toLowerCase()
    .split(/\s+/)
    .filter(word => word !== '')
    .every(word => haystack.includes(word))
}

const ConfigDef = Html.component({ name: 'Config', props: SettingsFormProps, model: ConfigModel, message: ConfigMessage, events: ConfigEvents })

// An explicit value equal to its default still overrides it. An inactive layer can mark a row modified without winning.
const sourceView = ConfigDef.fragment((h, setting: EffectiveSetting) => {
  const inherited = setting.source === 'default'
  const source = inherited
    ? setting.hasDefault
      ? 'Inherited · Default'
      : 'Not set'
    : `Override · Set in ${setting.source === 'env' ? 'environment' : setting.source}`
  const fallback =
    !inherited && setting.hasDefault && !setting.secret && setting.key !== 'web.theme'
      ? ` · default ${setting.default === '' ? '""' : show(setting.default)}`
      : ''
  return h.span
    .class(classes(styles.source, styles.sourced))
    .attr('data-setting-source', setting.key)
    .children(source, fallback, setting.apply === 'restart' ? ' · applies after a restart' : '')
})

/** A General row's extras: the name a person reads, a number's unit, and a sample of text the value sizes. */
interface RowOptions {
  readonly label?: string
  readonly unit?: string
  readonly preview?: 'font-size'
}

/** The size a font-size preview draws: the number being typed while it is one the setting takes, else the value. */
const previewSize = (root: Schema.Json, draft: string | undefined, shape: Shape): number => {
  const typed = draft === undefined ? Number.NaN : Number(draft)
  const inRange = (value: number) =>
    Number.isInteger(value) &&
    (shape.kind !== 'number' || ((shape.minimum === undefined || value >= shape.minimum) && (shape.maximum === undefined || value <= shape.maximum)))
  if (inRange(typed)) return typed
  return typeof root === 'number' ? root : 14
}

const rowView = ConfigDef.fragment((h, model: ConfigModel, info: SettingInfo, setting: EffectiveSetting, options: RowOptions = {}) => {
  const searching = h.props.query.trim() !== '' || h.props.modifiedOnly
  const shape = shapeFor(info)
  const schema = info.jsonSchema
  const label =
    options.label ??
    (shape.kind === 'record' && schema && typeof schema === 'object' && 'title' in schema && typeof schema.title === 'string' ? schema.title : undefined)
  return h.li
    .key(info.key)
    .class(styles.row)
    .attr('data-modified', setting.modified ? 'true' : 'false')
    .attr('data-key', info.key)
    .attr('data-shape', shape.kind === 'nullable' ? `nullable-${shape.inner.kind}` : shape.kind)
    .attr('data-wide', String(isWide(shape)))
    .children(
      h.div.class(styles.text).children(
        // A person reads the setting's name; its key stays in the tooltip and in the search.
        h.label
          .class(styles.label)
          .attr('for', fieldId(info.key))
          .attr('data-tip', info.key)
          .children(label ?? settingLabel(info.key)),
        // A setting drawn as cards (Page regions) carries its description in the card head, not as a paragraph beside it:
        // the arrange surface belongs with its rows (council round 1).
        info.description === '' || shape.kind === 'record'
          ? []
          : h.span
              .class(styles.description)
              .attr('data-setting-description', info.key)
              .children(...descriptionNodes(h, info.description)),
        sourceView(h, setting),
        setting.note === null ? [] : h.span.class(styles.source).attr('data-setting-note', info.key).children(setting.note),
        model.errors[info.key] === undefined
          ? []
          : h.span
              .class(inlineError)
              .attr('role', 'alert')
              .children(model.errors[info.key] ?? ''),
      ),
      h.div.class(styles.control).children(
        shapeControl({
          h,
          shape,
          root: model.pending[info.key] ?? setting.value,
          key: info.key,
          label: info.key,
          unit: options.unit,
          invalid: model.errors[info.key] !== undefined,
          // With no default of its own, an unset setting reads Default, and picking Default unsets it again.
          optional: !info.hasDefault,
          sourceOf: sourceOf(model),
          slotItemsOf: slot => model.slotItems[slot],
          pluginNameOf: plugin => model.pluginNames[plugin] ?? plugin,
          layerOf: path => layerOf(setting, path),
          // A search lists this setting for what matches in it: a long list of known choices opens to show them.
          searching,
          idOf: path => fieldId(info.key, path),
          draftOf: path => model.drafts[draftKey(info.key, path)],
          events: {
            edited: (path, text) => ConfigMessage.EditedAt({ key: info.key, path, text }),
            committed: (path, text) => ConfigMessage.CommittedAt({ key: info.key, path, text }),
            set: (path, value) => ConfigMessage.SetAt({ key: info.key, path, value }),
            unset: path => ConfigMessage.UnsetAt({ key: info.key, path }),
          },
        }),
        setting.modified && setting.source !== 'env'
          ? Button(h, { props: { type: 'button' }, onPress: ConfigMessage.Reset({ key: info.key }) })
              .attr('id', `reset-${fieldId(info.key)}`)
              .attr('aria-label', `Reset ${info.key} to default`)
              .class(classes(buttonClasses.secondarySm, styles.sourced))
              .children('Reset')
          : [],
      ),
      options.preview === undefined
        ? []
        : h.p
            .class(styles.preview)
            .attr('data-font-preview', info.key)
            .attr('aria-hidden', 'true')
            .style({ fontSize: `${previewSize(model.pending[info.key] ?? setting.value, model.drafts[draftKey(info.key, [])], shape)}px` })
            .children('Messages read at this size, in the thread and in the composer.'),
    )
})

/** Saving to (shared with Plugins): the file the next change writes, named before it is made. */
const targetView = ConfigDef.fragment((h, model: ConfigModel) =>
  SaveTargets.view(h, {
    id: 'config',
    saveTo: model.saveTo,
    profile: model.profile,
    draft: model.profileDraft,
    error: model.profileError,
    onPick: target => ConfigMessage.ChoseTarget({ target }),
    onDraft: name => ConfigMessage.ProfileDrafted({ name }),
    onCreate: ConfigMessage.CreateProfileAsked(),
  }),
)

/** Before a first answer the form knows no setting: it says what could not be read, and Retry reads again. */
const errorView = ConfigDef.fragment((h, model: ConfigModel) =>
  model.settings.length === 0
    ? h.div
        .attr('id', 'config-error')
        .children(PanelParts.failedRead(h, { title: 'Couldn’t read the settings. Nothing was changed.', reason: model.error, retry: ConfigMessage.Retried() }))
    : h.p.attr('id', 'config-error').class(inlineError).attr('role', 'alert').children(model.error),
)

/** The last save's one line, with Undo while it can still write back what it replaced (Linear's and Notion's undo toast). */
// An empty notice takes no slot in the column's gap: General's topics sit at the column's own rhythm.
const noticeView = ConfigDef.fragment((h, model: ConfigModel) =>
  model.notice === ''
    ? h.p.attr('id', 'config-notice').attr('hidden', '')
    : h.div
        .class(styles.notice)
        .attr('role', 'status')
        .children(
          h.p.attr('id', 'config-notice').class(settingsNote).children(model.notice),
          model.undo === null
            ? []
            : h.button
                .attr('type', 'button')
                .attr('id', 'config-undo')
                .attr('aria-label', `Undo the change to ${model.undo.key}`)
                .class(buttonClasses.ghostSm)
                .on('click', () => ConfigMessage.Undid())
                .children('Undo'),
        ),
)

/**
 * General's Appearance: Light, Dark and System as one compact segmented control, then the themes as a short list under
 * Still and Animated with the one the pointer is over drawn beside it at a size worth looking at, and Motion.
 *
 * Owner round 41: the fold named the chosen theme over a row with a chevron, and opening it drew five large cards to a
 * row with play icons; VS Code's theme quick pick and Raycast's appearance settings instead keep three schemes in one
 * control, list the themes small, and show one theme large (this list's pane is scoped, so looking costs no page repaint).
 */
const appearanceView = ConfigDef.fragment((h, model: ConfigModel, info: SettingInfo, setting: EffectiveSetting) => {
  const root = model.pending[info.key] ?? setting.value
  const chosen = themeModeOf(root)
  const shape = shapeFor(info)
  const motionShape = shape.kind === 'object' ? shape.fields.find(field => field.name === 'motion')?.shape : undefined
  const fpsShape = shape.kind === 'object' ? shape.fields.find(field => field.name === 'fps')?.shape : undefined
  const chosenName = themeNameOf(root)
  // The search narrows the list, and with it what the pane may preview: a theme the search kept out cannot be hovered.
  const shown = ThemePicker.matching(model.themes, model.themeQuery)
  const groups = ThemePicker.groups(shown)
  const preview = ThemePicker.previewed(shown, model.hovered, chosenName)
  // A picked theme no plugin draws paints the default: say so, and offer the switch when the Themes plugin is what is off.
  const missing = !model.themes.some(card => card.id === chosenName)
  const themesOff = model.settings.some(each => each.key === 'themes.enabled' && each.value === false)
  return h.li
    .key(info.key)
    .class(styles.topic)
    .attr('data-key', info.key)
    .attr('data-modified', String(setting.modified))
    .children(
      sourceView(h, setting),
      h.div
        .class(styles.mode)
        .attr('id', fieldId(info.key, ['mode']))
        .children(
          PanelParts.segmented(h, {
            label: 'Appearance',
            value: chosen,
            options: themeModes.map(entry => ({ value: entry.mode, label: entry.label, icon: entry.icon })),
            marker: 'data-theme-mode',
            choice: true,
            onPick: mode => ConfigMessage.ChoseTheme({ mode }),
          }),
        ),
      missing
        ? h.div
            .class(styles.offRow)
            .attr('id', 'config-theme-missing')
            .attr('role', 'status')
            .children(
              h.span
                .class(styles.source)
                .children(
                  themesOff
                    ? `${chosenName} needs the Themes plugin, which is off: the default theme paints instead.`
                    : `No plugin draws ${chosenName} any more: the default theme paints instead. Pick another theme below.`,
                ),
              themesOff
                ? h.button
                    .attr('type', 'button')
                    .attr('id', 'config-enable-theme-plugin')
                    .class(buttonClasses.secondarySm)
                    .attr('aria-label', 'Enable Themes')
                    .on('click', () => ConfigMessage.SetAt({ key: 'themes.enabled', path: [], value: true }))
                    .children('Enable')
                : [],
            )
        : [],
      h.div
        .class(styles.picker)
        .attr('id', fieldId(info.key, ['name']))
        .children(
          h.div.class(styles.themeList).children(
            // A search once the list holds more themes than one glance takes (VS Code's theme picker, Raycast's store).
            ThemePicker.searchable(model.themes)
              ? h.div
                  .class(styles.themeSearch)
                  .attr('role', 'search')
                  .children(
                    h.span.class(classes(iconMasks.search, styles.themeSearchIcon)).attr('aria-hidden', 'true'),
                    h.input
                      .attr('type', 'text')
                      .attr('id', 'config-theme-search')
                      .attr('aria-label', 'Search themes')
                      .attr('placeholder', 'Search themes…')
                      .class(styles.themeSearchInput)
                      .value(model.themeQuery)
                      .on('input', ({ value }) => ConfigMessage.SearchedThemes({ text: value })),
                  )
              : [],
            groups.length === 0 ? h.p.class(styles.themeEmpty).children(`No theme matches “${model.themeQuery}”.`) : [],
            groups.map(group =>
              h.div
                .key(group.id)
                .class(classes(styles.themeGroup, ThemeCardView.frame))
                .attr('data-theme-group', group.id)
                .children(
                  h.p.class(styles.themeGroupTitle).attr('aria-hidden', 'true').children(group.title),
                  h.div
                    .class(ThemeCardView.grid)
                    .style(ThemeCardView.columns(group.cards.length))
                    .attr('role', 'radiogroup')
                    .attr('aria-label', group.title)
                    .children(
                      group.cards.map(card =>
                        ThemeCardView.card(h, {
                          card,
                          chosen: chosenName === card.id,
                          onPick: ConfigMessage.ChoseTheme({ name: card.id }),
                          onHover: name => ConfigMessage.HoveredTheme({ name }),
                        }),
                      ),
                    ),
                ),
            ),
          ),
          preview === null ? [] : ThemeCardView.pane(h, { card: preview }),
        ),
      motionShape === undefined
        ? []
        : h.div.class(styles.row).children(
            h.div.class(styles.text).children(
              h.label
                .class(styles.label)
                .attr('for', fieldId(info.key, ['motion']))
                .children('Motion'),
            ),
            h.div.class(styles.control).children(
              h.div.class(styles.motionLine).children(
                shapeControl({
                  h,
                  shape: motionShape,
                  root: motionShown(root),
                  path: ['motion'],
                  key: info.key,
                  label: `${info.key} motion`,
                  invalid: model.errors[info.key] !== undefined,
                  idOf: path => fieldId(info.key, path),
                  draftOf: path => model.drafts[draftKey(info.key, path)],
                  events: {
                    edited: (path, text) => ConfigMessage.EditedAt({ key: info.key, path, text }),
                    committed: (path, text) => ConfigMessage.CommittedAt({ key: info.key, path, text }),
                    set: (_path, value) => ConfigMessage.ChoseTheme({ motion: value === true }),
                    unset: () => ConfigMessage.ChoseTheme({ motion: false }),
                  },
                }),
                // The cap tunes the switch beside it, so it shows only while motion is on (macOS's Reduce motion keeps its
                // options together): a compact select, Auto first, never a segmented row that wraps (owner round 40).
                fpsShape === undefined || !motionOn(root)
                  ? []
                  : h.span.class(styles.frameRate).children(
                      h.span.class(styles.frameRateLabel).attr('aria-hidden', 'true').children('Frame rate'),
                      SelectField(h, {
                        key: fieldId(info.key, ['fps']),
                        props: { id: fieldId(info.key, ['fps']), label: 'Frame rate', value: frameRateOf(root), options: frameRateOptions },
                        onEmit: event => ConfigMessage.ChoseTheme({ fps: Option.getOrNull(decodeFrameRate(event.value)) }),
                      }),
                    ),
              ),
            ),
          ),
      model.errors[info.key] === undefined
        ? []
        : h.span
            .class(inlineError)
            .attr('role', 'alert')
            .children(model.errors[info.key] ?? ''),
    )
})

/** The newest revision this installation fetched but does not run: one to fetch, else one an update left for its restart. */
const latestRevision = (latest: UpdateStatus): IncomingRevision | null => latest.incoming[0] ?? latest.notRunning[0] ?? null

/**
 * One plain state for About, in Update NOTREcode's words: the words before the view it names and the words after it. A
 * read that did not answer, a remote nobody fetched and an install that runs from no checkout each say so instead of
 * reading as up to date.
 */
interface AboutState {
  readonly before: string
  /** `null` when the state names no view: nothing in it is pressable. */
  readonly after: string | null
}

/** What About says now, and the view it names when the state has a step. */
const aboutState = (latest: UpdateStatus | null): AboutState => {
  /** A state that names no view: nothing in it is a step. */
  const flat = (words: string) => ({ before: words, after: null })
  if (latest === null) return { before: 'Not checked yet: ', after: ' reads the checkout this installation runs from' }
  // A release binary, npm or nix install has no checkout: that reason already names what updates it instead.
  if (latest.unavailable !== null) return flat(latest.checkout === null ? latest.unavailable : `Not checked yet. ${latest.unavailable}`)
  const checkout = latest.checkout
  if (checkout === null) return flat('No checkout to update')
  if (latest.behind > 0) {
    const revisions = TextKit.plural({ count: latest.behind, one: 'new revision' })
    return latest.canApply
      ? { before: `${revisions} for NOTREcode: review in `, after: ', then Update…' }
      : { before: `${revisions} for NOTREcode: `, after: ' names what holds it back' }
  }
  // An update moved the checkout, and the server keeps the code it started with until a restart runs the new one.
  if (latest.restart > 0)
    return {
      before: `${TextKit.plural({ count: latest.restart, one: 'revision' })} in the checkout this server does not run yet: Restart server in `,
      after: '',
    }
  return flat(`Up to date with ${checkout.remote}/${checkout.branch}`)
}

/** About's one plain state; the view it names is the step, pressable in the sentence (`#config-version-next`). */
const aboutStateView = ConfigDef.fragment((h, latest: UpdateStatus | null) => {
  const state = aboutState(latest)
  if (state.after === null) return state.before
  return [
    state.before,
    h.button
      .attr('type', 'button')
      .attr('id', 'config-version-next')
      .class(styles.panelOpener)
      .on('click', () => ConfigMessage.OpenedUpdate())
      .children('Update NOTREcode'),
    state.after,
  ]
})

/** The latest release's commit and time beside the installed ones: its page when the remote names one, its id alone else. */
const latestReleaseView = ConfigDef.fragment((h, latest: UpdateStatus) => {
  const revision = latestRevision(latest)
  if (revision === null) return []
  const repository = latest.checkout?.repositoryUrl ?? null
  // The installed commit above reads 12 characters: both do, so the two are read the same way.
  const short = revision.commit.slice(0, 12)
  return [
    h.dt.children('Latest fetched'),
    h.dd
      .class(styles.fact)
      .children(
        repository === null
          ? h.span.attr('id', 'config-version-latest').class(styles.commit).children(short)
          : h.a
              .attr('id', 'config-version-latest')
              .attr('href', `${repository}/commit/${revision.commit}`)
              .attr('target', '_blank')
              .attr('rel', 'noreferrer noopener')
              .class(styles.commit)
              .children(short),
        h.span.attr('id', 'config-version-latest-when').class(styles.source).children(PluginVersions.whenText(revision.at)),
      ),
  ]
})

/**
 * General's About: which notrecode this is, from `installation.version`, then the latest release it does not run, from
 * `installation.updates` — the two operations the CLI and agents ask, so the page reads no service of its own and touches
 * no network (that answer never fetches: only a person's Check for updates does). A commit links to its GitHub page and a
 * time reads as every other time in Settings; one plain state under them says up to date, the one next step, or that
 * nobody checked yet — what nobody could tell reads as unknown, never as current (golden rule 19).
 */
const aboutView = ConfigDef.fragment((h, version: InstallationVersion, latest: UpdateStatus | null) =>
  h.section
    .key('general-about')
    .class(styles.topic)
    .attr('data-general-topic', 'About')
    .attr('aria-labelledby', 'general-about')
    .children(
      h.h3.class(styles.topicTitle).attr('id', 'general-about').children('About'),
      h.dl
        .class(styles.facts)
        .attr('id', 'config-version')
        .children(
          h.dt.children('Version'),
          h.dd.attr('data-version', version.version).children(`NOTREcode ${version.version}`),
          h.dt.children('Commit'),
          h.dd.children(
            version.commit === null || version.commitUrl === null
              ? h.span.class(styles.source).children('Unknown')
              : h.a
                  .attr('id', 'config-version-commit')
                  .attr('href', version.commitUrl)
                  .attr('target', '_blank')
                  .attr('rel', 'noreferrer')
                  .class(styles.commit)
                  .children(version.commit.slice(0, 12)),
          ),
          h.dt.children('Released'),
          h.dd
            .attr('id', 'config-version-released')
            .children(version.releasedAt === null ? 'Unknown' : PluginVersions.whenText(Date.parse(version.releasedAt))),
          latest === null ? [] : latestReleaseView(h, latest),
        ),
      h.p.class(settingsNote).attr('id', 'config-version-state').children(aboutStateView(h, latest)),
    ),
)

/** General's topics: the web UI's settings under DSH's headings, every row shown. */
const generalView = ConfigDef.fragment((h, model: ConfigModel, byKey: ReadonlyMap<string, SettingInfo>) => {
  const settingOf = new Map(model.settings.map(setting => [setting.key, setting] as const))
  const named = new Set(generalTopics.flatMap(topic => topic.keys.map(entry => entry.key)))
  const locked = lockedSwitches(model.plugins)
  const more = model.settings
    .filter(setting => setting.plugin === generalPlugin && !named.has(setting.key) && !locked.has(setting.key))
    .map(setting => ({ key: setting.key, label: settingLabel(setting.key) }))
  const topics = more.length === 0 ? generalTopics : [...generalTopics, { title: 'More', keys: more }]
  return topics.flatMap(topic => {
    const rows = topic.keys.flatMap(entry => {
      const info = byKey.get(entry.key)
      const setting = settingOf.get(entry.key)
      if (info === undefined || setting === undefined) return []
      return [entry.key === 'web.theme' ? appearanceView(h, model, info, setting) : rowView(h, model, info, setting, entry)]
    })
    if (rows.length === 0) return []
    const id = `general-${topic.title.toLowerCase()}`
    return [
      h.section
        .key(id)
        .class(styles.topic)
        .attr('data-general-topic', topic.title)
        .attr('aria-labelledby', id)
        .children(h.h3.class(styles.topicTitle).attr('id', id).children(topic.title), h.ul.class(styles.list).children(rows)),
    ]
  })
})

export const ConfigNoDeps = ConfigDef.make({
  init: $ =>
    $.set({
      plugins: [],
      outside: [],
      version: null,
      latest: null,
      sources: {},
      slotItems: {},
      pluginNames: {},
      settings: [],
      themes: ThemeCards.of([]),
      hovered: null,
      themeQuery: '',
      expanded: [],
      drafts: {},
      errors: {},
      pending: {},
      saving: [],
      notice: '',
      undo: null,
      error: '',
      reads: 0,
      registry: 0,
      saveTo: 'auto',
      profile: null,
      profileOffered: false,
      profileDraft: null,
      profileError: '',
    }),
  update: {
    ChoseTarget: ($, { target }) => $.evolve({ saveTo: target }),
    ProfileDrafted: ($, { name }) => $.evolve({ profileOffered: true, profileDraft: name, profileError: '' }),
    CreateProfileAsked: $ =>
      $.model.profileDraft === null || $.model.profileDraft.trim() === ''
        ? $
        : $.run(CreateProfile.make({ name: $.model.profileDraft.trim(), from: $.model.profile })),
    ProfileCreated: ($, { error }) =>
      error === '' ? $.evolve({ profileDraft: null, profileError: '', saveTo: 'auto', reads: $.model.reads + 1 }) : $.evolve({ profileError: error }),
    Loaded: ($, { plugins, settings, themes, version, latest, profile, slotItems, pluginNames }) => {
      // A plugin the registry does not list keeps the rows `plugins.info` gave it; one asked for is read once.
      const listed = new Set(plugins.map(plugin => plugin.id))
      const outside = $.model.outside.filter(id => !listed.has(id))
      const asked = $.props.plugin
      // A declared source is read once per form; until it answers its lists stay free text.
      const unasked = unaskedSources(plugins, $.model.sources)
      const next = $.evolve({
        plugins: [...plugins, ...$.model.plugins.filter(plugin => outside.includes(plugin.id))],
        outside,
        sources: { ...$.model.sources, ...Object.fromEntries([...unasked.keys()].map(key => [key, null])) },
        version: version ?? $.model.version,
        latest: latest ?? $.model.latest,
        profile: profile === undefined ? $.model.profile : profile,
        settings: [...settings, ...$.model.settings.filter(setting => outside.includes(setting.plugin))],
        themes,
        slotItems: slotItems ?? {},
        pluginNames: pluginNames ?? {},
        error: '',
        // The theme the page painted stays shown until a read has it: a read that left before its save is not the answer.
        pending: Record.filter(
          $.model.pending,
          (value, key) =>
            $.model.errors[key] !== undefined ||
            // A read that comes back before the save (both wait out a lost connection) still has the old value.
            $.model.saving.includes(key) ||
            // An outside plugin's edit stays shown until `plugins.info` reads it back.
            outside.some(id => key.startsWith(`${id}.`)) ||
            (key === themeKey && JSON.stringify(value) !== JSON.stringify(settings.find(setting => setting.key === key)?.value ?? null)),
        ),
      })
      const reads = [...unasked.values()].map(source => LoadSource.make({ source }))
      return next.run(...(asked === '' || listed.has(asked) || outside.includes(asked) ? reads : [...reads, LoadOutside.make({ id: asked })]))
    },
    LoadedSource: ($, { key, items }) => $.evolve({ sources: { ...$.model.sources, [key]: items } }),
    LoadedOutside: ($, { plugin, settings }) =>
      $.model.plugins.some(entry => entry.id === plugin.id && !$.model.outside.includes(plugin.id))
        ? $
        : $.evolve({
            plugins: [...$.model.plugins.filter(entry => entry.id !== plugin.id), plugin],
            outside: [...$.model.outside.filter(id => id !== plugin.id), plugin.id],
            settings: [...$.model.settings.filter(setting => setting.plugin !== plugin.id), ...settings],
            // An edit whose save is still on its way is not in what was read.
            pending: Record.filter($.model.pending, (_, key) => $.model.errors[key] !== undefined || $.model.saving.includes(key)),
          }),
    ToggledGroup: ($, { plugin }) =>
      $.evolve({
        expanded: $.model.expanded.includes(plugin) ? $.model.expanded.filter(id => id !== plugin) : [...$.model.expanded, plugin],
      }),
    Drafted: ($, { key, value }) => $.evolve({ drafts: { ...$.model.drafts, [key]: value } }),
    Committed: ($, { key, value }) => step($, commitAt($.model, key, [], value)),
    EditedAt: ($, { key, path, text }) => $.evolve({ drafts: { ...$.model.drafts, [draftKey(key, path)]: text } }),
    CommittedAt: ($, { key, path, text }) => step($, commitAt($.model, key, path, text)),
    SetAt: ($, { key, path, value }) => step($, setAt($.model, key, path, value)),
    // A whole setting's Default is its Reset: the value leaves the config file.
    UnsetAt: ($, { key, path }) => (path.length === 0 ? reset($, key) : step($, unsetAt($.model, key, path))),
    Reset: ($, { key }) => reset($, key),
    Undid: $ => {
      const undo = $.model.undo
      if (undo === null) return $
      return $.evolve({
        undo: null,
        pending: undo.value === undefined ? withoutKey($.model.pending, undo.key) : { ...$.model.pending, [undo.key]: undo.value },
        saving: savingWith($.model, undo.key),
        errors: withoutKey($.model.errors, undo.key),
      }).run(writeOf($.model, undo.key, undo.value))
    },
    Saved: ($, { key, notice }) =>
      $.evolve({
        notice,
        saving: savingWithout($.model.saving, key),
        drafts: withoutPrefix(withoutKey($.model.drafts, key), `${key}::`),
        errors: withoutKey($.model.errors, key),
        reads: $.model.reads + 1,
      }).run(...$.model.outside.map(id => LoadOutside.make({ id }))),
    Refused: ($, { key, message }) =>
      // A value that was not saved cannot sit under the notice of one that was: the form keeps only what is still true.
      $.evolve({ notice: '', undo: null, saving: savingWithout($.model.saving, key), errors: { ...$.model.errors, [key]: refusalSentence(message) } }),
    RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
    // Shown as chosen at once; the page's theme command paints it and saves it, and the next read confirms it.
    ChoseTheme: ($, { _tag, ...asked }) =>
      $.evolve({ pending: { ...$.model.pending, [themeKey]: themeAfter($.model, asked) } }).emit(ConfigEvents.ThemeChose(asked)),
    // The panel that moves this installation (`plugin-manager`'s Update NOTREcode, the kind its status chip opens too):
    // a plugin imports another only through contracts, so the kind is named here as the chip names it.
    OpenedUpdate: $ => $.emit(ConfigEvents.OpenedPanel({ kind: 'notrecode-update', params: {} })),
    // The pane beside the list alone follows the pointer: the page keeps the theme it has until a card is picked.
    HoveredTheme: ($, { name }) => $.evolve({ hovered: name }),
    SearchedThemes: ($, { text }) => $.evolve({ themeQuery: text, hovered: null }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Retried: $ => $.evolve({ error: '', reads: $.model.reads + 1 }),
  },
  subscriptions: ({ model }) => [
    Subscription.make('config', [model.reads] as const, configRead),
    Subscription.make('registry', registryVersions.pipe(Stream.map(version => ConfigMessage.RegistryChanged({ version })))),
  ],
  view: (h, model) => {
    const props = h.props
    const locked = lockedSwitches(model.plugins)
    const byKey = new Map(model.plugins.flatMap(plugin => plugin.settings).map(info => [info.key, info] as const))
    // Settings › Code: the listed keys, in order, as the same rows every settings form draws. A key no loaded plugin has
    // or whose plugin is off is left out, so the section stays useful with a plugin turned off (degraded, not broken).
    if (props.keys !== undefined) {
      const off = (plugin: string) => model.settings.some(setting => setting.key === `${plugin}.enabled` && setting.value === false)
      const rows = codeSettingKeysShown(
        props.keys,
        model.settings.map(setting => ({ key: setting.key, off: off(setting.plugin) })),
      ).flatMap(key => {
        const setting = model.settings.find(entry => entry.key === key)
        const info = byKey.get(key)
        return setting === undefined || info === undefined || !matches(props, setting, info) ? [] : [rowView(h, model, info, setting)]
      })
      return h.section
        .attr('id', 'config-code')
        .attr('data-config-plugin', 'code')
        .class(settingsPanel)
        .children(
          targetView(h, model),
          noticeView(h, model),
          rows.length === 0
            ? h.p.attr('id', 'config-code-empty').class(settingsNote).children('No setting applies here yet.')
            : h.ul.class(styles.list).children(rows),
          model.error === '' ? [] : errorView(h, model),
        )
    }
    const visible = model.settings.filter(setting => !locked.has(setting.key) && matches(props, setting, byKey.get(setting.key)))
    const groups = model.plugins
      .map(plugin => ({ plugin, rows: visible.filter(setting => setting.plugin === plugin.id) }))
      .filter(group => group.rows.length > 0)
    const rows = (group: (typeof groups)[number]) =>
      h.ul.class(styles.list).children(
        group.rows.flatMap(setting => {
          const info = byKey.get(setting.key)
          return info === undefined ? [] : [rowView(h, model, info, setting)]
        }),
      )
    // One plugin's form sits under its section's own title: its rows, with no group head, count or export.
    if (props.plugin !== '')
      return h.section
        .attr('id', `config-${props.plugin}`)
        .attr('data-config-plugin', props.plugin)
        .class(settingsPanel)
        .children(targetView(h, model), noticeView(h, model), groups.map(rows), model.error === '' ? [] : errorView(h, model))
    const searching = props.query !== '' || props.modifiedOnly
    // Nothing read yet: the form waits, and says so where its rows will be (a reload paints Saving to in place).
    const reading = model.settings.length === 0 && model.error === ''
    // General opens on the web UI's own settings; every plugin's follow under one heading, each group folded.
    const grouped = searching ? groups : groups.filter(group => group.plugin.id !== generalPlugin)
    return h.section
      .attr('id', 'config')
      .class(settingsPanel)
      .children(
        // A count, never a wait line: the row above the target must hold the same room once read as while reading, or the
        // target lands 45 px low on the first frame and jumps up when the settings arrive (`#config-wait` says what the
        // form waits for, under the target, where nothing above it moves).
        h.p
          .attr('id', 'config-count')
          .class(settingsNote)
          .attr('aria-live', 'polite')
          .attr('aria-busy', String(reading))
          // General names no count once read (DSH's General); the search results say how many matched.
          .attr('hidden', reading || (model.settings.length > 0 && !searching) ? '' : undefined)
          .children(searching && model.settings.length > 0 ? `${visible.length} of ${model.settings.length} settings` : ''),
        // The target first, as VS Code's User / Workspace row sits under its search (council rounds 1 and 2).
        targetView(h, model),
        reading ? h.p.attr('id', 'config-wait').class(settingsNote).attr('role', 'status').children('Reading settings…') : [],
        searching ? [] : generalView(h, model, byKey),
        searching || grouped.length === 0 ? [] : h.h3.class(styles.topicTitle).attr('id', 'config-every').children('Plugins and server'),
        noticeView(h, model),
        grouped.map(group => {
          // A plugin that is off (VS Code's disabled extension in a settings search): its name, Off and Enable, its
          // settings folded until asked for, since none of them applies while it is off.
          const off = model.settings.some(setting => setting.key === `${group.plugin.id}.enabled` && setting.value === false)
          const folds = !searching || off
          // A group draws its rows once somebody opens it, or while a search or the Modified switch asks for what matches.
          const open = (searching && !off) || model.expanded.includes(group.plugin.id)
          const head = h.div.class(styles.groupText).children(
            h.div.class(styles.groupHeadRow).children(
              h.span
                .class(styles.groupTitle)
                .attr('id', `config-group-${group.plugin.id}-title`)
                .children(group.plugin.title ?? group.plugin.id),
              h.span
                .class(styles.groupCount)
                .attr('id', `config-group-${group.plugin.id}-count`)
                .children(TextKit.plural({ count: group.rows.length, one: 'setting' })),
            ),
            group.plugin.description === ''
              ? []
              : h.span
                  .class(styles.groupDescription)
                  .attr('data-tip', group.plugin.description)
                  .children(...descriptionNodes(h, group.plugin.description)),
          )
          return h.section
            .key(group.plugin.id)
            .class(styles.group)
            .attr('data-plugin', group.plugin.id)
            .children(
              // A search shows every match open, so there is nothing to fold; otherwise the whole head is the toggle.
              !folds
                ? h.h3.class(styles.groupHead).children(head)
                : h.h3.class(styles.groupHead).children(
                    h.button
                      .attr('type', 'button')
                      .attr('id', `config-group-${group.plugin.id}`)
                      .attr('aria-expanded', String(open))
                      // The press shows the rows, so the count beside the title is part of what it is called.
                      .attr('aria-labelledby', `config-group-${group.plugin.id}-title config-group-${group.plugin.id}-count`)
                      .class(styles.groupButton)
                      .on('click', () => ConfigMessage.ToggledGroup({ plugin: group.plugin.id }))
                      .children(h.span.class(classes(iconMasks.chevron, styles.groupChevron)).attr('aria-hidden', 'true'), head),
                  ),
              searching && off
                ? h.div.class(styles.offRow).children(
                    h.span.class(styles.source).attr('data-plugin-off', group.plugin.id).children('Off'),
                    h.button
                      .attr('type', 'button')
                      .attr('id', `config-enable-${group.plugin.id}`)
                      .class(buttonClasses.secondarySm)
                      .attr('aria-label', `Enable ${group.plugin.title ?? group.plugin.id}`)
                      .on('click', () => ConfigMessage.SetAt({ key: `${group.plugin.id}.enabled`, path: [], value: true }))
                      .children('Enable'),
                  )
                : [],
              open ? rows(group) : [],
            )
        }),
        groups.length === 0 && model.settings.length > 0
          ? h.p
              .attr('id', 'config-empty')
              .class(settingsNote)
              .children(props.modifiedOnly && props.query.trim() === '' ? 'Nothing differs from the defaults.' : 'No setting matches.')
          : [],
        // Which notrecode this is reads last, out of the settings' way (council round 2).
        searching || model.version === null ? [] : aboutView(h, model.version, model.latest),
        model.error === '' ? h.p.attr('id', 'config-error') : errorView(h, model),
      )
  },
})

/** Settings › General on Effect UI: its Commands read and write through the page's connection, provided by the island at mount. */
export const Config = ConfigNoDeps.pipe(
  Component.provide([SetConfigValue.layer, UnsetConfigValue.layer, LoadOutside.layer, ConfigureOutside.layer, LoadSource.layer, CreateProfile.layer]),
)
