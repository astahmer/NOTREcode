import { contribute, defineOperation, Kernel, whenLoaded } from '@maocode/kernel'
import { Effect, Schema } from 'effect'
import { ContextCard as ContextCardEntry, ContextCards, ContextCardView } from './context-cards.ts'
import { SettingsCategory } from './settings-category.ts'
import { countOf, FieldPath, fieldOf, StatusItem as StatusItemEntry, StatusItemText, StatusItems } from './status-items.ts'

/**
 * The UI plugins contribute, as data any client reads: the named slots and panel kinds (`ui.contributions`), where a
 * contribution's code loads from (`ui.module`), and how the timeline draws a tool's row (`ToolView`). A contracts-only
 * module, so a plugin declares its UI without depending on the layout that draws it.
 */

/**
 * A named slot plugins put UI in. The page's own are in `slotCatalog`; `<area>.<part>` names and `timeline.card:<type>`
 * (one slot per timeline card type) are open, so a plugin can declare a slot of its own and others can fill it.
 * `markdown.inline:<scheme>` draws a `<scheme>:<value>` token a message writes (`jj:kxqpmzvw`) inside its line: the item
 * gets `{ threadId, value }`, and a token no item claims stays text. `markdown.code:<language>` draws a closed fenced block
 * of that language (`mermaid`) in place of its code: the item gets `{ threadId, language, text }`, and a block no item
 * claims stays code. `timeline.part:<kind>` draws a message's `Extension`
 * part of that kind in place of the message's text: the item gets `{ threadId, messageId, at, data }`, `data` the part's
 * JSON as text.
 */
export const SlotName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-zA-Z0-9-]*)+(:[A-Za-z0-9._-]+)?$/))
export type SlotName = typeof SlotName.Type

/** One place a plugin can put UI: its name, the params each item gets as `IslandParams`, and where it draws. */
interface SlotCatalogEntry {
  readonly name: string
  readonly params: ReadonlyArray<string>
  readonly what: string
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
  { name: 'shell.rail-foot', params: ['compact'], what: "The left rail's foot: one 30 px square each; the phone menu's rows. Takes Command items." },
  {
    name: 'shell.rail-projects',
    params: ['compact'],
    what: "Under the left rail's + after a hairline: one place per project or space (a layout plugin's project tiles); the phone menu's rows.",
  },
  { name: 'shell.phone-lead', params: [], what: "The phone top bar's start." },
  { name: 'shell.threads', params: ['threadId'], what: "The sidebar: the thread list, then the plugins' sections." },
  { name: 'shell.phone-landing', params: [], what: "The phone's landing page." },
  { name: 'shell.overlays', params: [], what: 'Settings, the palette, the shortcuts sheet, menus and the page dialog.' },
  { name: 'shell.statusbar', params: [], what: "The status row's container." },
  { name: 'sidebar.sections', params: [], what: 'Sections under the thread list.' },
  {
    name: 'threads.list-head',
    params: ['project'],
    what: "Over the thread list's search: a head for the list's project (`''` for every project); one drawn for a project replaces the picker.",
  },
  { name: 'threads.list-foot', params: ['project'], what: "Under the thread list's rows, for the list's project (`''` for every project)." },
  { name: 'statusbar.items', params: ['threadId'], what: "The status row's chips (accounts, keep-awake, portals); the row wraps." },
  { name: 'palette.actions', params: [], what: "The palette's plugin actions." },
  { name: 'settings.sections', params: [], what: 'One Settings page each (contribute a SettingsSection, not a SlotItem).' },
  { name: 'thread.header', params: ['threadId'], what: "A thread panel's top bar." },
  { name: 'thread.header.lead', params: ['threadId', 'context'], what: "The top bar's start group (ports); `context`: where the context column stands." },
  {
    name: 'thread.header.actions',
    params: ['threadId', 'context'],
    what: "The top bar's end group; menu-placed items, those past five and a phone's unpinned ones fold into the ⋯. `context`: column, folded or strip.",
  },
  { name: 'thread.body', params: ['threadId'], what: "A thread panel's body, around the timeline." },
  {
    name: 'thread.composer',
    params: ['threadId', 'reader'],
    what: 'The composer card; `reader` is `comment` or `view` for a person who may not send, whose line (`core:reader`) an item may replace.',
  },
  { name: 'thread.composer.attachments', params: ['threadId'], what: "The composer card's attachment row, above the draft." },
  { name: 'thread.composer.start', params: ['threadId'], what: "The composer card's control row, before the model chip." },
  { name: 'thread.composer.end', params: ['threadId'], what: "The composer card's control row, the model chip, the context ring and Send." },
  { name: 'thread.composer.dock', params: ['threadId', 'context'], what: 'The stack above the composer card: live work, the goal, reminders, plan steps.' },
  {
    name: 'thread.composer.meter',
    params: ['threadId', 'anchor'],
    what: 'The meter line under the composer card: what the thread ran and cost; `anchor` is the card a popover opens above.',
  },
  {
    name: 'thread.composer.popover',
    params: ['threadId', 'popover'],
    what: 'The popover above the focused composer card; draws only the item `page.composer.popover` names.',
  },
  { name: 'thread.start', params: ['threadId'], what: "A new thread's start bar under the composer: folder, workspace, machine." },
  { name: 'thread.rail', params: ['threadId'], what: "The turn rail on the thread panel's right edge." },
  { name: 'thread.replay', params: ['threadId'], what: "Replay mode's dock in the composer's place: the scrubber over the thread's markers." },
  { name: 'thread.context', params: ['threadId'], what: "The context column beside a thread's conversation: the cards plugins declare (ContextCard)." },
  { name: 'thread.row.badges', params: ['threadId', 'inPanel', 'selected'], what: "Beside a thread row's title in the thread list (inline)." },
  { name: 'timeline.card:<tool>', params: ['threadId', 'callId'], what: 'Under every timeline row of that tool.' },
  {
    name: 'timeline.tool.body:<tool>',
    params: ['threadId', 'callId', 'tool', 'input', 'output', 'isError'],
    what: "An opened tool row's body, instead of its JSON.",
  },
  { name: 'timeline.tool.meta', params: ['threadId', 'callId', 'tool', 'at', 'status'], what: "A tool row's end, beside its status." },
  { name: 'timeline.part:<kind>', params: ['threadId', 'messageId', 'at', 'data'], what: "A message's Extension part of that kind, in place of its text." },
  {
    name: 'timeline.message.meta',
    params: ['threadId', 'messageId', 'at', 'excerpt'],
    what: "Beside a message's Copy; an item marked `data-meta-pinned` keeps the row's actions visible without hover.",
  },
  { name: 'timeline.turn.footer', params: ['threadId', 'runId'], what: 'Under a finished turn.' },
  { name: 'timeline.rail.meta', params: ['threadId', 'at'], what: "A turn rail mark's card, beside the turn's kind." },
  { name: 'markdown.inline:<scheme>', params: ['threadId', 'value'], what: 'A `<scheme>:<value>` token inside a message line (inline).' },
  {
    name: 'markdown.code:<language>',
    params: ['threadId', 'language', 'text'],
    what: 'A closed fenced code block of that language, in place of its code; the bar keeps its actions and Copy.',
  },
  {
    name: 'setting.control:<kind>',
    params: ['setting', 'label', 'value', 'kind', 'id', 'invalid', 'requires', 'optional'],
    what: "A settings field of that kind: its `x-kind` word, else its JSON Schema `format` (`secret-ref`), else its shape (`string`, `list`). The first item in its declared order draws; a kind nobody draws falls back to the control for the field's shape.",
  },
]

