import { Command, Component, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Match, Schema } from 'effect'
import { classes } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { documentColumnClass } from '@notrecode/web-plugin/document-column'
import { SettingsGroups, type SettingsIndex, type SettingsSection } from '../settings-groups.ts'
import type { LayoutMessage } from '@notrecode/docklayout/ui/model'
import type { PaletteCommand } from '@notrecode/web-plugin/palette-command'
import { PageUrl, SettingsOrigin } from '../url-state.ts'
import { loadSettingsSections, settingsSectionsFacts } from '@notrecode/config/settings-sections'
import { settingsPanelLink } from './settings-panels.ts'
import type { ShellRegistry } from './shell-layout.ts'

/**
 * Settings as DSH's settings shell draws it, a part of the Effect UI shell: a left list with the search, the Modified
 * filter and the All / NOTREcode / Plugins switch over sections grouped under headings, beside the shown section. The
 * shell keeps the search, the filters, the focused row and the phone's push, because its commands and the address bar
 * act on them; the list itself is `settings-sections-component.ts`, a child that reads them from its facts channel.
 * While a search or Modified is on, the page shows every matching setting (VS Code's settings search); picking a
 * section from the narrowed list keeps them and scrolls those results to it (VS Code's settings editor).
 *
 * The boundary between the list and the shown section is a splitter, as VS Code's settings editor has one: dragged, or
 * moved with the arrows (Home or a double-click for the default), and each panel instance keeps the width it chose.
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
  Opened: { value: Schema.String, push: Schema.Boolean, url: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))) },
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

/** A layout message as the part sends it to the shell's layout, typed by the layout's own message union. */
const layoutMessage = (message: LayoutMessage): LayoutMessage => message

const SettingsSectionsChild = Component.lazy('SettingsSections', loadSettingsSections)

const FocusPanel = Command.make('FocusSettingsPanel', { args: {} }, () =>
  Effect.sync(() => {
    const element = document.querySelector('#settings-section-panel')
    if (element instanceof HTMLElement) element.focus()
    return SettingsSectionsMessage.FocusSet()
  }),
)

/**
 * The section's `Open …` row: the view it names opens as a tab where the settings are (the dialog's or the panel's group),
 * which the layout splits when a tab already holds that place, so the settings stay in view beside it. A phone has no room
 * beside the settings: it shows one panel at a time, so there the row is offered disabled rather than opening a view over
 * the settings with no way back to them.
 */
const OpenPanel = Command.make(
  'OpenSettingsSectionView',
  { args: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.Json), background: Schema.Boolean } },
  ({ kind, params, background }) =>
    // Beside the settings, as an island's own Open beside does: the settings a person was shaping stay in view next to
    // the view they shape (VS Code's settings editor opens an extension's page in a tab of the same group).
    Effect.succeed(background ? layoutMessage({ _tag: 'OpenedPanel', kind, params, background: true }) : layoutMessage({ _tag: 'OpenedPanel', kind, params })),
)

/**
 * A pick from the narrowed list lands inside the results the search drew: the page shows every matched setting under
 * its plugin's heading, so it scrolls to the picked section's group there (VS Code's settings editor scrolls its results
 * the same way). A section those results hold no heading for leaves them at their top, so a pick always lands somewhere.
 */
const RevealSection = Command.make('RevealSettingsSection', { args: { section: Schema.String } }, ({ section }) =>
  Effect.sync(() => {
    // `plugin:webmcp` and `config:webmcp` name their plugin after the colon; a value with none names one itself.
    const plugin = section.slice(section.indexOf(':') + 1)
    const target = document.getElementById(`config-group-${plugin}-title`) ?? document.getElementById('settings-section-panel')
    target?.scrollIntoView({ block: 'start' })
    return Component.noop
  }),
)

/** A frame: the Settings frame and its sections draw on the renders after the open, so the search may not be there yet. */
const nextFrame = Effect.promise(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))

/**
 * Settings opened on a wide screen: the caret goes to its search, so typing finds a setting (VS Code's settings editor,
 * DSH's settings page). The search draws some frames after the open, and the opened tab or dialog moves the focus on
 * its own (the dialog to its first control, sometimes in the same task the search drew in): the search takes it back
 * until a person presses a key or a pointer, never from where they moved it. A phone never runs this, so no keyboard
 * opens.
 */
