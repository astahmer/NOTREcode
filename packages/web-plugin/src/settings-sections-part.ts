import { Command, Component, UiSchema, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Effect, Schema } from 'effect'
import type { LayoutAction } from '@notrecode/runtime-contracts/layout'
import type { SettingsNav } from '@notrecode/runtime-contracts/settings-category'
import { iconMasks, isMask } from './icons.ts'
import type { PageRegistry } from './page-registry.ts'
import type { PaletteCommand } from './palette-command.ts'
import { pageSettingsUrl } from './page-settings-url.ts'
import { SettingsGroups, type SettingsIndex, type SettingsSection } from './settings-groups.ts'
import { SettingsOrigin } from './settings-origin.ts'

/**
 * The shell's Settings part, held through a page seam: its Model and Messages, the list of sections and the facade the
 * shell reads (`SettingsSectionsPart`). The plugin that owns the part provides its `init`, `update`, `view` and
 * `focusSearch` through `pageSettingsPart`; the shell keeps no import of that plugin, so the part can live in
 * `plugins/config` (A24 seam 4). Before a part is provided, Settings shows the shell's own sections and takes no filter.
 */

export const SettingsSectionsModel = Schema.Struct({
  /** Searches section words and every setting's key and description (`configQ`). */
  query: Schema.String,
  /** Only what differs from the defaults (`configOnly`). */
  modified: Schema.Boolean,
  origin: SettingsOrigin,
  /** The section the arrows moved to (`''` follows the shown one): the roving tabindex and the Enter target. */
  focused: Schema.String,
  /** A phone pushed past the list into the shown section's panel; a wide screen always draws both. */
  pushed: Schema.Boolean,
  /**
   * The section the list last showed, and the plugin whose views its `Open …` row offers, as the list's own draws keep
   * them (`SettingsSectionsFacts.asked`, run by the island at each draw): kept across a search, so a search shows the last
   * section's row. `''` before any section showed.
   */
  shown: Schema.Struct({ section: Schema.String, plugin: Schema.String }),
  /**
   * A section picked from the narrowed list whose settings the search results do not draw (an island such as Phone
   * lock): shown in place of the results, with the query kept in the box. `''` while the results show; a new filter
   * clears it.
   */
  picked: Schema.String,
})
export type SettingsSectionsModel = typeof SettingsSectionsModel.Type

export const SettingsSectionsMessage = UiSchema.TaggedEnum({
  Filtered: { value: Schema.String },
  ToggledModified: {},
  ChoseOrigin: { origin: SettingsOrigin },
  /** The address bar moved (Back or Forward): these filters are the ones it names now. */
  UrlState: { query: Schema.String, modified: Schema.Boolean, origin: SettingsOrigin },
  Focused: { value: Schema.String },
  /**
   * `url`: a request the link carries for the section's own URL state (`p.<plugin>.<field>`), written before the section
   * reads it, as `page.plugins.disable` asks Settings › Plugins to turn one plugin off through its impact dialog.
   */
  /** `own`: the search results draw none of the section's settings, so the section itself shows over them. */
  Opened: {
    value: Schema.String,
    push: Schema.Boolean,
    url: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
    own: Schema.optionalKey(Schema.Boolean),
  },
  Back: {},
  FocusSet: {},
  /** The section's `Open …` row: the view it names opens in the layout (`r85 forms`, item 5). */
  OpenedView: {
    kind: Schema.String,
    params: Schema.Record(Schema.String, Schema.Json),
    section: Schema.String,
    background: Schema.optionalKey(Schema.Boolean),
  },
})
export type SettingsSectionsMessage = typeof SettingsSectionsMessage.Type

/** The registry a Settings part reads: the Settings sections plugins registered and the panel kinds. */
export type SettingsSectionsRegistry = Pick<PageRegistry, 'settingsSections' | 'kinds'>

/** One step of the part's update: its next Model, the Commands to run and the section a person opened. */
export interface SettingsSectionsStep {
  readonly model: SettingsSectionsModel
  readonly commands: ReadonlyArray<Command.Command<SettingsSectionsMessage | LayoutAction | Component.Noop>>
  /** The section whose panel the user opened: the shell shows it. */
  readonly selected?: string
}