export { settingControls } from './setting-controls.ts'

/**
 * Where a contribution's code comes from. `Builtin`: a module the page already knows by id (first-party plugins
 * bundled with the shell). `Module`: a prebuilt ES module in the plugin's own folder, read with `ui.module` and
 * imported in the page (trusted plugins); its default export answers `{ component, events }`, an Effect UI component
 * (docs/guide/plugin-author.md §4b). `Frame`: a page from the plugin's folder in a sandboxed iframe
 * that talks only through `postMessage` kernel calls filtered by the plugin's grants (isolated plugins). `Island`: a
 * plugin's Effect UI component, loaded when drawn from its `./ui/*` package export (bundled) or its prebuilt `path`.
 */
/** A panel param's name, as its body reads it from `IslandParams` and a link or `page.panel.open` passes it: `threadId`. */
export const PanelParam = Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]{0,39}$/))

const sources = [
  Schema.TaggedStruct('Builtin', { id: Schema.NonEmptyString }),
  Schema.TaggedStruct('Module', { path: Schema.NonEmptyString }),
  Schema.TaggedStruct('Island', {
    module: Schema.NonEmptyString,
    /**
     * A plugin the page does not bundle (one installed or kept in its own repository) ships the island prebuilt in its
     * `ui/` folder (`ui/panel.js`, built with `@maocode/web/island-build`): the page reads it through `ui.module` and
     * lends it its own `effect`, `@effect/ui`, `@maocode/web-plugin` and `@maocode/design` instances.
     */
    path: Schema.optionalKey(Schema.NonEmptyString),
    /** The stylesheet built beside it (`ui/panel.css`): its atoms, added to the page when the island first loads. */
    style: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.TaggedStruct('Frame', {
    path: Schema.NonEmptyString,
    /**
     * The view state a frame keeps in the address bar, each panel under its own names (`{ view: ['table', 'graph'] }`):
     * each field's allowed words, the first its default, which a link leaves out. The page sends the values with
     * `mao.init` and keeps the ones a `mao.url` asks for only when these words allow them.
     */
    url: Schema.optionalKey(Schema.Record(PanelParam, Schema.NonEmptyArray(Schema.NonEmptyString))),
  }),
] as const
export const UiSource = Schema.Union(sources)
export type UiSource = typeof UiSource.Type

/**
 * A slot item with no code of its own: the page draws it as one of its own controls (a 30 px rail button, a row of the
 * phone's menu) from the item's `title` and `icon`, and a press runs the page command (`page.*`, as a palette row runs
 * one). It loads nothing, so it draws on the first frame, and the TUI, the palette and an agent read what it does from
 * the data. Its `id` is the control's element id (`open-board`), so pick one that is unique on the page.
 */
const CommandSource = Schema.TaggedStruct('Command', {
  command: Schema.String.check(Schema.isPattern(/^page\.[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)*$/)),
  input: Schema.Record(Schema.String, Schema.Json),
})
export type SlotCommand = typeof CommandSource.Type

const Ordering = {
  before: Schema.optionalKey(Schema.Array(Schema.String)),
  after: Schema.optionalKey(Schema.Array(Schema.String)),
  rank: Schema.optionalKey(Schema.Number),
  /** The id of another item in the same slot this item stands in for. */
  replace: Schema.optional(Schema.NonEmptyString),
}

/**
 * Where a panel opens when the palette or `page.panel.open` opens it: `main`, a tab in the focused main group (the
 * default); `left` / `right`, the first tab of that side area; `beside`, a split to the right of the focused thread's
 * group, so the thread stays in view; `bottom`, a tab of the area under the stage (VS Code's Panel: a terminal, logs).
 */
export const PanelPlacement = Schema.Literals(['main', 'left', 'right', 'beside', 'bottom'])
export type PanelPlacement = typeof PanelPlacement.Type

const JsonObject = Schema.Record(Schema.String, Schema.Json)

/**
 * The count a panel kind shows on its rail item and its tab (DSH's Inbox pill): how many things wait in that view. The
 * page calls the query `operation` with `input` (default `{}`) and reads `field`, a dotted path into the answer (default:
 * the answer itself); a whole number is the count and a list counts its rows. It reads the count again on every event of
 * the `watch` subscription (called with `{}`), or every 30 s while the page is visible when the kind names none. Zero
 * draws nothing. `tone`: `accent` (default) for things to look at, `danger` for failures.
 */
export const PanelBadge = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: Schema.optionalKey(JsonObject),
  field: Schema.optionalKey(FieldPath),
  watch: Schema.optionalKey(Schema.NonEmptyString),
  tone: Schema.optionalKey(Schema.Literals(['accent', 'danger'])),
})
export type PanelBadge = typeof PanelBadge.Type

/**
 * One `SlotItem.when` clause: the slot param `param` `equals` a text, is `not` it, or starts with `prefix` (a thread id's
 * kind, `dsh:`); a missing param reads as ''.
 */
const SlotWhen = Schema.Struct({
  param: Schema.NonEmptyString,
  equals: Schema.optionalKey(Schema.String),
  not: Schema.optionalKey(Schema.String),
  prefix: Schema.optionalKey(Schema.NonEmptyString),
}).check(
  Schema.makeFilter(clause =>
    [clause.equals, clause.not, clause.prefix].filter(value => value !== undefined).length === 1
      ? undefined
      : `a when clause on ${clause.param} names exactly one of equals, not or prefix`,
  ),
)

/** How the page reads a `PanelBadge`'s count from its query's answer. */
export class PanelBadges {
  static readonly countOf = countOf
}

