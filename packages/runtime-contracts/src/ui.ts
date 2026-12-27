import type { Contribution, ContributionSpec } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect, Schema } from 'effect'
import type { UiContribution, UiDeclaration, uiContributions } from './ui-contribution.ts'

/**
 * The UI plugins contribute, as data any client reads: the named slots and panel kinds (`ui.contributions`), where a
 * contribution's code loads from (`ui.module`), and how the timeline draws a tool's row (`ToolView`). A contracts-only
 * module, so a plugin declares its UI without depending on the layout that draws it.
 */

/**
 * A named slot plugins put UI in. The page's own are in `slotCatalog`; `<area>.<part>` names and `timeline.card:<type>`
 * (one slot per timeline card type) are open, so a plugin can declare a slot of its own and others can fill it.
 * `markdown.inline:<scheme>` draws a `<scheme>:<value>` token a message writes (`jj:kxqpmzvw`) inside its line: the item
 * gets `{ threadId, value, scheme }`, and a token no item claims stays text. `markdown.inline:code` is offered every inline
 * code span no scheme names (`a8c03454`), its text as `value`: an item says which spans it draws with a `matches` clause,
 * and a span no item claims stays code. `markdown.code:<language>` draws a closed fenced block
 * of that language (`mermaid`) in place of its code: the item gets `{ threadId, language, text }`, and a block no item
 * claims stays code. `markdown.comment:<name>` draws a block-level `<!--name ... -->` comment, which the reply never
 * shows as text: the item gets `{ threadId, name }` and, as props that change while the reply streams, `{ text, open }`,
 * `open` `'true'` while the closing `-->` has not arrived; a comment no item claims stays hidden. `timeline.part:<kind>` draws a message's `Extension`
 * part of that kind in place of the message's text: the item gets `{ threadId, messageId, at, data }`, `data` the part's
 * JSON as text.
 */
export const SlotName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-zA-Z0-9-]*)+(:[A-Za-z0-9._-]+)?$/))
export type SlotName = typeof SlotName.Type

/** One place a plugin can put UI: its name, the params each item gets as `IslandParams`, and where it draws. */
export interface SlotCatalogEntry {
  readonly name: string
  readonly params: ReadonlyArray<string>
  readonly what: string
  /** The page's own items there, for a slot a person arranges by name (Page regions); a plugin's come from its declaration. */
  readonly items?: ReadonlyArray<{ readonly id: string; readonly title: string; readonly rank: number; readonly hiddenByDefault?: true }>
}

/**
 * Every slot the page draws, as one list a plugin author reads instead of the shell's source. A `:<…>` name is a family
 * (`timeline.card:checks.run`). `apps/web/test/slot-catalog.test.ts` fails when the page draws, or a first-party plugin
 * fills, a slot missing here.
 */