const FocusSearch = Command.make('FocusSettingsSearch', { args: {} }, () => {
  let personActed = false
  const acted = () => {
    personActed = true
  }
  return Effect.gen(function* () {
    document.addEventListener('keydown', acted, true)
    document.addEventListener('pointerdown', acted, true)
    let settled = 0
    for (let frame = 0; frame < 300 && settled < 10 && !personActed; frame += 1) {
      const element = document.querySelector('#config-search')
      if (element instanceof HTMLElement) {
        if (document.activeElement !== element) element.focus()
        settled += 1
      }
      yield* nextFrame
    }

    return Component.noop
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        document.removeEventListener('keydown', acted, true)
        document.removeEventListener('pointerdown', acted, true)
      }),
    ),
  )
})

const WriteFilters = Command.make(
  'WriteSettingsFilters',
  { args: { query: Schema.String, modified: Schema.Boolean, origin: SettingsOrigin } },
  ({ query, modified, origin }) =>
    Effect.sync(() =>
      PageUrl.write({ configQ: query.trim() === '' ? null : query, configOnly: modified ? '1' : null, settingsIn: origin === 'all' ? null : origin }),
    ).pipe(Effect.as(Component.noop)),
)

const WriteSectionUrl = Command.make(
  'WriteSettingsSectionUrl',
  { args: { changes: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) } },
  ({ changes }) => Effect.sync(() => PageUrl.write(changes)).pipe(Effect.as(Component.noop)),
)

interface SettingsSectionsStep {
  readonly model: SettingsSectionsModel
  readonly commands: ReadonlyArray<Command.Command<SettingsSectionsMessage | LayoutMessage | Component.Noop>>
  /** The section whose panel the user opened: the shell shows it. */
  readonly selected?: string
}

const init = (): SettingsSectionsModel => {
  const url = PageUrl.read()
  return {
    query: url.configQ,
    modified: url.configOnly,
    origin: url.settingsIn,
    focused: '',
    pushed: false,
    shown: { section: '', plugin: '' },
  }
}

const writing = (model: SettingsSectionsModel): SettingsSectionsStep => ({
  model,
  commands: [WriteFilters.make({ query: model.query, modified: model.modified, origin: model.origin })],
})

const update = (model: SettingsSectionsModel, message: SettingsSectionsMessage): SettingsSectionsStep => {
  return Match.valueTags(message, {
    Filtered: (message): SettingsSectionsStep => writing({ ...model, query: message.value }),
    ToggledModified: (): SettingsSectionsStep => writing({ ...model, modified: !model.modified }),
    ChoseOrigin: (message): SettingsSectionsStep => writing({ ...model, origin: message.origin }),
    UrlState: (message): SettingsSectionsStep => ({
      model: { ...model, query: message.query, modified: message.modified, origin: message.origin },
      commands: [],
    }),
    Focused: (message): SettingsSectionsStep => ({ model: { ...model, focused: message.value }, commands: [] }),
    // The same open a view's declared action runs (`page.panel.open`): no drop target, so it lands in the focused group.
    OpenedView: (message): SettingsSectionsStep => ({
      model,
      commands: [OpenPanel.make({ kind: message.kind, params: message.params, background: message.background === true })],
      selected: message.section,
    }),
    Opened: (message): SettingsSectionsStep => {
      // A section picked from the narrowed list stays within those results: the query keeps narrowing the list and the
      // page scrolls to that section there, so the search never disappears from the box (it was cleared here before).
      const opened = { ...model, focused: message.value, pushed: model.pushed || message.push }
      const revealed = SettingsGroups.searching(model) ? [RevealSection.make({ section: message.value })] : []
      const requested = message.url === undefined ? [] : [WriteSectionUrl.make({ changes: message.url })]
      return { model: opened, commands: [...requested, ...revealed, ...(message.push ? [FocusPanel.make({})] : [])], selected: message.value }
    },
    Back: (): SettingsSectionsStep => ({ model: { ...model, pushed: false }, commands: [] }),
    FocusSet: (): SettingsSectionsStep => ({ model, commands: [] }),
  })
}