/** The left rail: its folders and every view on it (a kept section among them). */
interface SettingsRail {
  readonly folders: ReadonlyArray<{ readonly id: string; readonly name: string }>
  /** Each view on the left rail: its kind, the section a `settings-section` panel shows, and the folder holding it. */
  readonly kept: ReadonlyArray<{ readonly kind: string; readonly section: string; readonly panel: string; readonly folder: string }>
}

/** What the shell hands the part's view: the Model it draws and the shell's own pieces around it. */
export interface SettingsSectionsInputs<M, R> {
  readonly selected: string
  readonly phone: boolean
  readonly registry: SettingsSectionsRegistry
  readonly index: SettingsIndex
  /** The panel instance drawing this (the Settings tab's id, `''` for the dialog): it keys one list per instance. */
  readonly panel: string
  /** The enabled plugins, once `plugins.list` answered. */
  readonly enabled: ReadonlyArray<string> | undefined
  /** False while the plugins' sections are on their way: the list draws once, with them, instead of moving as they arrive. */
  readonly listReady: boolean
  /** The shown section's panel. */
  readonly draw: (value: string) => View.Content<M, R>
  /** One plugin's settings as a form (`''`: every plugin's), under the search and the Modified filter. */
  readonly form: (input: {
    readonly plugin: string
    readonly query: string
    readonly modified: boolean
    /** Setting keys the shown section draws itself (`SettingsSection.draws`). */
    readonly omit?: ReadonlyArray<string>
  }) => View.Content<M, R>
  /** The left rail: its folders and every view on it (a kept section among them). */
  readonly rail: SettingsRail
  readonly wrap: (message: SettingsSectionsMessage) => M
  /** Runs one of the page's typed commands (`page.rail.*`): a ⋯ menu's choice. */
  readonly run: (command: PaletteCommand) => M
  /** The layout's own messages, as `page.layout.open` and `page.layout.close` send them. */
  readonly layout: (message: LayoutAction) => M
  /** Each plugin's name, by id: the sections' `Open …` rows name their plugin's views with it. */
  readonly pluginTitle?: ((plugin: string) => string | undefined) | undefined
  /**
   * What Settings draws around a section (`web.settingsChrome`): `full` (the default) its big heading, search and
   * Modified; `crumb` one line naming Settings and the section with Restore defaults and close, the search in the list,
   * and on a phone an icon list beside the section instead of a list a person pushes past.
   */
  readonly chrome?: 'full' | 'crumb' | undefined
  /** The list arranged by hand (`web.settingsNav`); empty or absent: the built-in headings. */
  readonly nav?: SettingsNav | undefined
  /** The crumb's close: the dialog closes, or the Settings tab. */
  readonly close?: M | undefined
}

/** What the plugin owning the Settings part provides to the shell. */
export interface SettingsSectionsPartShape {
  readonly init: () => SettingsSectionsModel
  readonly update: (model: SettingsSectionsModel, message: SettingsSectionsMessage) => SettingsSectionsStep
  readonly view: <M, R>(h: Html.H<M>, model: SettingsSectionsModel, inputs: SettingsSectionsInputs<M, R>) => View.Content<M, R>
  readonly focusSearch: (args: {}) => Command.Command<Component.Noop>
}

const maskOf = (name: string | undefined, fallback: string) => (name !== undefined && isMask(name) ? iconMasks[name] : fallback)

/** The shell's own sections, with the plugin whose settings each covers; always listed, and found by the palette. */
export const shellSections: ReadonlyArray<SettingsSection> = [
  {
    value: 'general',
    label: 'General',
    group: 'harness',
    category: 'general',
    plugin: 'web',
    icon: iconMasks.settings,
    keywords: 'all settings preferences options theme export import share',
    description: 'Settings for NOTREcode, your models and your plugins.',
  },
]