export const slotCatalog: ReadonlyArray<SlotCatalogEntry> = [
  { name: 'shell.drawer', params: [], what: "The phone's menu drawer." },
  { name: 'shell.scrim', params: [], what: 'The dimmed layer behind the open drawer.' },
  { name: 'shell.notices', params: [], what: 'Banners across the top of the page (connection, WebMCP, undo).' },
  { name: 'shell.empty-main', params: [], what: 'What the main area shows with no panel open.' },
  { name: 'shell.rail-foot', params: ['compact'], what: "The left rail's foot: one 30 px square each; the phone's More sheet rows. Takes Command items." },
  {
    name: 'shell.rail-projects',
    params: ['compact'],
    what: "Under the left rail's + after a hairline: one place per project or space (a layout plugin's project tiles); the phone's More sheet rows.",
  },
  {
    name: 'shell.rail-threads',
    params: [],
    what: "Over a folded sidebar's rail, above its views: the threads that run or need the person, one tile each (the layout bounds it to five rows and the last tile counts the rest). A press opens the thread.",
  },
  {
    name: 'shell.rail-project-apps',
    params: ['compact'],
    what: 'Beside the left rail (a second 60 px column): the apps of the scoped project. Desktop only: a phone draws no second column. Nothing is drawn while no item fills it.',
  },
  { name: 'shell.phone-lead', params: [], what: "A strip over the phone's shown panel (the scoped project's chip); nothing is drawn while no item fills it." },
  { name: 'shell.phone-nav', params: [], what: "The row of the phone's bottom bar, with the page's toast over it." },
  {
    name: 'shell.phone-bar',
    params: [],
    what: "The places of the phone's bottom bar: Threads, Inbox, Search and the plugins' Command items, each drawn as a glyph over its title (keep it to one short word). More always ends the bar.",
    items: [
      { id: 'core:threads', title: 'Threads', rank: 100 },
      { id: 'core:inbox', title: 'Inbox', rank: 200 },
      { id: 'core:search', title: 'Search', rank: 900 },
      { id: 'core:settings', title: 'Settings', rank: 950, hiddenByDefault: true },
    ],
  },
  { name: 'shell.threads', params: ['threadId'], what: "The sidebar: the thread list, then the plugins' sections." },
  { name: 'shell.phone-landing', params: [], what: "The phone's landing page." },
  { name: 'shell.overlays', params: [], what: 'Settings, the palette, the shortcuts sheet, menus and the page dialog.' },
  {
    name: 'shell.first-run',
    params: ['compact', 'remote', 'dismissed'],
    what: "The first-run checklist, or the host's missing step on a remote page; empty once complete.",
  },
  { name: 'shell.first-visit', params: [], what: 'First visit: hands the browser over to the setup page.' },
  { name: 'shell.statusbar', params: [], what: "The status row's container." },
  { name: 'sidebar.sections', params: [], what: 'Sections under the thread list.' },
  {
    name: 'threads.list-head',
    params: ['project'],
    what: "Over the thread list's search: a head for the list's project (`''` for every project); one drawn for a project replaces the picker.",
  },
  {
    name: 'threads.list-toolbar',
    params: ['project'],
    what: "Inline at the end of the thread list's toolbar row: a small status (the quota ring), for the list's project (`''` for every project); on a phone's compact landing the only thing in the toolbar.",
  },
  { name: 'threads.list-foot', params: ['project'], what: "Under the thread list's rows, for the list's project (`''` for every project)." },
  { name: 'statusbar.items', params: ['threadId'], what: "The status row's chips (accounts, keep-awake, portals); the row wraps." },
  { name: 'palette.actions', params: [], what: "The palette's plugin actions." },
  {
    name: 'setup.accounts',
    params: ['scope'],
    what: "The first-run card's account form: `scope` prefixes its element ids; a write answers `IslandEvents.Answered` with `null`.",
  },
  {
    name: 'setup.project',
    params: ['id', 'project'],
    what: "The first-run folder picker: `id` is its trigger's id, `project` the folder picked; it answers `{ project }`, or `{ clone: { parent, source } }` for Clone a repository….",
  },
  { name: 'settings.sections', params: [], what: 'One Settings page each (contribute a SettingsSection, not a SlotItem).' },
  { name: 'thread.header', params: ['threadId'], what: "A thread panel's top bar." },
  {
    name: 'thread.header.lead',
    params: ['threadId', 'context'],
    what: "The top bar's start group (ports); `context` (for `when` only): where the context column stands.",
  },
  {
    name: 'thread.header.actions',
    params: ['threadId', 'context'],
    what: "The top bar's end group; menu-placed items, those past five and a phone's unpinned ones fold into the ⋯. `context` (for `when` only, never an item's params): column, folded or strip.",
  },
  {
    name: 'thread.body',
    params: ['threadId', 'reader'],
    what: "A thread panel's body, around the timeline; `reader` (for `when`) is `comment` or `view` for a person who may not send, as on `thread.composer`.",
  },
  {
    name: 'thread.composer',
    params: ['threadId', 'reader', 'firstRun', 'project', 'phone', 'host'],
    what: 'The composer card; `reader` is `comment` or `view` for a person who may not send, whose line (`core:reader`) an item may replace. `firstRun` (for `when` only, a new thread): `done` once the first-run card handed over, else `open`. A new thread also hands `project` (the picked folder, empty for the server’s own) and, for `when` only, `phone` (`true` on a phone) and `host` (the paired server it will run on, empty for this one).',
  },
  { name: 'thread.composer.attachments', params: ['threadId'], what: "The composer card's attachment row, above the draft." },
  {
    name: 'thread.composer.binder',
    params: ['threadId'],
    what: "Inside the composer's form, after its field: an item that binds the field (the draft kept for a person's devices, a shared draft) and reports through the field's events.",
  },
  {
    name: 'thread.composer.start',
    params: ['threadId', 'project'],
    what: "The composer card's control row, before the model chip; a new thread hands `project` too (the folder picked for it, empty for the server's own), so an item can name what the thread will run with.",
  },
  {
    name: 'thread.composer.end',
    params: ['threadId', 'anchor'],
    what: "The composer card's control row, the model chip, the context ring and Send; `anchor` is the card's id.",
  },
  {
    name: 'thread.composer.dock',
    params: ['threadId', 'panel', 'context'],
    what: "The rows above the composer card: live work, the goal, reminders, plan steps. One with `folds` shows when the person opens Status, and says its state in the thread's one line with a `ThreadBand`; one without stays on the composer. `panel` is the tab a row keeps its fold for, `context` is for `when` only.",
  },
  { name: 'thread.composer.working', params: ['threadId', 'runId', 'panel'], what: "The running turn's Working line." },
  {
    name: 'thread.composer.meter',
    params: ['threadId', 'panel', 'anchor'],
    what: 'The meter line under the composer card: what the thread ran and cost; `anchor` is the card a popover opens above, and `panel` the tab whose turns the line lists.',
  },
  {
    name: 'thread.composer.popover',
    params: ['threadId', 'popover', 'anchor'],
    what: 'The popover above the focused composer card; draws only the item `page.composer.popover` names. `anchor` is the card it hangs from.',
  },
  { name: 'thread.start', params: ['threadId'], what: "A new thread's start bar under the composer: folder, workspace, machine." },
  { name: 'thread.rail', params: ['threadId'], what: "The turn rail on the thread panel's right edge." },
  { name: 'thread.replay', params: ['threadId'], what: "Replay mode's dock in the composer's place: the scrubber over the thread's markers." },
  { name: 'thread.context', params: ['threadId'], what: "The context column beside a thread's conversation: the cards plugins declare (ContextCard)." },
  { name: 'thread.row.badges', params: ['threadId', 'inPanel', 'selected'], what: "Beside a thread row's title in the thread list (inline)." },
  {
    name: 'project.tabs',
    params: ['project'],
    what: "A project page's tabs: each item is a tab (its `title` is the label) and the project page draws the selected item's body; `project` is the project's absolute path.",
  },
  {
    name: 'pull-request.sections',
    params: ['root', 'number'],
    what: 'Under a pull request in its detail panel: `root` is the repository root and `number` the pull request number.',
  },
  {
    name: 'thread.row.children',
    params: ['threadId', 'working'],
    what: 'Under a thread row in the thread list: what its running turn started (its subagents).',
  },
  {
    name: 'review.card.actions',
    params: ['threadId', 'runId', 'reviewId', 'project', 'status'],
    what: "A review card's header actions, before Reject and Accept: `project` is the review's project (`''` when null) and `status` its status.",
  },
  {
    name: 'viewer.review',
    params: ['threadId', 'source'],
    what: "A review waiting for a decision, in the viewer's review sheet: `threadId` is the thread whose review is decided and `source` the viewer's source text.",
  },
  { name: 'timeline.card:<tool>', params: ['threadId', 'callId', 'input', 'output', 'isError'], what: 'Under every timeline row of that tool.' },
  {
    name: 'timeline.tool.body:<tool>',
    params: ['threadId', 'callId', 'tool', 'input', 'output', 'isError'],
    what: "An opened tool row's body, instead of its JSON.",
  },
  { name: 'timeline.tool.meta', params: ['threadId', 'callId', 'tool', 'at', 'status'], what: "A tool row's end, beside its status." },
  {
    name: 'timeline.tool.meta:<tool>',
    params: ['threadId', 'callId', 'tool', 'at', 'status', 'place'],
    what: "That tool's rows' meta, beside its title, in place of `timeline.tool.meta`; `place` is `line` inside a group's line.",
  },
  {
    name: 'timeline.part:<kind>',
    params: ['threadId', 'messageId', 'at', 'data', 'text'],
    what: "A message's Extension part of that kind, in place of its text; `text` is that text, and `data` is `null` for a message the item claims by its text (`fromText`).",
  },
  {
    name: 'context.card:<card>',
    params: ['threadId', 'card'],
    what: "The body of one context card (`<plugin>.<id>`), drawn in place of its facts and rows; `card` is the card's id.",
  },
  {
    name: 'timeline.message.meta',
    params: ['threadId', 'messageId', 'at', 'excerpt'],
    what: "Beside a message's Copy; an item marked `data-meta-pinned` keeps the row's actions visible without hover.",
  },
  { name: 'timeline.turn.footer', params: ['threadId', 'runId', 'panel'], what: 'Under a finished turn; `panel` is the tab a list keeps its fold for.' },
  {
    name: 'timeline.turn.live',
    params: ['threadId', 'runId', 'turn', 'since', 'panel'],
    what: "Under a running turn's Working line, or a thread mirroring a CLI subagent: what the thread waits on.",
  },
  { name: 'timeline.rail.meta', params: ['threadId', 'at'], what: "A turn rail mark's card, beside the turn's kind." },
  {
    name: 'markdown.inline:<scheme>',
    params: ['threadId', 'value', 'scheme'],
    what: 'A `<scheme>:<value>` token inside a message line (inline); `markdown.inline:code` is any other inline code span, its text the value.',
  },
  {
    name: 'markdown.code:<language>',
    params: ['threadId', 'language', 'text'],
    what: 'A closed fenced code block of that language, in place of its code; the bar keeps its actions and Copy.',
  },
  {
    name: 'markdown.comment:<name>',
    params: ['threadId', 'name'],
    what: "A block-level `<!--name …-->` HTML comment in a reply, drawn where it stands. Its body comes as the component's props, `text` and `open` (`'true'` while its `-->` is still streaming), which change as it streams. A comment no item claims stays hidden.",
  },
  {
    name: 'setting.control:<kind>',
    params: ['setting', 'label', 'value', 'kind', 'id', 'invalid', 'requires', 'optional'],
    what: "A settings field of that kind: its `x-kind` word, else its JSON Schema `format` (`secret-ref`), else its shape (`string`, `list`). The first item in its declared order draws; a kind nobody draws falls back to the control for the field's shape.",
  },
]