/** The text a `Copy` page command's `field` names in its query's answer, or undefined when the answer has no text there. */
const copiedTextOf = (answer: Schema.Json, field: string): string | undefined => {
  const value = field.split('.').reduce<Schema.Json | undefined>(fieldOf, answer)
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** How the page reads what a `Copy` page command puts on the clipboard. */
export class PageCommandRuns {
  static readonly copiedTextOf = copiedTextOf
}

/** The command id segment a plugin owns: its id with the characters a command id cannot hold dropped (`side-chat` → `sidechat`). */
const pageCommandSegment = (plugin: string) => plugin.toLowerCase().replace(/[^a-z0-9]/gu, '')

/**
 * Templates over one row of a `MentionSource`'s answer: `{title}`, `b:{id}`, `{updatedAt|ago}`. A template whose field is
 * missing or empty is dropped. Formats: `ago` (a time in ms → `3h`), `tail` (a path's last two folders), `words`
 * (`in-progress` → `In progress`).
 */
const MentionTemplates = Schema.Array(Schema.String)

/**
 * How a picked `@<kind>:<target>` reads once it is in a message (DSH's inline references): an icon and a label in the
 * accent colour, a card on hover with what the reference is, and what a click does. Templates fill over the row `read`
 * answers; `{target}` is the token's own target and `{target|name}` its last path segment. A kind whose source declares
 * no `chip` stays plain text.
 */
const MentionChip = Schema.Struct({
  /**
   * The query that reads one target (`{target}` in `input`): the row is the answer, or with `match` the row of the list
   * at `list` whose `match` field is the target. Without it the token names itself; a read that fails or finds no row
   * draws the reference as gone.
   */
  read: Schema.optionalKey(
    Schema.Struct({
      operation: Schema.NonEmptyString,
      input: JsonObject,
      list: Schema.optionalKey(FieldPath),
      match: Schema.optionalKey(FieldPath),
    }),
  ),
  /** The first template that fills is the label (default: the target). */
  label: Schema.optionalKey(MentionTemplates),
  /** Drawn before the label instead of the icon (`/` for a skill, as DSH writes one). */
  prefix: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2))),
  /** The hover card's lines under the label: every template that fills. */
  card: Schema.optionalKey(MentionTemplates),
  /** The row field holding an identity tone (an agent's), drawn as the label's colour on its own wash. */
  tone: Schema.optionalKey(FieldPath),
  /** The page command a click runs (`{target}` in its input: `page.thread.open`); without one a click pins the card. */
  open: Schema.optionalKey(Schema.Struct({ command: Schema.NonEmptyString, input: JsonObject })),
  /**
   * The hover card's buttons, each a page command (`{target}` in its input). `macLabel` is its words on macOS (Show in
   * Finder); `local` offers it only while the page is on the server's own machine, where the window it opens appears.
   */
  actions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        label: Schema.NonEmptyString,
        macLabel: Schema.optionalKey(Schema.NonEmptyString),
        command: Schema.NonEmptyString,
        input: JsonObject,
        local: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
})

/**
 * What a page command does: call an operation, open a panel, or copy a text an operation answers (`Copy`: the query's
 * `field`, a dotted path into its answer, goes onto the page's clipboard, as DSH's Copy URL does). A string value
 * `{threadId}` in `input` or `params` is the focused thread's id and `{input.<field>}` is that field of the command's own
 * input (left out when the input has none), as `ComposerCommand.run` substitutes `{threadId}`.
 */
const PageCommandRun = Schema.Union([
  Schema.TaggedStruct('Operation', { operation: Schema.NonEmptyString, input: JsonObject }),
  Schema.TaggedStruct('OpenPanel', { kind: Schema.NonEmptyString, params: Schema.optionalKey(JsonObject) }),
  Schema.TaggedStruct('Copy', {
    operation: Schema.NonEmptyString,
    input: JsonObject,
    field: FieldPath,
  }),
])

/** One palette row a page command offers: its words and the input it runs the command with. */
const PageCommandRow = Schema.Struct({
  label: Schema.NonEmptyString,
  keywords: Schema.optionalKey(Schema.String),
  input: JsonObject,
  /** `true`: listed only while the query's words start the row's, so the resting palette stays short. */
  onQuery: Schema.optionalKey(Schema.Boolean),
})

/**
 * Palette rows a page command reads from a query, one per row its answer holds (a budget holding runs, a workspace, an
 * account), as a `MentionSource` lists its rows. The palette calls `operation` with `input` (`{threadId}`: the focused
 * thread) only while it is open and a word typed starts one of `keywords`, once per open, never at rest. It reads the
 * rows at `list` (default: the answer itself), keeps those whose `when` field holds something (a non-empty list or text,
 * `true`, a number other than 0) and whose `unless` field holds nothing (a switch still off), labels each with the first `label` template that fills (`Resume runs held by {id}`)
 * and runs the command with `runWith`, whose string values `{field}` are that row's fields. A row is listed while every
 * word typed starts one of its label's or the keywords'.
 */
const PageCommandRows = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: JsonObject,
  list: Schema.optionalKey(FieldPath),
  when: Schema.optionalKey(FieldPath),
  unless: Schema.optionalKey(FieldPath),
  keywords: Schema.NonEmptyString,
  label: Schema.NonEmptyArray(Schema.String),
  runWith: JsonObject,
})

/**
 * One query a `PaletteScope` lists rows from: the page calls `operation` with `input` (a string value `{query}` is what was
 * typed, `{limit}` the rows wanted as a number, `{threadId}` the focused thread) and reads the rows at `list` (default:
 * the answer itself). `target` names the field a pick opens (default: a row that is itself text, a path); the first
 * `label` template that fills is the row's line (default: the target), every `detail` that fills its muted second line.
 */
const PaletteScopeRows = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: JsonObject,
  list: Schema.optionalKey(FieldPath),
  target: Schema.optionalKey(FieldPath),
  label: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  detail: Schema.optionalKey(MentionTemplates),
})

/** A list of rows that need no query, under its own heading: what a scope shows before anything is typed. */
const PaletteScopeRecent = Schema.Struct({ ...PaletteScopeRows.fields, title: Schema.NonEmptyString })

/** A letter a typed `<prefix>:` narrows the palette with; `>` is the palette's own (commands only). */
const PaletteScopePrefix = Schema.String.check(Schema.isPattern(/^[a-z]$/))

/**
 * A tab of the command palette (DSH's Everything / Threads / Messages / Files / Backlog): its rows come from the
 * plugin's own queries, so the tab is there only while the plugin is on. `search` reads the rows for a typed query;
 * `recent` lists rows under its title before anything is typed (Recent threads), in the Everything tab too. `facts`
 * reads more fields for every row at once (`{targets}` in `input` is the list of their targets) and puts the row of its
 * answer whose `match` field is the target under the row's `facts`; the first `state` template that fills is the word
 * the row's mark draws (`working`, `waiting`, `failed`, `done`, `idle`). A pick runs the page command `open`, whose
 * string values `{target}` are the row's target. `prefix` (`t` for `t:`) opens the tab from the query. `needsThread`:
 * listed only while a thread tab is focused, as a file search that reads that thread's workspace.
 */