/** A Settings page's column is a panel page like any other: it carries `documentColumnClass` and reads its width from the
 * shell's handle, which starts at the 880 px lane below. The list keeps its fixed 260 px column, so the section is what
 * grows.
 */
const settingsPageWidth = '880px'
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
    description: 'Preferences for NOTREcode, your models and your plugins.',
  },
]

/**
 * Every section Settings can list now: the shell's own and each plugin's settings section, registered
 * `SettingsSection`, then a settings form for each plugin with settings and no section of its own. A registered section
 * is not checked against `plugins.list`: the registry drops it with its plugin's generation, and a nested plugin such
 * as `web-push` (inside `inbox`) contributes one without being listed there.
 */
const allSections = (registry: ShellRegistry, index: SettingsIndex, enabled: ReadonlyArray<string> | undefined): ReadonlyArray<SettingsSection> => {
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

const styles = {
  // DSH's settings page: the list in its own column beside the shown section, each scrolling on its own; a phone shows
  // one of the two at a time, and a narrow pane (a sidebar, a stacked half) stacks the list above the section.
  layout: css.class({
    display: 'grid',
    // A literal: the stylesheet extractor reads a static declaration, not one a template builds at runtime.
    gridTemplateColumns: '260px minmax(0, 1fr)',
    gridTemplateRows: 'minmax(0, 1fr)',
    flex: '1 1 auto',
    height: '100%',
    minHeight: 0,
    wide: { paneCompact: { display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
    phone: { display: 'flex', flexDirection: 'column', overflow: 'hidden' },
  }),
  // The list column: its own scroll, and the hairline against the section it sits beside.
  host: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    minWidth: 0,
    minHeight: 0,
    paddingBlock: 2,
    paddingInline: 1.5,
    backgroundColor: 'bg-sidebar',
    borderRightWidth: '1px',
    borderRightStyle: 'solid',
    borderRightColor: 'border',
    wide: {
      paneCompact: {
        flex: '0 1 auto',
        maxHeight: '40%',
        overflowY: 'auto',
        borderRightWidth: 0,
        borderBottomWidth: '1px',
        borderBottomStyle: 'solid',
        borderBottomColor: 'border',
      },
    },
    phone: { flex: '1 1 auto', padding: 2, backgroundColor: 'transparent', borderRightWidth: 0 },
    '&[data-pushed="true"]': { flex: '0 0 auto', paddingBottom: 0 },
  }),
  /** A view drawn on the shared panel page loses its inset and its title here: the section header names it already. */
  panel: css.class({
    minWidth: 0,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    wide: { paneCompact: { flex: '1 1 auto' } },
    phone: { flex: '1 1 auto' },
    '& [data-panel-page]': { padding: 0, maxWidth: 'none' },
    '& [data-panel-header]': { display: 'none' },
  }),
  page: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: settingsPageWidth,
    marginInline: 'auto',
    paddingTop: 1.5,
    paddingBottom: 3,
    paddingInline: 4,
    wide: { paneNarrow: { paddingTop: 0, paddingBottom: 1.5, paddingInline: 1.5, gap: 2 } },
    phone: { paddingTop: 0, paddingBottom: 1.5, paddingInline: 2, gap: 2 },
  }),
  // The section's head stays put while its settings scroll under it (owner round 13 item 10, DSH's settings page): the
  // page's own surface behind it and a quiet rule once content passes beneath.
  head: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    paddingTop: 1.5,
    paddingBottom: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg',
    '[data-wb-dock] &': { backgroundColor: 'bg-sidebar' },
    // The Settings dialog is raised: a head painting the page's tone there was a dark band across it in dark mode.
    'dialog &': { backgroundColor: 'bg-raised' },
  }),
  titleRow: css.class({ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0 }),
  headIcon: css.class({ flex: 'none', width: '20px', height: '20px', color: 'accent' }),
  title: css.class({
    margin: 0,
    minWidth: 0,
    fontSize: 'xl',
    fontWeight: 'semibold',
    letterSpacing: 'display',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  subtitle: css.class({ margin: 0, marginTop: -1, color: 'fg-muted', fontSize: 'md' }),
  // DSH's "DSH default" / "Plugin" tag: where the section comes from, quiet, at the end of the title row.
  origin: css.class({
    marginLeft: 'auto',
    flex: 'none',
    paddingInline: 1,
    paddingBlock: 0.25,
    borderRadius: 'sm',
    backgroundColor: 'bg-active',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  tools: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  // The section's `Open …` row: one line under the settings it shapes, quiet text until the pointer is on it (VS Code's
  // settings editor names the view a setting belongs to, without a button beside every setting).
  openRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, paddingBlock: 0.5 }),
  /** The row ends with an arrow: the view it opens goes beside the settings, not into them (a link out, not a push). */
  openArrow: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  openLink: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '32px',
    paddingInline: 0.5,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'accent',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '&[disabled]': { color: 'fg-subtle', cursor: 'not-allowed', textDecoration: 'none' },
    phone: { minHeight: '44px' },
  }),
  searchBox: css.class({ position: 'relative', display: 'flex', flex: '1 1 auto', minWidth: 0 }),
  searchIcon: css.class({ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'fg-subtle', pointerEvents: 'none' }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    height: '36px',
    paddingLeft: 4,
    paddingRight: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    '&::placeholder': { color: 'fg-subtle' },
    phone: { height: '44px' },
  }),
  // DSH's Modified: a quiet button beside the search, on the search's own surface, pressed (the toggles' active fill, the
  // strong border, the text at full weight) while only changed settings are listed.
  modified: css.class({
    flex: 'none',
    height: '36px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'md',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', borderColor: 'border-strong', color: 'fg', fontWeight: 'semibold' },
    phone: { height: '44px' },
  }),
}