const JsonObject = Schema.Record(Schema.String, Schema.Json)

const isJsonObject = Schema.is(JsonObject)

/** A dotted path into a JSON answer (`threads`, `item.title`). */
export const FieldPath = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/))

/** One step of a dotted path: the field of an object, or nothing. */
export const fieldOf = (value: Schema.Json | undefined, key: string): Schema.Json | undefined => {
  if (Array.isArray(value)) return /^\d+$/u.test(key) ? value[Number(key)] : undefined
  return value !== undefined && isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined
}

/** The count a `field` names in a query's answer: a whole number, or a list's length; anything else counts none. */
const countOf = (answer: Schema.Json, field: string | undefined): number => {
  const value = (field === undefined ? [] : field.split('.')).reduce<Schema.Json | undefined>(fieldOf, answer)
  if (Array.isArray(value)) return value.length
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0
}

/** A panel param's name, as its body reads it from `IslandParams` and a link or `page.panel.open` passes it: `threadId`. */
export const PanelParam = Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]{0,39}$/))

export const IslandSource = Schema.TaggedStruct('Island', {
  module: Schema.NonEmptyString,
  /**
   * A plugin the page does not bundle (one installed or kept in its own repository) ships the island prebuilt in its
   * `ui/` folder (`ui/panel.js`, built with `@notrecode/web/island-build`): the page reads it through `ui.module` and
   * lends it its own `effect`, `@effect/ui`, `@notrecode/web-plugin` and `@notrecode/design` instances.
   */
  path: Schema.optionalKey(Schema.NonEmptyString),
  /** The stylesheet built beside it (`ui/panel.css`): its atoms, added to the page when the island first loads. */
  style: Schema.optionalKey(Schema.NonEmptyString),
})