export const PaletteScope = Schema.TaggedStruct('PaletteScope', {
  plugin: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  prefix: Schema.optionalKey(PaletteScopePrefix),
  /** Where its tab sits after Everything, and its rows in Everything, lowest first. */
  rank: Schema.Number,
  icon: Schema.optionalKey(Schema.String),
  search: PaletteScopeRows,
  recent: Schema.optionalKey(PaletteScopeRecent),
  facts: Schema.optionalKey(Schema.Struct({ operation: Schema.NonEmptyString, input: JsonObject, list: Schema.optionalKey(FieldPath), match: FieldPath })),
  state: Schema.optionalKey(MentionTemplates),
  open: Schema.Struct({ command: CommandSource.fields.command, input: JsonObject }),
  needsThread: Schema.optionalKey(Schema.Boolean),
})

const ThemeColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/iu))

/**
 * One scheme of a theme: an opaque colour per dshfiles role (`plugin-ui/src/theme/theme-definition.ts` `ROLE_GUIDE`, so a
 * dshfiles theme ports as is; `@maocode/design/theme` places them on the semantic colors and fits text to AA), and an
 * optional decoration drawn behind the conversation: `module` is a bundled plugin's `./theme/*` export whose `decorate`
 * mounts the picture `name` names. `animation` says it animates and draws at most `fps` frames a second (its budget: the
 * frame rate the person picks beside Motion caps it further); the page lets it move unless the person turned Motion off
 * or the system asks for reduced motion, and the decoration draws its still picture otherwise
 * (`docs/guide/animated-themes.md`).
 */
const ThemeAnimation = Schema.Struct({
  fps: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
  /** Its scene keeps moving (fish swim, dunes drift), not only shimmering in place: the theme picker marks it Animated. */
  continuous: Schema.Boolean,
})

const ThemeSchemeColors = Schema.Struct({
  colors: Schema.Struct({
    bg: ThemeColor,
    panel: ThemeColor,
    raised: ThemeColor,
    selected: ThemeColor,
    line: ThemeColor,
    border: ThemeColor,
    borderStrong: ThemeColor,
    strong: ThemeColor,
    faint: ThemeColor,
    muted: ThemeColor,
    text: ThemeColor,
    accent: ThemeColor,
    onAccent: ThemeColor,
    success: ThemeColor,
    warning: ThemeColor,
    danger: ThemeColor,
    info: ThemeColor,
  }),
  decoration: Schema.optionalKey(Schema.Struct({ module: Schema.NonEmptyString, name: Schema.NonEmptyString, animation: Schema.optionalKey(ThemeAnimation) })),
})

/**
 * A theme the web UI offers in Settings › Appearance (dshfiles' gallery): its id is the `web.theme` name that picks it
 * and the `data-theme` the page paints. A scheme it leaves out keeps the default palette there. `provenance` names where
 * its colours and pictures come from and under which licence.
 */
const ThemeEntry = Schema.TaggedStruct('Theme', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/u)),
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  provenance: Schema.Struct({ source: Schema.NonEmptyString, license: Schema.NonEmptyString }),
  light: Schema.optionalKey(ThemeSchemeColors),
  dark: Schema.optionalKey(ThemeSchemeColors),
}).check(Schema.makeFilter(theme => (theme.light === undefined && theme.dark === undefined ? 'a theme paints light, dark or both' : undefined)))

/**
 * One action a panel's view offers as a whole (VS Code's view title actions, JetBrains' tool window toolbar): the page
 * command it runs with `input`, its title (the button's name and tip) and an icon the page knows. Where the panel sits
 * picks the bar: the view's own title row in the main area and on a phone, the sidebar's title bar in a sidebar. The bar
 * draws the `primary` ones as icon buttons, in this order, as many as it holds (two in a sidebar), and folds the rest
 * into its ⋯ menu; one whose command cannot run now stays drawn, dimmed, its tip saying why.
 */
const PanelAction = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u)),
  title: Schema.NonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  command: Schema.String.check(Schema.isPattern(/^page(\.[a-z][a-z0-9]*){2,}$/)),
  input: Schema.optionalKey(JsonObject),
  primary: Schema.optionalKey(Schema.Boolean),
})
export type PanelAction = typeof PanelAction.Type

/**
 * The context menus a plugin adds entries to, each with the facts its input templates may name: a tab's (also the
 * thread's ⋯ in its header; `{threadId}` is empty on a tab that is not a thread), a thread list row's, a message's ⋯
 * (`{text}` its first 500 characters, `{title}` its first line cut to 120), and a changed or produced file's row.
 */
export const menuFacts = {
  tab: ['panel', 'threadId'],
  'thread.row': ['threadId'],
  message: ['threadId', 'messageId', 'text', 'title'],
  file: ['path', 'threadId'],
} as const satisfies Record<string, ReadonlyArray<string>>
export type MenuName = keyof typeof menuFacts

/** The `{name}` templates in a JSON value's strings, at any depth. */
const templateNames = (value: Schema.Json): ReadonlyArray<string> => {
  if (typeof value === 'string') return [...value.matchAll(/\{([A-Za-z]+)\}/gu)].flatMap(match => (match[1] === undefined ? [] : [match[1]]))
  if (Array.isArray(value)) return value.flatMap(templateNames)
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(templateNames) : []
}

/**
 * One entry a plugin adds to a context menu (VS Code's `menus`, opencode's `MenuItem`): its words, an icon the page knows,
 * and the page command it runs with `input`, whose `{fact}` templates the menu fills from what it is open on. The menu
 * sorts the entries by `group` (`open`, `copy`, `move`, then `plugin`, the default), `rank` and id, after its own; an
 * entry whose template names a fact the menu has empty right now (a tab that is not a thread) is left out.
 */
const MenuItem = Schema.TaggedStruct('MenuItem', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  menu: Schema.Literals(['tab', 'thread.row', 'message', 'file']),
  title: Schema.NonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.Literals(['open', 'copy', 'move', 'plugin'])),
  rank: Schema.optionalKey(Schema.Number),
  command: CommandSource.fields.command,
  input: JsonObject,
}).check(
  Schema.makeFilter(item => {
    const known: ReadonlyArray<string> = menuFacts[item.menu]
    const unknown = templateNames(item.input).filter(name => !known.includes(name))
    return unknown.length === 0 ? undefined : `the ${item.menu} menu has no {${unknown.join('}, {')}}; it fills ${known.map(name => `{${name}}`).join(', ')}`
  }),
)