interface SettingsSectionsInputs<M, R> {
  readonly selected: string
  readonly phone: boolean
  readonly registry: ShellRegistry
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
  readonly layout: (message: LayoutMessage) => M
  /** Each plugin's name, by id: the sections' `Open …` rows name their plugin's views with it. */
  readonly pluginTitle?: ((plugin: string) => string | undefined) | undefined
}

interface SettingsRail {
  readonly folders: ReadonlyArray<{ readonly id: string; readonly name: string }>
  /** Each view on the left rail: its kind, the section a `settings-section` panel shows, and the folder holding it. */
  readonly kept: ReadonlyArray<{ readonly kind: string; readonly section: string; readonly panel: string; readonly folder: string }>
}

/** The search and Modified (DSH: under the section's title; on a phone's list, above the sections). */
const tools = <M>(h: Html.H<M>, model: SettingsSectionsModel, wrap: (message: SettingsSectionsMessage) => M) =>
  // Keyed: the description above it comes and goes with the search, and an unkeyed row would be redrawn, dropping the
  // caret from the field being typed into (owner round 13 item 12).
  h.div
    .key('settings-tools')
    .class(styles.tools)
    .children(
      h.div.class(styles.searchBox).children(
        h.span.class(classes(iconMasks.search, styles.searchIcon)).attr('aria-hidden', 'true'),
        h.input
          .attr('id', 'config-search')
          .attr('type', 'search')
          .attr('data-page-search', '')
          .class(styles.search)
          .attr('aria-label', 'Search settings')
          .attr('placeholder', 'Search settings')
          .value(model.query)
          .on('input', ({ value }) => wrap(SettingsSectionsMessage.Filtered({ value }))),
      ),
      h.button
        .attr('type', 'button')
        .attr('id', 'config-modified')
        .attr('aria-pressed', String(model.modified))
        .class(styles.modified)
        .on('click', wrap(SettingsSectionsMessage.ToggledModified()))
        .children('Modified'),
    )