/**
 * Where a contribution's code comes from. `Module`: a prebuilt ES module in the plugin's own folder, read with `ui.module`
 * and imported in the page (trusted plugins); its default export answers `{ component, events }`, an Effect UI component
 * (docs/guide/plugin-author.md §4b). `Frame`: a page from the plugin's folder in a sandboxed iframe that talks only
 * through `postMessage` kernel calls filtered by the plugin's grants (isolated plugins). `Island`: a plugin's Effect UI
 * component, loaded when drawn from its `./ui/*` package export (bundled) or its prebuilt `path`.
 */
const sources = [
  Schema.TaggedStruct('Module', { path: Schema.NonEmptyString }),
  IslandSource,
  Schema.TaggedStruct('Frame', {
    path: Schema.NonEmptyString,
    /**
     * The view state a frame keeps in the address bar, each panel under its own names (`{ view: ['table', 'graph'] }`):
     * each field's allowed words, the first its default, which a link leaves out. The page sends the values with
     * `notre.init` and keeps the ones a `notre.url` asks for only when these words allow them.
     */
    url: Schema.optionalKey(Schema.Record(PanelParam, Schema.NonEmptyArray(Schema.NonEmptyString))),
  }),
] as const
export const UiSource = Schema.Union(sources)
export type UiSource = typeof UiSource.Type