/** A UI contribution as data: what `ui.contributions` lists, so the TUI and the palette can reflect it too. */
/** The facts a `PathOpener`'s input templates may name. */
const pathOpenerFacts: ReadonlyArray<string> = ['path', 'line', 'threadId']

/**
 * What opens a workspace file an answer links to (`[the file](src/a.ts:42)`; opencode's `LinkHandler`, matched by data
 * instead of a function): the page command it runs with `input`, whose `{path}`, `{line}` (a number, left out when the
 * link names none) and `{threadId}` the page fills. Of the openers whose `extensions` (without the dot; none: any file)
 * claim the path, the highest `priority` (default 0) runs; with none the path stays code, as before any opener.
 */
const PathOpener = Schema.TaggedStruct('PathOpener', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  title: Schema.NonEmptyString,
  command: CommandSource.fields.command,
  input: JsonObject,
  extensions: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]{1,16}$/u)))),
  priority: Schema.optionalKey(Schema.Number),
}).check(
  Schema.makeFilter(opener => {
    const unknown = templateNames(opener.input).filter(name => !pathOpenerFacts.includes(name))
    return unknown.length === 0 ? undefined : `a path opener fills {path}, {line} and {threadId}, not {${unknown.join('}, {')}}`
  }),
)

/** The facts a `CodeBlockAction`'s input templates may name. */
const codeBlockFacts: ReadonlyArray<string> = ['text', 'language', 'threadId']

/**
 * A button in the bar of a fenced code block, before its Copy (opencode's `CodeBlockAction`, a page command instead of a
 * function): "Run in terminal" for `sh`. It shows on the blocks whose language (lowercase, as the fence names it) is one
 * of `languages`, once the closing fence arrives, so it never acts on half a block; `{text}`, `{language}` and
 * `{threadId}` in `input` are filled from the block, and an action naming a thread is left out where the text is in none.
 * Buttons sort by `rank` (default 0), then plugin and id.
 */
const CodeBlockAction = Schema.TaggedStruct('CodeBlockAction', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  title: Schema.NonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  languages: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9+-]{0,31}$/u))),
  command: CommandSource.fields.command,
  input: JsonObject,
  rank: Schema.optionalKey(Schema.Number),
}).check(
  Schema.makeFilter(action => {
    const unknown = templateNames(action.input).filter(name => !codeBlockFacts.includes(name))
    return unknown.length === 0 ? undefined : `a code block action fills {text}, {language} and {threadId}, not {${unknown.join('}, {')}}`
  }),
)