/** The list's host and the shown section's panel; the host keeps one key so a push or a Back never remounts the list. */
const view = <M, R>(h: Html.H<M>, model: SettingsSectionsModel, inputs: SettingsSectionsInputs<M, R>) => {
  const all = allSections(inputs.registry, inputs.index, inputs.enabled)
  const searching = SettingsGroups.searching(model)
  const filter = { origin: model.origin, query: model.query, modified: model.modified }
  const matching = all.filter(section => SettingsGroups.matches(section, filter, inputs.index))
  const listed = matching.filter(section => SettingsGroups.inOrigin(section, model.origin))
  const grouped = SettingsGroups.group(listed)
  const flat = grouped.flatMap(group => group.sections)
  const active = all.find(section => section.value === inputs.selected) ?? all[0]
  // The section the `Open …` row belongs to: the shown one, or while the search results draw, the last one the list
  // showed (`shown`, kept by the list's own draws), so a search ends with a way out to the view its settings shape.
  const kept = model.shown
  const shownSection = searching ? (all.find(section => section.value === kept.section) ?? active) : active
  // The plugin the list's own draws kept for this section (`shown.plugin`); on the draw that first learns one, the rule runs
  // here (`SettingsGroups.shownPlugin`) and travels back with that draw (`SettingsSectionsFacts.asked`).
  const shownPlugin = kept.section === shownSection?.value ? kept.plugin : SettingsGroups.shownPlugin(shownSection)
  // What the list's update keeps with this draw, so its next one already knows the row's plugin.
  const shared = shownSection === undefined ? [] : [[{ section: shownSection.value, plugin: shownPlugin }, 'SectionAsked'] as const]
  const focused = flat.some(section => section.value === model.focused)
    ? model.focused
    : (flat.find(section => section.value === active?.value)?.value ?? flat[0]?.value ?? '')
  settingsSectionsFacts.publish({
    groups: grouped.map(group => ({
      title: group.title,
      category: group.category,
      sections: group.sections.map(section => ({
        value: section.value,
        label: section.label,
        icon: section.icon,
        index: flat.indexOf(section),
        opens: section.opens ?? '',
        plugin: section.plugin,
      })),
    })),
    folders: inputs.rail.folders,
    rail: inputs.rail.kept,
    counts: SettingsGroups.counts(matching),
    origin: model.origin,
    query: model.query,
    modified: model.modified,
    focused,
    selected: searching ? '' : (active?.value ?? ''),
    activeLabel: searching ? 'Search results' : (active?.label ?? ''),
    phone: inputs.phone,
    pushed: model.pushed,
    asked: shared,
  })
  const listedPhone = inputs.phone && !model.pushed
  const host = h.div
    .key('settings-sections-island')
    .attr('id', 'settings-sections-island')
    .class(styles.host)
    .attr('data-pushed', String(inputs.phone && model.pushed))
    .children(
      listedPhone && tools(h, model, inputs.wrap),
      // The plugins' sections join the list once their UI loaded: drawn before, the list's rows moved as they arrived.
      !!inputs.listReady &&
        SettingsSectionsChild(h, {
          // One list per Settings panel: two instances of one key are two children at one path.
          key: `settings-sections:${inputs.panel}`,
          onEmit: event =>
            Match.typeTags<typeof event, M>()({
              ChoseOrigin: event => inputs.wrap(SettingsSectionsMessage.ChoseOrigin({ origin: event.origin })),
              Focused: event => inputs.wrap(SettingsSectionsMessage.Focused({ value: event.value })),
              Opened: event => inputs.wrap(SettingsSectionsMessage.Opened({ value: event.value, push: event.push })),
              Back: () => inputs.wrap(SettingsSectionsMessage.Back()),
              Ran: event => inputs.run(event.command),
              OpenedPanel: event => {
                // A row that opens a page opens that kind; a section kept in the sidebar opens on its own there.
                const own = event.kind === ''
                const to = event.docked ? { to: { _tag: 'Dock' as const, side: 'left' as const, index: inputs.rail.kept.length } } : {}
                return inputs.layout(
                  layoutMessage({
                    _tag: 'OpenedPanel',
                    ...(own
                      ? { kind: 'settings-section', params: { section: event.section }, title: event.title, ...to }
                      : { kind: event.kind, params: {}, ...to }),
                  }),
                )
              },
              ClosedPanel: event => inputs.layout(layoutMessage({ _tag: 'ClosedTab', panel: event.panel })),
              // The row starts the chunk's own gesture; a drop opens the section, or the page the row opens, there.
              PressedSource: event =>
                inputs.layout(
                  layoutMessage({
                    _tag: 'PressedSource',
                    source:
                      event.kind === 'settings-section'
                        ? { kind: event.kind, params: { section: event.section }, title: event.title }
                        : { kind: event.kind, params: {}, title: event.title },
                    x: event.x,
                    y: event.y,
                  }),
                ),
            })(event),
        }),
    )
  // DSH's section head: the icon and the big title, the origin tag, one line under it, then the search and Modified.
  const head = (label: string, icon: string, origin: string | null, description: string) =>
    h.div
      .class(styles.head)
      .attr('data-settings-head', '')
      .children(
        h.div.class(styles.titleRow).children(
          h.span.class(classes(icon, styles.headIcon)).attr('aria-hidden', 'true'),
          h.h2.class(styles.title).attr('id', 'settings-section-title').children(label),
          origin !== null &&
            h.span
              .class(styles.origin)
              .attr('data-settings-origin', origin)
              .children(origin === 'harness' ? 'NOTREcode' : 'Plugin'),
        ),
        description !== '' && h.p.class(styles.subtitle).attr('id', 'settings-section-description').children(description),
        tools(h, model, inputs.wrap),
      )
  const panelBox = h.div.key('settings-section-panel').attr('id', 'settings-section-panel').attr('role', 'tabpanel').attr('tabindex', '-1').class(styles.panel)
  const firstOfPlugin = active !== undefined && active.plugin !== '' && all.find(section => section.plugin === active.plugin) === active
  const ownsForm =
    active !== undefined &&
    firstOfPlugin &&
    !active.value.startsWith('config:') &&
    active.value !== 'general' &&
    inputs.index.plugins.some(plugin => plugin.id === active.plugin && plugin.settings.length > 0)
  const results = model.modified && model.query.trim() === '' ? 'Modified settings' : 'Search results'
  /**
   * The section's `Open …` row: the view its plugin declares, opened in the layout beside the settings (item 5). The
   * plugin is what this draw computed for the shown section, so the row never waits for the list to answer.
   */
  const openRow = (section: SettingsSection | undefined) => {
    if (section === undefined) return null
    const link = settingsPanelLink({ plugin: shownPlugin, kinds: inputs.registry.kinds(), pluginTitle: name => inputs.pluginTitle?.(name) })
    if (link === undefined) return null
    // A phone has no room beside the settings, and it says so rather than opening a view over them with no way back
    // (Back on that push returns to the list, not to the settings the view came from). A screen reader gets no press.
    const disabled = inputs.phone
    return h.div.class(styles.openRow).children(
      Link.on(
        h.button
          .attr('type', 'button')
          .attr('data-settings-open', link.kind)
          .attr('disabled', disabled ? 'true' : undefined)
          .attr('aria-disabled', String(disabled))
          .class(styles.openLink)
          .attr('aria-label', disabled ? `${link.label} beside the settings, on a wider screen` : `${link.label} beside the settings`),
        {
          as: 'button',
          disabled,
          activate: intent =>
            inputs.wrap(
              SettingsSectionsMessage.OpenedView({
                kind: link.kind,
                params: { ...link.params },
                section: section.value,
                ...(intent === 'current' ? {} : { background: true }),
              }),
            ),
        },
      ).children(link.label, h.span.class(styles.openArrow).attr('aria-hidden', 'true').children('→')),
    )
  }
  const panel = searching
    ? panelBox
        .attr('aria-label', results)
        .attr('data-settings-section-panel', 'search')
        .children(
          h.div
            .class(classes(documentColumnClass, styles.page))
            .children(
              head(results, iconMasks.search, null, ''),
              inputs.form({ plugin: '', query: model.query, modified: model.modified }),
              openRow(shownSection),
            ),
        )
    : active === undefined
      ? panelBox
      : panelBox
          .attr('aria-labelledby', 'settings-section-title')
          .attr('data-settings-section-panel', active.value)
          .children(
            h.div
              .class(classes(documentColumnClass, styles.page))
              .children(
                head(active.label, active.icon, active.group, active.description),
                active.value.startsWith('config:') ? inputs.form({ plugin: active.plugin, query: '', modified: false }) : inputs.draw(active.value),
                ownsForm && inputs.form({ plugin: active.plugin, query: '', modified: false, omit: active.draws ?? [] }),
                openRow(active),
              ),
          )
  // A phone pushes the panel past the full-screen list, with Back; a wide page draws both columns.
  if (listedPhone) return h.div.class(styles.layout).children(host)
  return h.div.class(styles.layout).children(host, panel)
}

export class SettingsSectionsPart {
  static readonly init = init
  static readonly update = update
  static readonly view = view
  static readonly sections = allSections
  static readonly focusSearch = FocusSearch.make
}