/**
 * Where a panel opens when the palette or `page.panel.open` opens it: `main`, a tab in the focused main group (the
 * default); `left` / `right`, the first tab of that side area; `beside`, a split to the right of the focused thread's
 * group, so the thread stays in view; `bottom`, a tab of the area under the stage (VS Code's Panel: a terminal, logs).
 */
export const PanelPlacement = Schema.Literals(['main', 'left', 'right', 'beside', 'bottom'])
export type PanelPlacement = typeof PanelPlacement.Type

/**
 * The count a panel kind shows on its rail item and its tab (DSH's Inbox pill): how many things wait in that view. The
 * page calls the query `operation` with `input` (default `{}`) and reads `field`, a dotted path into the answer (default:
 * the answer itself); a whole number is the count and a list counts its rows. It reads the count again on every event of
 * the `watch` subscription, or only on those whose fields equal `watchOnly` (a badge counting one kind of row follows
 * that kind's changes; an event that does not name the field counts), or every 5 min while the page is visible when the kind names none. The watch opens before the first
 * read, and its first event is taken for the snapshot that read answers: `watchSnapshot: false` names a watch that sends
 * none (one that streams only what changes from now), so any event before that read answers reads again. Zero
 * draws nothing. `tone`: `accent` (default) for things to look at, `danger` for failures, `success` for something ready.
 * `otherwise`: while that count is 0, the count at another field of the same answer, in its own tone (Update NOTREcode:
 * the revisions to fetch, otherwise the revisions a restart runs).
 * `dangerField`: a second path into the same answer; while the count there is above 0 the pill is `danger` whatever
 * `tone` says (the inbox's asks that wait on the person, as its bell draws them).
 */
export const PanelBadgeTone = Schema.Literals(['accent', 'danger', 'success'])
export type PanelBadgeTone = typeof PanelBadgeTone.Type

export const PanelBadge = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: Schema.optionalKey(JsonObject),
  field: Schema.optionalKey(FieldPath),
  watch: Schema.optionalKey(Schema.NonEmptyString),
  watchOnly: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  watchSnapshot: Schema.optionalKey(Schema.Boolean),
  tone: Schema.optionalKey(PanelBadgeTone),
  otherwise: Schema.optionalKey(Schema.Struct({ field: FieldPath, tone: PanelBadgeTone })),
  dangerField: Schema.optionalKey(FieldPath),
})
export type PanelBadge = typeof PanelBadge.Type

interface PanelPill {
  readonly count: number
  readonly tone: PanelBadgeTone
}

/**
 * The pill a `PanelBadge` draws from its query's answer: its count in its tone (`danger` while `dangerField` counts above 0),
 * else its `otherwise` count in that tone.
 */
const pillOf = (answer: Schema.Json, badge: PanelBadge): PanelPill => {
  const count = countOf(answer, badge.field)
  const urgent = badge.dangerField !== undefined && countOf(answer, badge.dangerField) > 0
  if (count > 0 || badge.otherwise === undefined) return { count, tone: urgent ? 'danger' : (badge.tone ?? 'accent') }
  return { count: countOf(answer, badge.otherwise.field), tone: badge.otherwise.tone }
}

/** How the page reads a `PanelBadge`'s pill from its query's answer. */
export class PanelBadges {
  static readonly countOf = countOf
  static readonly pillOf = pillOf
}

/**
 * The text a page command's answer holds at a dotted path (`field` of a `Copy` or `Download`, `from.params` of an
 * `OpenPanel`), or undefined when it has none there.
 */