export const UiContribution = Schema.Union([
  ThemeEntry,
  MenuItem,
  PathOpener,
  CodeBlockAction,
  StatusItemEntry,
  ContextCardEntry,
  Schema.TaggedStruct('PanelKind', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    title: Schema.NonEmptyString,
    /** One line saying what the view shows, where a list of views offers it (the new tab's launcher). */
    description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    icon: Schema.optionalKey(Schema.String),
    /** `false`: one instance at most; opening it again focuses the open one. Default true. */
    multiple: Schema.optionalKey(Schema.Boolean),
    /**
     * `true`: the shell offers the panel a tab in the left sidebar's rail once per device; the person can close or move
     * it like any tab. Default false.
     */
    rail: Schema.optionalKey(Schema.Boolean),
    /**
     * `true`: a view of one thread offered as an icon at the end of every thread's header (VS Code's editor title
     * actions), opening it on that thread (`params.threadId`). Default false.
     */
    threadLauncher: Schema.optionalKey(Schema.Boolean),
    /**
     * The params the body reads (`IslandParams`): `['threadId']` for a view of one thread. Opening the kind from the
     * palette or `page.panel.open` fills a declared `threadId` the caller left out from the focused thread (its palette
     * row is listed only while a thread is focused); other params are the caller's (`page.panel.open { kind, params }`).
     */
    params: Schema.optionalKey(Schema.Array(PanelParam)),
    /**
     * The params the view cannot open without (one plugin's page needs `plugin`): the palette, the new tab's launcher and
     * the rail `+` never offer it bare, and `page.panel.open` without one refuses, naming it. It opens from a link or a row
     * that names the value. `threadId` needs no entry here: a kind that reads it is filled from the focused thread.
     */
    needs: Schema.optionalKey(Schema.Array(PanelParam)),
    /**
     * The param that makes two panels of this kind distinct: opening one whose value is open focuses it. Default: the
     * first of `params`. A panel whose value is empty or missing always opens a new tab.
     */
    instanceKey: Schema.optionalKey(PanelParam),
    /**
     * `true`: opening an instance that is already open merges the opener's params over its own and counts the reopen in
     * its `reopened` param, so its body mounts again even when nothing else changed (a browser told to load an address,
     * or to reload the one it shows). Default: an open naming params replaces the open panel's, one naming none focuses it.
     */
    retargets: Schema.optionalKey(Schema.Boolean),
    opensIn: Schema.optionalKey(PanelPlacement),
    /** The palette row's words, when they are not `Open <title>`. */
    paletteLabel: Schema.optionalKey(Schema.NonEmptyString),
    /** Other words a person may search for it by (`jj git commits` for a VCS graph): the palette and the launcher match them. */
    keywords: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    /** `true`: a tab strip's `+` opens this view in the strip's group (a launcher of views); without one, `+` is New thread. */
    newTab: Schema.optionalKey(Schema.Boolean),
    /** How many things wait in this view, drawn as a pill on its rail item, its tab and its launcher row. */
    badge: Schema.optionalKey(PanelBadge),
    /** What the view offers as a whole, drawn by the frame on its title row, or its sidebar's bar in a sidebar; at most eight. */
    actions: Schema.optionalKey(Schema.Array(PanelAction).check(Schema.isMaxLength(8))),
    source: UiSource,
  }).check(
    Schema.makeFilter(kind =>
      kind.instanceKey === undefined || (kind.params ?? []).includes(kind.instanceKey)
        ? undefined
        : `instanceKey ${kind.instanceKey} is not one of the panel's params; declare it in params`,
    ),
    Schema.makeFilter(kind => {
      const missing = (kind.needs ?? []).filter(param => !(kind.params ?? []).includes(param))
      return missing.length === 0 ? undefined : `needs ${missing.join(', ')} is not one of the panel's params; declare it in params`
    }),
  ),
  Schema.TaggedStruct('SlotItem', {
    plugin: Schema.NonEmptyString,
    slot: SlotName,
    id: Schema.NonEmptyString,
    title: Schema.optionalKey(Schema.String),
    icon: Schema.optionalKey(Schema.String),
    ...Ordering,
    /**
     * When the item draws, as data the shell reads from the slot's params before it loads the item's code
     * (`slotWhenHolds`): every clause holds. Default: always. An item that has nothing to say for some params says so
     * here instead of loading to draw nothing.
     */
    when: Schema.optionalKey(Schema.NonEmptyArray(SlotWhen)),
    /**
     * Stays drawn in its bar when the slot folds the rest into a menu (a phone's thread header): for a small item whose
     * being drawn is its work, such as the watching chip that renews this page's watch. Default false.
     */
    pinned: Schema.optionalKey(Schema.Boolean),
    /**
     * Operation ids the item's body reads: the page leaves the item out while one is not served by an enabled plugin, so
     * a slot never draws a control whose list is gone (golden rule 1: the field then falls back to its generic control).
     * Nothing served is known yet: the item does not draw either, so a first frame shows a working control, never an
     * empty picker.
     */
    requires: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /**
     * The `setting.control:<kind>` a settings field draws instead while this item's `requires` is not served: a
     * `SettingControl`'s declared fallback (`x-fallback` on a field overrides it). Other slots ignore it; the field then
     * draws that kind's control, and only with none declared the control for its shape.
     */
    fallback: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))),
    /**
     * Where a budgeted slot (the thread header) draws the item. `bar` (default): in the bar while the slot's budget lasts,
     * then in its menu. `menu`: always in the slot's menu (the thread's ⋯), on every width, taking none of the budget: for
     * an action a person reaches for now and then (open in an editor, run a script), as VS Code's editor title keeps its
     * `navigation` group in the bar and the rest in its `…`. An item that only matters while it has news (changes to
     * review, revisions to land, someone else watching) stays `bar` and draws nothing without it.
     */
    placement: Schema.optionalKey(Schema.Literals(['bar', 'menu'])),
    /**
     * Offered, not drawn, until a person adds it (the status bar's items menu writes `web.regions` › `shown`): for an item
     * that spends machine time while it draws, such as a host reading polled every few seconds. Default false.
     */
    hiddenByDefault: Schema.optionalKey(Schema.Boolean),
    source: Schema.Union([...sources, CommandSource]),
  }),
  /**
   * The control a settings form draws for a field of `kind`, in place of the control for its shape: the shell's IdPicker
   * is the default for `model`, `account` and `secret`, contributed like any plugin's, and a plugin replaces it or adds a
   * kind of its own (`theme`, `cron`). A field's kind is its `x-kind` word, else its JSON Schema `format` (`secret-ref`),
   * else its shape (`string`); the first item in the slot's declared order draws. The page draws the `source` with the
   * field's `setting`, `label` and `value` (as JSON text) and the other slot params as `IslandParams`, and the control
   * reports a pick with `IslandEvents.SettingChanged`. A field whose kind no item draws falls back to the control for its
   * shape.
   */
  Schema.TaggedStruct('SettingControl', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    /** The field kind this control draws: an `x-kind` word, a JSON Schema `format`, or a shape (`string`, `list`). */
    kind: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
    title: Schema.optionalKey(Schema.String),
    ...Ordering,
    /**
     * Operation ids this control's list comes from: the page leaves the control out while one is not served, so the field
     * falls back to another control instead of an empty picker (golden rule 1).
     */
    requires: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /**
     * The control a field of this kind draws while this one cannot (an operation in `requires` is not served): another
     * `setting.control:<kind>`, so a picker can name the plain field it degrades to (`cron-picker` → `cron-text`). A
     * field's own `x-fallback` annotation overrides it; with neither, the field draws the control for its shape.
     */
    fallback: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))),
    source: UiSource,
  }),
  /**
   * One page of Settings (DSH's settings shell): listed only while its plugin is on, under `group` (`harness`: about
   * maocode itself, `plugins`: one plugin's feature) and the heading `category` names, found by its `title`, `keywords`
   * and `description` and by its plugin's settings. The page draws the `source` (an island with no props) and, under
   * the plugin's first section, that plugin's settings as a form from their Schema; a plugin with settings and no
   * section gets that form as a section of its own.
   */
  Schema.TaggedStruct('SettingsSection', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    title: Schema.NonEmptyString,
    group: Schema.Literals(['harness', 'plugins']),
    category: Schema.optionalKey(SettingsCategory),
    icon: Schema.optionalKey(Schema.String),
    keywords: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    /** Order inside its heading, lowest first; ties keep `ui.contributions` order. */
    rank: Schema.optionalKey(Schema.Number),
    /**
     * A panel kind the row opens in the layout instead of drawing a section in Settings (DSH's Agent directory ↗); such a
     * row ends with ↗ and needs no `source`.
     */
    opens: Schema.optionalKey(Schema.NonEmptyString),
    /** What draws the section; omitted for a row that only `opens` a panel. */
    source: Schema.optionalKey(UiSource),
    /**
     * Setting keys the `source` draws as its own control (`sessions.sources` as a toggle list): the form under it leaves
     * them out, so one setting is never drawn twice. The settings search still finds and edits them.
     */
    draws: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /**
     * What this section repairs, as the tags an error or an empty state carries (`AgentModelMissing`): a failure or an
     * empty list naming one draws a button that opens this section (`page.settings.section`), so no view hard-wires
     * which plugin's page fixes what.
     */
    fixes: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  }),
  /**
   * How the timeline draws one tool's row, as data so the row draws with no chunk: its label and icon, the one line
   * that sums up the call (`summary`) and the one that sums up its answer (`result`). Each is a list of templates over
   * the call, `{input.path}` or `exit {output.exitCode}` (a path's `.length` counts a list); the first whose every
   * field is there is drawn. The plugin that owns the tool contributes it, core tools included (PRINCIPLES 11); a tool
   * nobody describes gets the generic row. What the opened row shows is the `timeline.tool.body:<tool>` slot.
   */
  Schema.TaggedStruct('ToolView', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    /** The operation id the call names (`fs.read`, `shell.run`). */
    tool: Schema.NonEmptyString,
    label: Schema.NonEmptyString,
    icon: Schema.optionalKey(Schema.String),
    summary: Schema.optionalKey(Schema.Array(Schema.String)),
    result: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * How a run of consecutive calls names this tool's share (DSH's process groups): `Ran` 2 `commands`, `read` 1
     * `file`. Tools with the same three words count together; a tool without one counts as a tool called.
     */
    activity: Schema.optionalKey(Schema.Struct({ verb: Schema.NonEmptyString, one: Schema.NonEmptyString, many: Schema.NonEmptyString })),
  }),
  /**
   * A command the composer's `/` and `+` menus offer (DSH's slash commands): `/<slash>` with its title and a line on what
   * it does, under its `section` (`thread`: about this thread, beside it; `commands`; `mcp`: MCP servers). It runs a page
   * command (`page.*`, as the palette runs one) or an operation whose input names the focused thread as `{threadId}`.
   * The REPL and the TUI run the operation (`run`, or `terminal` where `run` is a page command): words typed after the
   * name are that operation's `mao` flags and arguments over the declared input, and `opens` names the answer's field
   * holding the thread the terminal moves to (a fork, a handoff, a rewound conversation).
   */
  Schema.TaggedStruct('ComposerCommand', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    slash: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/)),
    title: Schema.NonEmptyString,
    description: Schema.optionalKey(Schema.String),
    /** An icon name the page knows (`iconMasks`: `plan`, `chat`, `archive`…); a generic mark otherwise. */
    icon: Schema.optionalKey(Schema.String),
    section: Schema.Literals(['thread', 'commands', 'mcp']),
    run: Schema.Union([
      Schema.TaggedStruct('Page', { command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) }),
      Schema.TaggedStruct('Operation', { operation: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) }),
    ]),
    /** The operation a terminal runs where `run` is a page command (`/rewind` opens a panel on the page). */
    terminal: Schema.optionalKey(Schema.TaggedStruct('Operation', { operation: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) })),
    /** The answer's dotted field holding the thread a terminal moves to once the operation answered (`id`, `handoff.threadId`). */
    opens: Schema.optionalKey(FieldPath),
    /** `true`: offered only once the thread exists (an operation on it); a new thread's menu leaves it out. */
    needsThread: Schema.optionalKey(Schema.Boolean),
    /** `true`: also offered in the composer's ⋯ menu beside the model (DSH's more actions), under its `title`. */
    more: Schema.optionalKey(Schema.Boolean),
  }),
  /**
   * A typed page command a plugin adds beside the shell's own (golden rule 12): `page.<plugin>.<name>`, with the input
   * it takes as JSON Schema (`pageCommandInput`), who may run it, its palette rows and what it does. The palette lists
   * its rows, a WebMCP tool of the same name exists when `authority` is `any`, and a replay or a test runs it by id;
   * none of them knows the plugin. `human`: a person decides it (an agent is refused), as for the shell's own sends.
   */
  /**
   * What the composer's `@` offers for one mention kind (DSH's reference sources): the page calls the query `operation`
   * with `input` (a string value `{query}` is what was typed after the `@`, `{threadId}` the focused thread, `{limit}` the
   * rows wanted, as a number), reads the rows at `list` (a dotted path; default: the answer itself) and draws each with
   * the templates. A pick inserts `@<kind>:<target>`, which the plugin that owns the kind resolves for the agent
   * (`agent.context.inject`). `layout: 'paths'`: the rows are paths, drawn as a file under its folder, and a folder is
   * stepped into. Listed only while the plugin is on.
   */
  Schema.TaggedStruct('MentionSource', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    kind: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,23}$/)),
    /** A one-letter prefix that narrows the list to this kind (`@t:` for threads). */
    alias: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z]$/))),
    /** The section head its rows sit under; two sources with one title share it (`Threads and files`). */
    title: Schema.NonEmptyString,
    icon: Schema.optionalKey(Schema.String),
    /** The row field naming the row's own icon (an agent's glyph), drawn when the page knows that name; else the label's initial. */
    iconField: Schema.optionalKey(FieldPath),
    /** Where its rows sit in a bare `@` list, lowest first. */
    rank: Schema.Number,
    /** How many rows a bare `@` shows (default 6); a typed prefix always shows 6. */
    bare: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 24 }))),
    operation: Schema.NonEmptyString,
    input: JsonObject,
    list: Schema.optionalKey(FieldPath),
    layout: Schema.optionalKey(Schema.Literals(['rows', 'paths'])),
    /** The field a token names; required for `rows`, a `paths` row is its own target. */
    target: Schema.optionalKey(FieldPath),
    /** The first template that fills is the row's label (default: the target). */
    label: Schema.optionalKey(MentionTemplates),
    /** Every template that fills, joined by ` · `: the muted rest of the line. */
    detail: Schema.optionalKey(MentionTemplates),
    /** The first that fills, drawn muted after the label (`b:k3f9`). */
    handle: Schema.optionalKey(MentionTemplates),
    /** The words a typed query is ranked against (default: the label). */
    search: Schema.optionalKey(MentionTemplates),
    /** `true`: offered only in a thread that exists, and never the focused thread itself as a target. */
    needsThread: Schema.optionalKey(Schema.Boolean),
    /** Rows where any `field` holds its `equals` are left out (an agent turned off, or one this machine cannot run). */
    skip: Schema.optionalKey(Schema.Array(Schema.Struct({ field: FieldPath, equals: Schema.Json }))),
    chip: Schema.optionalKey(MentionChip),
  }).check(
    Schema.makeFilter(source =>
      source.layout === 'paths' || source.target !== undefined
        ? undefined
        : `mention source ${source.id} lists rows: name the field its token targets in target`,
    ),
  ),
  PaletteScope,
  /**
   * One kind of object a list row stands for (a thread, a run, a backlog item), as Raycast's action panel knows the
   * selected item: with such a row focused, Mod+. (or ⌘K's first group) lists the kind's `rowActions` whose input takes
   * one of `fields` as a required text, with the row's id filled in. The row carries its id in `attribute` (after
   * `prefix`, when the attribute holds more), so no view writes code for it.
   */
  Schema.TaggedStruct('RowKind', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    kind: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,23}$/)),
    title: Schema.NonEmptyString,
    attribute: Schema.String.check(Schema.isPattern(/^(id|data-[a-z][a-z0-9-]*)$/)),
    prefix: Schema.optionalKey(Schema.String),
    /** The `data-part` inside the row that names it for the palette's heading (`row-title`); default: its first line. */
    labelPart: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))),
    fields: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]{0,39}$/))),
    /**
     * The operations a row of this kind offers, in order (the first two answer Enter and Mod+Enter): a curated list,
     * at most eight, as Raycast's action panel and Linear's context menu keep to what one acts on every day.
     */
    rowActions: Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(8)),
  }),
  Schema.TaggedStruct('PageCommand', {
    plugin: Schema.NonEmptyString,
    id: Schema.String.check(Schema.isPattern(/^page(\.[a-z][a-z0-9]*){2,}$/)),
    title: Schema.NonEmptyString,
    description: Schema.NonEmptyString,
    /** The JSON Schema (draft 2020-12) of the command's input object. */
    input: JsonObject,
    authority: Schema.Literals(['human', 'any']),
    readOnly: Schema.optionalKey(Schema.Boolean),
    destructive: Schema.optionalKey(Schema.Boolean),
    /** `true`: it acts on the focused thread; its rows are listed and it runs only while a thread tab is focused. */
    needsThread: Schema.optionalKey(Schema.Boolean),
    /**
     * Default keys that run it with `{}` (opencode's `Command.bind`), in the shell's grammar: a chord holding `Mod` or
     * `Alt` (`Mod+Shift+D`, `Alt+1`), or a go-to sequence (`G B`: G, then B). The shell answers them after its own and
     * lists them on its shortcut sheet; a key the page keeps, or that two plugins claim, is dropped and the sheet says so.
     */
    keys: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isPattern(/^(?:(?:Mod\+(?:Alt\+)?(?:Shift\+)?|Alt\+(?:Shift\+)?)[A-Z0-9]|G [A-Z])$/u))).check(
        Schema.isMaxLength(2),
      ),
    ),
    run: PageCommandRun,
    palette: Schema.optionalKey(Schema.Array(PageCommandRow)),
    rows: Schema.optionalKey(PageCommandRows),
  }).check(
    Schema.makeFilter(command =>
      command.id.startsWith(`page.${pageCommandSegment(command.plugin)}.`)
        ? undefined
        : `a page command of ${command.plugin} is named page.${pageCommandSegment(command.plugin)}.<name>`,
    ),
  ),
])
export type UiContribution = typeof UiContribution.Type
export type ToolView = Extract<UiContribution, { readonly _tag: 'ToolView' }>
export type ComposerCommand = Extract<UiContribution, { readonly _tag: 'ComposerCommand' }>
export type PageCommand = Extract<UiContribution, { readonly _tag: 'PageCommand' }>
export type SettingsSection = Extract<UiContribution, { readonly _tag: 'SettingsSection' }>
export type MentionSource = Extract<UiContribution, { readonly _tag: 'MentionSource' }>
export type RowKind = Extract<UiContribution, { readonly _tag: 'RowKind' }>
export type ThemeContribution = Extract<UiContribution, { readonly _tag: 'Theme' }>
export type MenuItem = Extract<UiContribution, { readonly _tag: 'MenuItem' }>
export type PathOpener = Extract<UiContribution, { readonly _tag: 'PathOpener' }>
export type CodeBlockAction = Extract<UiContribution, { readonly _tag: 'CodeBlockAction' }>
export type StatusItem = Extract<UiContribution, { readonly _tag: 'StatusItem' }>
export type ContextCard = Extract<UiContribution, { readonly _tag: 'ContextCard' }>
export type PaletteScope = typeof PaletteScope.Type
export type MentionChip = typeof MentionChip.Type