/**
 * Every section Settings can list now: the shell's own and each plugin's settings section, registered
 * `SettingsSection`, then a settings form for each plugin with settings and no section of its own. A registered section
 * is not checked against `plugins.list`: the registry drops it with its plugin's generation, and a nested plugin such
 * as `web-push` (inside `inbox`) contributes one without being listed there.
 */
export const settingsSectionsList = (
  registry: SettingsSectionsRegistry,
  index: SettingsIndex,
  enabled: ReadonlyArray<string> | undefined,
): ReadonlyArray<SettingsSection> => {
  const contributed = [...registry.settingsSections()]
    .sort((left, right) => (left.rank ?? 0) - (right.rank ?? 0))
    .map(section => {
      const listed: SettingsSection = {
        value: `plugin:${section.id}`,
        label: section.title,
        group: section.group,
        category: section.category ?? (section.group === 'plugins' ? 'plugins' : 'advanced'),
        plugin: section.plugin ?? '',
        icon: maskOf(section.icon, iconMasks.settings),
        keywords: `${section.keywords ?? ''} ${section.plugin ?? ''}`,
        description: section.description ?? '',
        opens: section.opens ?? '',
        draws: section.draws ?? [],
      }
      // A generic plugin page (`config:<plugin>`, the shell's own) draws a plugin's settings, so that plugin is its subject;
      // a plugin's own page names none, and takes the view the plugin declares.
      return listed.plugin === '' || !listed.value.startsWith('config:') ? listed : { ...listed, subject: { plugin: listed.plugin } }
    })
  const listed = [...shellSections, ...contributed]
  return [...listed, ...SettingsGroups.generic(listed, index, enabled).map(section => ({ ...section, icon: iconMasks.wrench }))]
}

/** A command that does nothing: the fallback when no part is provided. */
const FocusSearchUnavailable = Command.make('FocusSettingsSearchUnavailable', { args: {} }, () => Effect.succeed(Component.noop))

const unavailable: SettingsSectionsPartShape = {
  init: () => {
    const url = pageSettingsUrl.of().read()
    return {
      query: url.configQ,
      modified: url.configOnly,
      origin: url.settingsIn,
      focused: '',
      pushed: pageSettingsUrl.namesSetting(url),
      shown: { section: '', plugin: '' },
      picked: '',
    }
  },
  update: model => ({ model, commands: [] }),
  view: (h, model, _inputs) => h.div.attr('data-settings-unavailable', model.shown.section).children('Settings are unavailable: enable the config plugin.'),
  focusSearch: () => FocusSearchUnavailable.make({}),
}

let part: SettingsSectionsPartShape = unavailable

/** The shell's Settings part, named once by the plugin that owns it. */
export const pageSettingsPart = {
  of: (): SettingsSectionsPartShape => part,
  /** Names the part, answering what puts the previous one back: a page teardown runs it. */
  provide: (next: SettingsSectionsPartShape): (() => void) => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- the part this provider replaced, kept so its release puts it back
    const previous = part
    part = next
    return () => {
      part = previous
    }
  },
  /**
   * Back to no part, answering what puts the page's part back: a file that asserts the state before one is provided takes
   * this and runs it when it is done, so the next file in the worker still reads the page it found.
   */
  reset: (): (() => void) => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- the part this baseline replaced, kept so its release puts it back
    const previous = part
    part = unavailable
    return () => {
      part = previous
    }
  },
}

/** The shell-facing part: its Model's operations, view, sections list and search focus, through the seam. */
export const SettingsSectionsPart = {
  init: (): SettingsSectionsModel => pageSettingsPart.of().init(),
  update: (model: SettingsSectionsModel, message: SettingsSectionsMessage): SettingsSectionsStep => pageSettingsPart.of().update(model, message),
  view: <M, R>(h: Html.H<M>, model: SettingsSectionsModel, inputs: SettingsSectionsInputs<M, R>): View.Content<M, R> =>
    pageSettingsPart.of().view(h, model, inputs),
  sections: settingsSectionsList,
  focusSearch: (args: {}): Command.Command<Component.Noop> => pageSettingsPart.of().focusSearch(args),
}