const textOf = (answer: Schema.Json, field: string): string | undefined => {
  const value = field.split('.').reduce<Schema.Json | undefined>(fieldOf, answer)
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * The attribute on `<html>` that holds a `PageEvent`'s last `detail` as JSON (`notre:inspect-mode` →
 * `data-notre-inspect-mode`): an island whose chunk loads after the event reads it there instead of missing it.
 */
const pageEventAttribute = (event: string) => `data-${event.replace(/[:.]/gu, '-')}`

/** How the page reads the text a page command takes from an operation's answer, and where a `PageEvent` leaves its last detail. */
export class PageCommandRuns {
  static readonly textOf = textOf
  static readonly pageEventAttribute = pageEventAttribute
}

export type {
  ApprovalView,
  CodeBlockAction,
  ComposerCommand,
  ListProvider,
  MenuItem,
  MenuName,
  MentionChip,
  MentionSource,
  PageCommand,
  PaletteFallback,
  PaletteScope,
  PanelAction,
  PathOpener,
  ProjectScope,
  RowKind,
  SlotCommand,
  StatusItem,
  ThemeContribution,
  UiDeclaration,
  ToolApproval,
  ToolView,
  UiContribution,
} from './ui-contribution.ts'

export const uiOperations = defineOperation({
  id: 'ui.operations',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    'The operation ids the current generation serves, so a page whose credential cannot read `plugins.list` (an invited guest) still decides which slot items draw. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ operations: Schema.Array(Schema.String) }),
})

/** The id of `ui.contributions` (`ui-contribution.ts`), which `contributeUi` names without loading every kind's schema. */
export const uiContributionsId = 'ui.contributions'

type UiContributionsSpec = ContributionSpec<typeof uiContributions.input.Type, typeof uiContributions.output.Type, never, typeof uiContributions.kind>

/** What every page load reads of an entry: a theme without its `provenance`, which is for the reader of the plugin's code. */
const sentEntry = (entry: UiDeclaration): UiContribution => {
  if (entry._tag !== 'Theme') return entry
  const { provenance: _provenance, ...theme } = entry

  return theme
}

/** An entry the server turns into what a surface draws (`ui.contextCards`, `ui.threadBands`): a page never reads its declaration. */
const isEvaluated = (entry: UiContribution) => entry._tag === 'ContextCard' || entry._tag === 'ThreadBand'

/**
 * Adds a plugin's UI entries to `ui.contributions` (a finalize contribution, like `exposeTools`). Guarded by
 * `whenLoaded`, so a kernel without the UI host (`ui-host`) skips the declaration and still loads the plugin. It binds
 * the contribution by id, typed against the operation, so a plugin declaring its UI loads none of the kinds' schemas:
 * only a reader that decodes `ui.contributions` does.
 */
export const contributeUi = (options: {
  readonly plugin: string
  readonly entries: ReadonlyArray<UiDeclaration>
  /** A second contribution of one plugin names its part, so `before` / `after` naming `ui-<plugin>` stay unambiguous. */
  readonly part?: string
}) => {
  const sent = options.entries.map(sentEntry)
  const spec: UiContributionsSpec = {
    phase: 'finalize',
    name: options.part === undefined ? `ui-${options.plugin}` : `ui-${options.plugin}-${options.part}`,
    map: (entries, input) =>
      Effect.succeed([
        ...entries,
        ...sent.filter(
          entry => (input.slot === undefined || (entry._tag === 'SlotItem' && entry.slot === input.slot)) && (input.evaluated !== false || !isEvaluated(entry)),
        ),
      ]),
  }
  const contribution: Contribution = { operationId: uiContributionsId, spec }
  return whenLoaded(contribution)
}

export class UiModuleUnavailable extends Schema.TaggedError<UiModuleUnavailable>()('UiModuleUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const uiModule = defineOperation({
  id: 'ui.module',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    "Read one prebuilt UI file (ES module, CSS or a sandboxed frame's HTML) from a plugin's own folder, with its SHA-256, so a client loads plugin UI over the same channel as every other call (also through the relay). Only files under the plugin's `ui/` directory are served. Read-only.",
  input: Schema.Struct({ plugin: Schema.NonEmptyString, path: Schema.NonEmptyString }),
  output: Schema.Struct({ source: Schema.String, sha256: Schema.String, contentType: Schema.Literals(['text/javascript', 'text/css', 'text/html']) }),
  error: UiModuleUnavailable,
})