export const uiContributions = defineOperation({
  id: 'ui.contributions',
  kind: 'query',
  description:
    "The UI plugins contribute: panel kinds (dockable views, with the params they open on and where they open), slot items (named places such as thread.header.actions or statusbar.items) with their order constraints and where their code loads from, tool row views, Settings pages, the composer's `/` commands, its `@` mention sources, the row kinds a list's focused row stands for, typed page commands (`page.<plugin>.<name>`), context menu entries that run one, what opens a file path an answer links to, and themes (colours per scheme and an optional decoration). Plugins add entries with `contributeUi`. Read-only.",
  input: Schema.Struct({ slot: Schema.optionalKey(SlotName) }),
  output: Schema.Array(UiContribution),
})

export const uiStatusItems = defineOperation({
  id: 'ui.statusItems',
  kind: 'query',
  description:
    "The plugins' status items (`StatusItem` in `ui.contributions`) that have a text now, in declared order: each item's query read and its label filled, the words the web status bar draws. The TUI status line and `mao status` show these. Read-only.",
  input: Schema.Struct({}),
  output: Schema.Array(StatusItemText),
})

/** `ui.statusItems` read through the kernel by operation id, so the layout serves it without knowing any plugin's query. */
export const statusItemsImpl = contribute(uiStatusItems).impl({
  name: 'status-items',
  strength: 'default',
  run: () => Effect.flatMap(Kernel, kernel => StatusItems.read((operation, input) => kernel.invokeEncoded(operation, input))),
})

export const uiContextCards = defineOperation({
  id: 'ui.contextCards',
  kind: 'query',
  description:
    "The cards of a thread's context column (`ContextCard` in `ui.contributions`) that have something to say now: each card's query read for the thread, the ones that need you first (with why), then by rank, each with its one-line summary, what changed since you last read the thread, its rows and its actions. The web column, the phone's status strip and the TUI show these. Read-only.",
  input: Schema.Struct({
    threadId: Schema.NonEmptyString.annotate({ description: 'Thread id, as `mao threads list` prints it.' }),
    since: Schema.optionalKey(
      Schema.Number.annotate({ description: 'Epoch ms the viewer last read the thread (`threads.seen` `at`): what each card counts as new. Omit for none.' }),
    ),
  }),
  output: Schema.Array(ContextCardView),
})

/** `ui.contextCards` read through the kernel by operation id, so the layout serves it without knowing any plugin's query. */
export const contextCardsImpl = contribute(uiContextCards).impl({
  name: 'context-cards',
  strength: 'default',
  run: input =>
    Effect.flatMap(Kernel, kernel =>
      ContextCards.read((operation, payload) => kernel.invokeEncoded(operation, payload), { threadId: input.threadId, since: input.since ?? null }),
    ),
})

/**
 * Adds a plugin's UI entries to `ui.contributions` (a finalize contribution, like `exposeTools`). Guarded by
 * `whenLoaded`, so a kernel without the layout plugin skips the declaration and still loads the plugin.
 */
export const contributeUi = (options: {
  readonly plugin: string
  readonly entries: ReadonlyArray<UiContribution>
  /** A second contribution of one plugin names its part, so `before` / `after` naming `ui-<plugin>` stay unambiguous. */
  readonly part?: string
}) =>
  whenLoaded(
    contribute(uiContributions).finalize({
      name: options.part === undefined ? `ui-${options.plugin}` : `ui-${options.plugin}-${options.part}`,
      map: (entries, input) =>
        Effect.succeed([...entries, ...options.entries.filter(entry => input.slot === undefined || (entry._tag === 'SlotItem' && entry.slot === input.slot))]),
    }),
  )

export class UiModuleUnavailable extends Schema.TaggedError<UiModuleUnavailable>()('UiModuleUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const uiModule = defineOperation({
  id: 'ui.module',
  kind: 'query',
  description:
    "Read one prebuilt UI file (ES module, CSS or a sandboxed frame's HTML) from a plugin's own folder, with its SHA-256, so a client loads plugin UI over the same channel as every other call (also through the relay). Only files under the plugin's `ui/` directory are served. Read-only.",
  input: Schema.Struct({ plugin: Schema.NonEmptyString, path: Schema.NonEmptyString }),
  output: Schema.Struct({ source: Schema.String, sha256: Schema.String, contentType: Schema.Literals(['text/javascript', 'text/css', 'text/html']) }),
  error: UiModuleUnavailable,
})
