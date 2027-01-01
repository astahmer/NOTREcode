import { defineOperation } from '@notrecode/kernel/operation'
import { compilePatternSync } from '@notrecode/kernel/pattern-sync'
import { Effect, Result, Schema } from 'effect'
import { approvalButtons } from './approval-buttons.ts'
import { ApprovalView } from './approval-view.ts'
import { ContextCard as ContextCardEntry } from './context-cards.ts'
import { DraftSuggestion as DraftSuggestionEntry } from './draft-suggestions.ts'
import { slotPatterns } from './slot-patterns.ts'
import { SettingsCategory } from './settings-category.ts'
import { StatusItem as StatusItemEntry } from './status-items.ts'
import { ThreadBand as ThreadBandEntry } from './thread-bands.ts'
import { FieldPath, IslandSource, PanelBadge, PanelParam, PanelPlacement, SlotName, type uiContributionsId, UiSource } from './ui.ts'

/**
 * Every kind of UI contribution as one union (`UiContribution`) and the `ui.contributions` query that lists them. A
 * reader that draws every kind (the UI host, the palette) decodes with it; a reader that draws one kind imports that
 * kind's own module (`status-items.ts`, `context-cards.ts`, `thread-bands.ts`), and a plugin declares its entries with `contributeUi`
 * from `ui.ts`, so neither loads the kinds it does not use.
 */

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

const JsonObject = Schema.Record(Schema.String, Schema.Json)

/** A pattern that compiles as a JavaScript regular expression (with the `u` flag). */
const RegexSource = Schema.NonEmptyString.check(
  Schema.makeFilter(source => {
    try {
      new RegExp(source, 'u')
      return undefined
    } catch {
      return `${source} is no regular expression`
    }
  }),
)

/**
 * One `SlotItem.when` clause: the slot param `param` `equals` a text, is `not` it, starts with `prefix` (a thread id's
 * kind, `dsh:`), or `matches` a regular expression (a code span shaped like a revision, on `markdown.inline:code`); a
 * missing param reads as ''.
 */
const SlotWhen = Schema.Struct({
  param: Schema.NonEmptyString,
  equals: Schema.optionalKey(Schema.String),
  not: Schema.optionalKey(Schema.String),
  prefix: Schema.optionalKey(Schema.NonEmptyString),
  matches: Schema.optionalKey(
    Schema.NonEmptyString.check(
      Schema.makeFilter(source => {
        if (slotPatterns.has(source)) return undefined
        const pattern = compilePatternSync(source)
        if (Result.isFailure(pattern)) return `${pattern.failure.message} ${pattern.failure.hint}`
        slotPatterns.set(source, pattern.success)
        return undefined
      }),
    ),
  ),
}).check(
  Schema.makeFilter(clause =>
    [clause.equals, clause.not, clause.prefix, clause.matches].filter(value => value !== undefined).length === 1
      ? undefined
      : `a when clause on ${clause.param} names exactly one of equals, not, prefix or matches`,
  ),
)

/** Decode standalone slot declarations through the same boundary as the page. */
const SlotConditions = Schema.NonEmptyArray(SlotWhen)
export const decodeSlotConditions = Schema.decodeUnknownSync(SlotConditions)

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
   * at `list` whose `match` field is the target, where `{targets}` in `input` lists every target of one draw so they
   * read in one call. Without it the token names itself; a read that fails or finds no row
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
  /**
   * The row field holding the glyph its square face wears everywhere else (an agent's `iconMasks` name), drawn before the
   * label so one agent reads the same in a chip, a row and the presence stack; a blank or unknown name draws none.
   */
  glyph: Schema.optionalKey(FieldPath),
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

const PageCommandId = Schema.String.check(Schema.isPattern(/^page(\.[a-z][a-z0-9]*){2,}$/))

const RunControlWhen = Schema.Literals(['approval', 'running'])

/** The `{run.*}` facts each `PageCommand.when` fills. */
const runFacts = {
  approval: ['id', 'intent', 'approval', 'request'],
  running: ['id', 'intent'],
} satisfies Record<typeof RunControlWhen.Type, ReadonlyArray<string>>

/** Why a command's run names a `{run.*}` fact its `when` does not fill, or undefined when it names none it lacks. */
const runFactsRefused = (command: {
  readonly id: string
  readonly when?: typeof RunControlWhen.Type
  readonly run: typeof PageCommandRun.Type
}): string | undefined => {
  const template = command.run._tag === 'OpenPanel' ? { ...command.run.from?.input, ...command.run.params } : command.run.input
  const named = templateNames(template, /\{run\.([A-Za-z]+)\}/gu)
  if (named.length === 0) return undefined
  const when = command.when
  if (when === undefined) return `${command.id} names {run.${named.join('}, {run.')}}: declare the run state it answers (when)`
  const unknown = named.filter(name => !runFacts[when].includes(name))
  return unknown.length === 0
    ? undefined
    : `${command.id} answers when: ${when}, which fills {run.${runFacts[when].join('}, {run.')}}, not {run.${unknown.join('}, {run.')}}`
}

/**
 * An operation an `OpenPanel` run calls first, whose answer says which panel to show (Run in terminal: the server picks
 * the terminal): each of `params` is a field of the answer (a dotted path) handed over as that panel param. The open panel
 * of the kind that already holds the run's params is shown as it is, else a new one opens on them. In `input`,
 * `{open.<param>}` is that param of every open panel of the kind, the one shown last first; `{new.<param>}` is an id the
 * page makes for the panel it may open before the answer (one per param and press, `/^[\w-]{1,64}$/`, `run-` plus a
 * random part), passed to the operation and set as that panel param. A refusal opens nothing and shows as any
 * command's does.
 */
const PanelAnswer = Schema.Struct({ operation: Schema.NonEmptyString, input: JsonObject, params: Schema.Record(Schema.String, FieldPath) })

/**
 * What a page command does: call an operation, open a panel, copy a text an operation answers (`Copy`: the query's
 * `field`, a dotted path into its answer, goes onto the page's clipboard, as DSH's Copy URL does), download the link an
 * operation answers (`Download`: `field` names a `/plugins/…` stream on the app's origin, which the browser saves as a
 * file, as VS Code's explorer Download… does), or tell the page's own
 * islands (`PageEvent`: a `CustomEvent` named `event` on `document`, its `detail` the filled `input`; no server call, so
 * page-local state such as inspect mode flips at once even while the host is busy). A string value
 * `{threadId}` in `input` or `params` is the focused thread's id, `{input.<field>}` is that field of the command's own
 * input (left out when the input has none), as `ComposerCommand.run` substitutes `{threadId}`, and `{run.<fact>}` is a
 * fact of the focused thread's run (`PageCommand.when`). An `OpenPanel` with `toggle` hides the bottom panel instead
 * when it is shown and a panel of the kind there has the focus, so one key shows and hides it (VS Code's Ctrl+`).
 */
const PageCommandRun = Schema.Union([
  Schema.TaggedStruct('Operation', { operation: Schema.NonEmptyString, input: JsonObject }),
  Schema.TaggedStruct('OpenPanel', {
    kind: Schema.NonEmptyString,
    params: Schema.optionalKey(JsonObject),
    from: Schema.optionalKey(PanelAnswer),
    toggle: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct('Copy', {
    operation: Schema.NonEmptyString,
    input: JsonObject,
    field: FieldPath,
  }),
  Schema.TaggedStruct('Download', {
    operation: Schema.NonEmptyString,
    input: JsonObject,
    field: FieldPath,
  }),
  Schema.TaggedStruct('PageEvent', { event: Schema.String.check(Schema.isPattern(/^notre:[a-z][a-z0-9.-]*$/)), input: JsonObject }),
])

/** An `iconMasks` name (the page's glyph set) or a tone the page cannot draw: both fall back to neutral. */
const DisplayName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))

/** One palette row a page command offers: its words and the input it runs the command with. */
const PageCommandRow = Schema.Struct({
  label: Schema.NonEmptyString,
  keywords: Schema.optionalKey(Schema.String),
  input: JsonObject,
  /** `true`: listed only while the query's words start the row's, so the resting palette stays short. */
  onQuery: Schema.optionalKey(Schema.Boolean),
  /** The glyph in the row's plate (`clock`): the page's mask, or none when it does not know the name. */
  icon: Schema.optionalKey(DisplayName),
  /** The word at the row's right edge (`Command`, `Setting`); absent: `Command`. */
  kind: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * The identity slot the row's plate takes (`backlog`, `thread`, `message`, `file`): the page's tone table names the
   * tokens, and a tone it does not know draws the neutral plate. A command about one kind of thing wears that kind's
   * plate (council 2026-12-14: "Add to backlog" was grey on desktop while the same row was tinted on a phone).
   */
  tone: Schema.optionalKey(DisplayName),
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
  /** The field of the answer that names, in words, what the query did not search: the palette says it under the rows. */
  notSearched: Schema.optionalKey(FieldPath),
  target: Schema.optionalKey(FieldPath),
  label: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  /**
   * The row's source, as the first segment of its muted line: the first template that fills (a thread's project, else the
   * machine it ran on). A `detail` line of an age alone (`now`) says nothing about where the row is (council 2026-12-14).
   */
  source: Schema.optionalKey(MentionTemplates),
  detail: Schema.optionalKey(MentionTemplates),
  /**
   * The field that says a row's object sits in its kind's archived state (a thread's `archivedAt`): when its template
   * fills, the row's ⌘K page lists the actions that apply to an archived object and leaves out the ones that undo a state
   * it is not in (council 2026-12-14: Archive and Unarchive were both offered on every thread).
   */
  archived: Schema.optionalKey(Schema.String),
  /**
   * More of `open`'s input, from the row itself: each template filled over the row (a found message's id), left out when
   * it does not fill, so a row without that field still opens.
   */
  open: Schema.optionalKey(Schema.Record(Schema.String, Schema.NonEmptyString)),
})

/** A list of rows that need no query, under its own heading: what a scope shows before anything is typed. */
const PaletteScopeRecent = Schema.Struct({ ...PaletteScopeRows.fields, title: Schema.NonEmptyString })

/**
 * What a scope's tab can create (`PaletteScope.capture`), as data: a typed text becomes one item of the plugin's own
 * domain, with the quick add's columns beside it. The page knows no plugin, so a scope without `capture` offers no create
 * row and no quick add.
 */
const PaletteScopeCapture = Schema.Struct({
  /** The operation the typed title becomes: `input` plus `text` (what was typed) and, from a column row, `status`. */
  operation: Schema.NonEmptyString,
  input: JsonObject,
  /** The answer's items at a path (default: the answer itself). */
  list: Schema.optionalKey(FieldPath),
  /** The row that turns the typed text into an item, beside the scope's rows: its first template that fills is the label. */
  label: Schema.NonEmptyArray(Schema.String),
  /** The row under Actions that opens the quick add, and the quick-add page's title. */
  title: Schema.NonEmptyString,
  /** The quick add's columns, one row each, the first the default: `value` is the `status` its row sends. */
  statuses: Schema.NonEmptyArray(Schema.Struct({ value: Schema.String, label: Schema.NonEmptyString })),
  /** What the quick-add page says while its title is empty. */
  hint: Schema.NonEmptyString,
  /**
   * One made item's row, under the scope's title: its first template that fills over the item is the label, every `detail`
   * template that fills the line beside it. The row opens the scope's `open` on the item's `search.target` field.
   */
  made: Schema.Struct({ label: Schema.NonEmptyArray(Schema.String), detail: Schema.optionalKey(MentionTemplates) }),
})

/** A letter a typed `<prefix>:` narrows the palette with; `>` is the palette's own (commands only). */
const PaletteScopePrefix = Schema.String.check(Schema.isPattern(/^[a-z]$/))

/**
 * A tab of the command palette (DSH's Everything / Threads / Messages / Files / Backlog): its rows come from the
 * plugin's own queries, so the tab is there only while the plugin is on. `search` reads the rows for a typed query;
 * `recent` lists rows under its title before anything is typed (Recent threads), in the Everything tab too. `facts`
 * reads more fields for every row at once (`{targets}` in `input` is the list of their targets) and puts the row of its
 * answer whose `match` field is the target under the row's `facts`; the first `state` template that fills is the word
 * the row's mark draws (`working`, `waiting`, `failed`, `done`, `idle`). A pick runs the page command `open`, whose
 * string values `{target}` are the row's target, with the fields `search.open` or `recent.open` fill from the row. `prefix` (`t` for `t:`) opens the tab from the query. `needsThread`:
 * listed only while a thread tab is focused, as a file search that reads that thread's workspace. `capture` lets the tab
 * create: a typed text becomes an item of the plugin's own domain, and its title row opens a quick add over its columns.
 */
export const PaletteScope = Schema.TaggedStruct('PaletteScope', {
  plugin: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  prefix: Schema.optionalKey(PaletteScopePrefix),
  /** Where its tab sits after Everything, and its rows in Everything, lowest first. */
  rank: Schema.Number,
  icon: Schema.optionalKey(Schema.String),
  /** What its rows are, as the palette's right-hand word (`Thread`, `Message`); absent: its `title`. */
  kind: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * The identity slot its rows' glyph plates take (`thread`, `message`, `backlog`, `file`): the page's tone table names the
   * tokens, and a tone it does not know draws the neutral plate. Never an agent's identity.
   */
  tone: Schema.optionalKey(DisplayName),
  /**
   * The `RowKind.kind` its rows stand for: that kind's curated `rowActions` are the row's ⌘K actions, with the row's
   * `target` as the object id. Absent: the row has no actions page (a file path).
   */
  rowKind: Schema.optionalKey(Schema.NonEmptyString),
  search: PaletteScopeRows,
  recent: Schema.optionalKey(PaletteScopeRecent),
  facts: Schema.optionalKey(Schema.Struct({ operation: Schema.NonEmptyString, input: JsonObject, list: Schema.optionalKey(FieldPath), match: FieldPath })),
  state: Schema.optionalKey(MentionTemplates),
  open: Schema.Struct({ command: CommandSource.fields.command, input: JsonObject }),
  needsThread: Schema.optionalKey(Schema.Boolean),
  capture: Schema.optionalKey(PaletteScopeCapture),
})

/**
 * A row the palette lists when a query matches nothing (Raycast's `Use "…" with…`): the label's templates fill with `{query}`,
 * and a pick runs `command` with `input` (its strings' `{query}` is what was typed). `when`: `noMatches` for a row that uses
 * the query, `path` for one that opens it as a path, also only while `pattern` matches it. The page draws whatever arrives,
 * ordered by `rank`; the plugin that is off takes its fallbacks with it.
 */
export const PaletteFallback = Schema.TaggedStruct('PaletteFallback', {
  plugin: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  rank: Schema.Number,
  when: Schema.Literals(['noMatches', 'path']),
  /** A regular expression the query must match for a `path` row (a path, a URL, a known file extension). */
  pattern: Schema.optionalKey(Schema.String),
  /** The first template that fills is the row's line (`Draft new thread`, `Open {query}`). */
  label: Schema.NonEmptyArray(Schema.String),
  icon: Schema.optionalKey(DisplayName),
  /** The plate's identity slot, from what picking the row acts on (`thread`, `file`); absent: neutral. */
  tone: Schema.optionalKey(DisplayName),
  keywords: Schema.optionalKey(Schema.String),
  /**
   * The row acts inside a thread (the file search, a path opened in its Files panel): the palette leaves it out while no
   * thread is focused, so a person never runs a fallback whose surface is not on offer.
   */
  needsThread: Schema.optionalKey(Schema.Boolean),
  command: CommandSource.fields.command,
  input: JsonObject,
})
export type PaletteFallback = typeof PaletteFallback.Type

const ThemeColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/iu))

/**
 * One scheme of a theme: an opaque colour per dshfiles role (`plugin-ui/src/theme/theme-definition.ts` `ROLE_GUIDE`, so a
 * dshfiles theme ports as is; `@notrecode/design/theme` places them on the semantic colors and fits text to AA), and an
 * optional decoration drawn behind the conversation: `module` is a bundled plugin's `./theme/*` export (or, with `path`, an
 * installed plugin's prebuilt module) whose `decorate` mounts the picture `name` names. `animation` says it animates and draws at most `fps` frames a second (its budget: the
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
  decoration: Schema.optionalKey(
    Schema.Struct({
      module: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
      /** An installed plugin's own decoration: the prebuilt ES module under its `ui/` folder (read with `ui.module`) when `module` is not one the page bundles. */
      path: Schema.optionalKey(Schema.NonEmptyString),
      animation: Schema.optionalKey(ThemeAnimation),
    }),
  ),
})

/** A length a theme gives a token: whole or decimal pixels or rems, nothing a stylesheet could read as more. */
const ThemeLength = Schema.String.check(Schema.isPattern(/^\d{1,3}(\.\d{1,3})?(px|rem)$/u))
/** A font stack: family names, quotes, commas and spaces only, so it cannot close the rule it is written into. */
const ThemeFontStack = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 ,'"-]{1,240}$/u))

/**
 * A theme's shape (both schemes): the corner radii and the type it gives the design tokens of the same names
 * (`@notrecode/design` `radii`, `fonts`, `fontSizes`). A token it leaves out keeps the house value, so a theme that
 * gives none keeps the flat scale.
 */
const ThemeShape = Schema.Struct({
  radii: Schema.optionalKey(
    Schema.Struct({
      xs: Schema.optionalKey(ThemeLength),
      sm: Schema.optionalKey(ThemeLength),
      md: Schema.optionalKey(ThemeLength),
      lg: Schema.optionalKey(ThemeLength),
      xl: Schema.optionalKey(ThemeLength),
    }),
  ),
  fonts: Schema.optionalKey(Schema.Struct({ sans: Schema.optionalKey(ThemeFontStack), mono: Schema.optionalKey(ThemeFontStack) })),
  fontSizes: Schema.optionalKey(
    Schema.Struct({
      xs: Schema.optionalKey(ThemeLength),
      sm: Schema.optionalKey(ThemeLength),
      md: Schema.optionalKey(ThemeLength),
      base: Schema.optionalKey(ThemeLength),
    }),
  ),
})

/**
 * A theme the web UI offers in Settings › Appearance (dshfiles' gallery): its id is the `web.theme` name that picks it
 * and the `data-theme` the page paints. A scheme it leaves out keeps the default palette there; `shape` gives the radii
 * and type it wears in both.
 */
const ThemeEntry = Schema.TaggedStruct('Theme', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/u)),
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  light: Schema.optionalKey(ThemeSchemeColors),
  dark: Schema.optionalKey(ThemeSchemeColors),
  shape: Schema.optionalKey(ThemeShape),
  /** Optional terminal and code syntax colours by token name, kept for renderers that read a theme's syntax. */
  syntax: Schema.optionalKey(Schema.Record(Schema.String, ThemeColor)),
}).check(Schema.makeFilter(theme => (theme.light === undefined && theme.dark === undefined ? 'a theme paints light, dark or both' : undefined)))

/**
 * One step of a `Walkthrough`: the control it rings (`target`, a constrained selector: `#id`, `[data-name]` or
 * `[data-name="value"]`; never a free selector), its short title and one sentence (under 90 characters). `phoneText`
 * replaces that sentence on a phone, for the part a phone does not show (`C` on a board's New button).
 */
const WalkthroughStep = Schema.Struct({
  target: Schema.String.check(Schema.isPattern(/^(?:#[A-Za-z][A-Za-z0-9_-]*|\[data-[a-z][a-z0-9-]*(?:="[A-Za-z0-9_.:-]+")?\])$/u)),
  title: Schema.NonEmptyString,
  text: Schema.String.check(Schema.isMaxLength(89)),
  phoneText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(89))),
})

/**
 * A short step-by-step look at one view's controls, started on purpose (Nielsen Norman Group: help a person asks for
 * works; help shown at launch interrupts and is forgotten). It points at the toolbar controls of its `panel` kind, one
 * after the other, with a ring and a small card beside them, and opens nothing by itself (VS Code's walkthroughs keep
 * to a few steps; driver.js skips a missing or hidden control in the direction the person moves). `steps` holds 1 to 4
 * steps; the current step is page state only, never stored. The shell resolves each target inside the panel the person
 * is looking at, so two panels of one kind keep their own controls.
 */
const Walkthrough = Schema.TaggedStruct('Walkthrough', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,63}$/u)),
  title: Schema.NonEmptyString,
  /** The panel kind the walkthrough belongs to (`backlog.board`). */
  panel: Schema.NonEmptyString,
  steps: Schema.NonEmptyArray(WalkthroughStep).check(Schema.isMaxLength(4)),
})
export type Walkthrough = typeof Walkthrough.Type

/**
 * One action a panel's view offers as a whole (VS Code's view title actions, JetBrains' tool window toolbar): the page
 * command it runs with `input`, its title (the button's name and tip) and an icon the page knows. Where the panel sits
 * picks the bar: the view's own title row in the main area and on a phone, the sidebar's title bar in a sidebar. The bar
 * draws the `primary` ones as icon buttons, in this order, as many as it holds (two in a sidebar), and folds the rest
 * into its ⋯ menu; one whose command cannot run now stays drawn, dimmed, its tip saying why. An `input` value `'{panel}'`
 * becomes the id of the panel the action is drawn for (from the palette: the focused one of its kind, else the first open),
 * so a view open twice acts on its own instance; any other value passes as written.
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
 * thread's ⋯ in its header; `{threadId}` is empty outside a thread, `{phoneThreadId}` also on a wide page), a thread list row's, a message's ⋯
 * (`{text}` its first 500 characters, `{title}` its first line cut to 120, `{seq}` its number once it is posted), a changed or produced file's row, a
 * revision of a repository's history (`{revision}` its commit, `{root}` the repository, `{trunk}` the trunk's commit when
 * the history names one) and a pull request row (`{number}`, `{threadId}` the thread it belongs to).
 */
export const menuFacts = {
  tab: ['panel', 'threadId', 'phoneThreadId'],
  'thread.row': ['threadId'],
  message: ['threadId', 'messageId', 'text', 'title', 'seq'],
  file: ['path', 'threadId'],
  revision: ['revision', 'root', 'trunk'],
  'pull-request': ['number', 'threadId'],
} as const satisfies Record<string, ReadonlyArray<string>>
export type MenuName = keyof typeof menuFacts

/** The `{name}` templates in a JSON value's strings, at any depth. */
const templateNames = (value: Schema.Json, pattern: RegExp = /\{([A-Za-z]+)\}/gu): ReadonlyArray<string> => {
  if (typeof value === 'string') return [...value.matchAll(pattern)].flatMap(match => (match[1] === undefined ? [] : [match[1]]))
  if (Array.isArray(value)) return value.flatMap(each => templateNames(each, pattern))
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(each => templateNames(each, pattern)) : []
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
  menu: Schema.Literals(['tab', 'thread.row', 'message', 'file', 'revision', 'pull-request']),
  title: Schema.NonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.Literals(['open', 'copy', 'move', 'plugin'])),
  rank: Schema.optionalKey(Schema.Number),
  command: CommandSource.fields.command,
  input: JsonObject,
  /**
   * Operation ids the entry needs: the menu leaves it out while one is not served by an enabled plugin, so an entry never
   * offers a page that opens without its plugin (Share from here with share-links off). Default: no requirement.
   */
  requires: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
}).check(
  Schema.makeFilter(item => {
    const known: ReadonlyArray<string> = menuFacts[item.menu]
    const unknown = templateNames(item.input).filter(name => !known.includes(name))
    return unknown.length === 0 ? undefined : `the ${item.menu} menu has no {${unknown.join('}, {')}}; it fills ${known.map(name => `{${name}}`).join(', ')}`
  }),
)

/** A UI contribution as data: what `ui.contributions` lists, so the TUI and the palette can reflect it too. */
/** The facts a `PathOpener`'s input templates may name. */
const pathOpenerFacts: ReadonlyArray<string> = ['path', 'line', 'threadId', 'revision']

/**
 * What opens a workspace file an answer links to (`[the file](src/a.ts:42)`; opencode's `LinkHandler`, matched by data
 * instead of a function): the page command it runs with `input`, whose `{path}`, `{line}` (a number, left out when the
 * link names none), `{threadId}` and `{revision}` (the commit an answer was written against, left out for a live link)
 * the page fills. Of the openers whose `extensions` (without the dot; none: any file)
 * claim the path and whose `needs` (facts the link must carry, such as `revision` for a viewer of pinned code) it has,
 * the highest `priority` (default 0) runs; with none the path stays code, as before any opener. A path the answer's
 * revision did not hold is offered only to an opener that says `unversioned`: a build output version control ignores is
 * still on disk, so Download takes it, while a source file nobody committed stays code.
 *
 * `address` names the page this server also shows the file on (`{ file: '{path}', thread: '{threadId}' }`: the parameters
 * of `/?…`, a plugin's `PageRoute`), so the path is a real link: a middle click opens it in a tab and the browser copies
 * it. With `newTab`, a plain press opens that page in a new tab too, with Copy link beside it, instead of the command.
 *
 * An opener with `change` shows what the thread changed in the file (its diff), and is asked only by a surface that
 * lists changes; every other link ignores it.
 */
const PathOpener = Schema.TaggedStruct('PathOpener', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  title: Schema.NonEmptyString,
  command: CommandSource.fields.command,
  input: JsonObject,
  extensions: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]{1,16}$/u)))),
  priority: Schema.optionalKey(Schema.Number),
  needs: Schema.optionalKey(Schema.Array(Schema.Literals(['path', 'line', 'threadId', 'revision']))),
  unversioned: Schema.optionalKey(Schema.Boolean),
  address: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  newTab: Schema.optionalKey(Schema.Boolean),
  change: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter(opener => {
    if (opener.newTab === true && opener.address === undefined) return 'a path opener with `newTab` names the page it opens in `address`'
    const unknown = [...templateNames(opener.input), ...templateNames(opener.address ?? {})].filter(name => !pathOpenerFacts.includes(name))
    return unknown.length === 0 ? undefined : `a path opener fills {path}, {line}, {threadId} and {revision}, not {${unknown.join('}, {')}}`
  }),
)

/** The facts a `CodeBlockAction`'s input templates may name. */
const codeBlockFacts: ReadonlyArray<string> = ['text', 'language', 'threadId']

/**
 * A button in the bar of a fenced code block, before its Copy (opencode's `CodeBlockAction`, a page command instead of a
 * function): "Run in terminal" for `sh`. It shows on the blocks whose language (lowercase, as the fence names it) is one
 * of `languages`, once the closing fence arrives, so it never acts on half a block; `{text}`, `{language}` and
 * `{threadId}` in `input` are filled from the block, and an action naming a thread is left out where the text is in none.
 * A `title` may name the same facts too, so a button says what it will do (`Open in {app}` is filled by its plugin at
 * load). Buttons sort by `rank` (default 0), then plugin and id. `local` names the read-only operation that decides
 * whether the button belongs on this page at all (`asks`, and the boolean it answers at `path`): one that opens a window
 * on the server's screen is drawn only where that window is the reader's own, and the page asks it before drawing.
 * `prepares` is the operation the page calls, with `{}`, when a pointer, focus or a touch reaches the block's button, so
 * the press finds it ready.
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
  /**
   * Only where the answer says so: `asks` is a read-only operation and `path` the boolean it answers (`terminal.apps` →
   * `here`), so a button that opens a window on the server's machine is drawn exactly where the call would be accepted.
   */
  local: Schema.optionalKey(
    Schema.Struct({
      asks: Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/u)),
      path: Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]*$/u)),
    }),
  ),
  /** The operation the page calls, with `{}`, when a pointer, focus or a touch reaches the block's button, so the press finds it ready. */
  prepares: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/u))),
}).check(
  Schema.makeFilter(action => {
    const unknown = templateNames(action.input).filter(name => !codeBlockFacts.includes(name))
    return unknown.length === 0 ? undefined : `a code block action fills {text}, {language} and {threadId}, not {${unknown.join('}, {')}}`
  }),
)

export class ApprovalViews {
  static readonly buttons = approvalButtons

  /** The approval views among `entries` (`ui.contributions`). */
  static readonly of = (entries: ReadonlyArray<UiContribution>): ReadonlyArray<ApprovalView> =>
    entries.flatMap(entry => (entry._tag === 'ApprovalView' ? [entry] : []))
}

const InputField = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/))

/**
 * A `ToolView`'s approval reading, as data over the call's top-level input fields. `target` names the first field
 * present (`path`: relative to the project or cut to its last two folders; `first-line`: a command's first line;
 * `patch-files`: the files an `*** Add/Update/Delete File:` patch touches). `lines` reads one field as the change
 * (`added`: every line `+`; `edits`: `{old,new}` pairs as `-`/`+`; `patch`: a patch's signed lines; `command`: `$` and
 * its first line). `risk` is the first phrase whose condition holds.
 */
export const ToolApproval = Schema.Struct({
  verb: Schema.NonEmptyString,
  /** What the verb acts on in general ("a file", "a command"), for a reader who may not see the target. */
  noun: Schema.String,
  target: Schema.optionalKey(Schema.Array(Schema.Struct({ field: InputField, read: Schema.Literals(['text', 'path', 'first-line', 'patch-files']) }))),
  lines: Schema.optionalKey(Schema.Struct({ field: InputField, read: Schema.Literals(['added', 'edits', 'patch', 'command']) })),
  risk: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        when: Schema.Literals(['always', 'outside-project', 'destructive-command', 'patch-deletes', 'patch-outside']),
        field: Schema.optionalKey(InputField),
        text: Schema.NonEmptyString,
      }),
    ),
  ),
})
export type ToolApproval = typeof ToolApproval.Type

/**
 * Whether a panel kind or a rail item follows the page's project (views-and-projects VP7, VP21): `follows` reads the
 * project the shell's project scope chooses and hides its own project dropdown while scope is on; `opens` keeps its own
 * project picker and opens on the chosen project (a panel opened naming no `project` takes it in `params.project`, so it
 * must declare `project` in `params`); `global` ignores it. Undeclared means global.
 */
export const ProjectScope = Schema.Literals(['follows', 'opens', 'global']).annotate({
  description:
    "`follows`: the panel shows the project the page's project scope chooses (its own project dropdown hides while scope is on); `opens`: a panel opened while one project is chosen opens filtered on it (`params.project`) and keeps its own picker; `global`: it ignores the project. Undeclared means global.",
})
export type ProjectScope = typeof ProjectScope.Type

export const UiContribution = Schema.Union([
  ThemeEntry,
  Walkthrough,
  MenuItem,
  PathOpener,
  CodeBlockAction,
  ApprovalView,
  StatusItemEntry,
  ContextCardEntry,
  ThreadBandEntry,
  DraftSuggestionEntry,
  Schema.TaggedStruct('PanelKind', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    title: Schema.NonEmptyString,
    /** One line saying what the view shows, where a list of views offers it (the new tab's launcher). */
    description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    icon: Schema.optionalKey(Schema.String),
    /**
     * Old panel ids this kind took over: a saved layout tab, a link or a palette call naming one opens this kind. The
     * alias is not listed as a panel of its own (it is never in the new-tab launcher or the palette).
     */
    aliases: Schema.optionalKey(Schema.Array(Schema.NonEmptyString.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]*$/u)))),
    /** `false`: one instance at most; opening it again focuses the open one. Default true. */
    multiple: Schema.optionalKey(Schema.Boolean),
    /**
     * `true`: the shell offers the panel a tab in the left sidebar's rail once per device; the person can close or move
     * it like any tab. Default false.
     */
    rail: Schema.optionalKey(Schema.Boolean),
    /** Whether the view follows the page's project scope, or opens on it (`ProjectScope`). Default global. */
    project: Schema.optionalKey(ProjectScope),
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
     * The params that only narrow a view of many things to what an opener pointed at (Workstreams on one thread). An open
     * naming none of them, from the palette or the rail's icon, means the whole view: a panel left narrowed drops them. An
     * open naming one is about that thing, so it never takes a sidebar's place as the view's own.
     */
    narrowedBy: Schema.optionalKey(Schema.Array(PanelParam)),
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
    /** The panel opened by the phone Inbox place and its quick action. */
    inbox: Schema.optionalKey(Schema.Boolean),
    /** `true`: a tab strip's `+` opens this view in the strip's group (a launcher of views); without one, `+` is New thread. */
    newTab: Schema.optionalKey(Schema.Boolean),
    /**
     * The job the view serves, which groups it where every view is listed (a phone's More sheet): `agents` (the agents,
     * their mail, tools and prompts), `work` (tasks, plans, runs), `code` (version control, reviews, files, terminals), `system` (the machine, usage, storage, updates) or
     * `people` (accounts, access, sharing). Without one it is listed under Other.
     */
    category: Schema.optionalKey(Schema.Literals(['agents', 'work', 'code', 'system', 'people'])),
    /** How many things wait in this view, drawn as a pill on its rail item, its tab and its launcher row. */
    badge: Schema.optionalKey(PanelBadge),
    /** What the view offers as a whole, drawn by the frame on its title row, or its sidebar's bar in a sidebar; at most eight. */
    actions: Schema.optionalKey(Schema.Array(PanelAction).check(Schema.isMaxLength(8))),
    /**
     * How the shell draws this panel as a page: `page` (default) centres its content in a 1200 px column, `lane` in an
     * 880 px one, and `false` fills the pane (a terminal, a browser). Every page carries the shared width handle on its
     * left edge — drag it, nudge it with the arrows, press Home or double-click for the default — and two panels of one
     * kind keep their own widths. A page whose view brings its own column keeps that column's width instead.
     */
    pageColumn: Schema.optionalKey(Schema.Union([Schema.Literals(['page', 'lane']), Schema.Literal(false)])),
    /**
     * `own`: the view draws its own top (a board's toolbar, a list beside its detail, a shell) instead of the shared
     * panel header every other view opens under. Default: the shared header.
     */
    header: Schema.optionalKey(Schema.Literal('own')),
    source: UiSource,
  }).check(
    Schema.makeFilter(kind =>
      kind.instanceKey === undefined || (kind.params ?? []).includes(kind.instanceKey)
        ? undefined
        : `instanceKey ${kind.instanceKey} is not one of the panel's params; declare it in params`,
    ),
    Schema.makeFilter(kind => {
      const missing = (kind.narrowedBy ?? []).filter(param => !(kind.params ?? []).includes(param))
      return missing.length === 0 ? undefined : `narrowedBy ${missing.join(', ')} is not one of the panel's params; declare it in params`
    }),
    Schema.makeFilter(kind => {
      const missing = (kind.needs ?? []).filter(param => !(kind.params ?? []).includes(param))
      return missing.length === 0 ? undefined : `needs ${missing.join(', ')} is not one of the panel's params; declare it in params`
    }),
    Schema.makeFilter(kind =>
      kind.project !== 'opens' || (kind.params ?? []).includes('project')
        ? undefined
        : "project: 'opens' reads the chosen project from params.project; declare project in params",
    ),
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
    when: Schema.optionalKey(SlotConditions),
    /**
     * Stays drawn in its bar when the slot folds the rest into a menu (a phone's thread header): for a small item whose
     * being drawn is its work, such as the watching chip that renews this page's watch. Default false.
     */
    pinned: Schema.optionalKey(Schema.Boolean),
    /**
     * A band above the composer (`thread.composer.dock`) that folds into the thread's one line until the person opens
     * Status. It declares what the line says for it with a `ThreadBand`. Default false: an item about the message being
     * written, or one that waits for an answer, stays on the composer.
     */
    folds: Schema.optionalKey(Schema.Boolean),
    /**
     * What the item draws waits for the person's answer (a question, an approval), so its reads never stand behind the
     * page's chips and badges while a thread opens. Default false: a folded band, a header or a status item reads once
     * the thread's messages are shown.
     */
    asks: Schema.optionalKey(Schema.Boolean),
    /**
     * Operation ids the item's body reads: the page leaves the item out while one is not served by an enabled plugin, so
     * a slot never draws a control whose list is gone (golden rule 1: the field then falls back to its generic control).
     * Nothing served is known yet: the item does not draw either, so a first frame shows a working control, never an
     * empty picker.
     */
    requires: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /**
     * Operation ids that make this item redundant: the page leaves it out, before its body loads, while an enabled
     * plugin serves any of them. For a stand-in that draws where another plugin's control would (the solo Share stands
     * where the invitations plugin's Share is once the home shares), so the stand-in costs nothing where it is not needed.
     * Nothing served is known yet: the item draws, as it does with no `requires`.
     */
    unlessServed: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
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
     * Claims its slot without drawing anything: a `timeline.part:<kind>` item keeps the kind out of the message's
     * text (so a stored report never falls back to raw prose) while its own box, row and gap stay out of the view. A
     * plugin whose setting turns the rendering off contributes this in place of its renderer.
     */
    silent: Schema.optionalKey(Schema.Boolean),
    /**
     * Draws once for a run of consecutive same-kind `timeline.part:<kind>` parts instead of once per part: its
     * `parts` param carries each part's `{ messageId, at, data }` (data as its JSON text), the first part's `data` and
     * `at` staying as before. A kind that groups merges reports that arrived one message at a time into one row.
     */
    group: Schema.optionalKey(Schema.Boolean),
    /**
     * A `timeline.part:<kind>` item also draws the messages that hold only text matching this regular expression, with
     * that text as the `text` param and `null` as `data`: messages stored before their kind had a part of its own.
     */
    fromText: Schema.optionalKey(RegexSource),
    /**
     * On a `timeline.part:<kind>` item: it draws one line per text of the part, never a whole one, so a thread opens with
     * the first 500 bytes of each instead of a report nobody reads there. An item that draws the part whole leaves it out,
     * and one such item on the slot keeps the part whole for all.
     */
    brief: Schema.optionalKey(Schema.Boolean),
    /**
     * Offered, not drawn, until a person adds it (the status bar's items popover writes `web.regions` › `shown`): for an item
     * that spends machine time while it draws, such as a machine reading polled every few seconds. Default false.
     */
    /** Alternate regions whose inputs this item understands. The source remains its stable identity. */
    destinations: Schema.optionalKey(Schema.NonEmptyArray(Schema.Struct({ slot: SlotName, title: Schema.NonEmptyString }))),
    /** Named presentations the item accepts as its viewMode input. Omitted input selects its original view. */
    viewModes: Schema.optionalKey(Schema.NonEmptyArray(Schema.Struct({ id: Schema.NonEmptyString, title: Schema.NonEmptyString }))),
    /** Allow the local Hide action. A peer placement must opt in reciprocally in the same plugin. */
    hideable: Schema.optionalKey(Schema.Struct({ peer: Schema.optionalKey(Schema.Struct({ slot: Schema.String, id: Schema.String })) })),
    hiddenByDefault: Schema.optionalKey(Schema.Boolean),
    /** Whether the item follows the page's project scope (`ProjectScope`), as a rail item does in the project column. Default global. */
    project: Schema.optionalKey(ProjectScope),
    source: Schema.Union([...UiSource.members, CommandSource]),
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
   * notrecode itself, `plugins`: one plugin's feature) and the heading `category` names, found by its `title`, `keywords`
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
   * nobody describes gets the generic row. What the opened row shows is the `timeline.tool.body:<tool>` slot. A tool whose
   * own card draws the row (DSH's plan card carries its header) declares `row: 'hidden'`: the timeline then draws only the
   * card, and the plugin's `timeline.card:<tool>` is the row.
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
     * `summary`: the call's summary is the row's title and its label is left out (dshfiles' subagent row reads its task,
     * "Refusal slice X1", not "Subagent · Refusal slice X1"); the label still names it to a screen reader.
     */
    title: Schema.optionalKey(Schema.Literal('summary')),
    /**
     * `meta`: how the call ended is said by the tool's own meta (`timeline.tool.meta:<tool>`, a subagent's "Done · 1h 19m"
     * or "Turn failed"), so the row drops its own Failed and Stopped words; its glyph still shows the state.
     */
    outcome: Schema.optionalKey(Schema.Literal('meta')),
    /**
     * `hidden`: the tool's own `timeline.card:<tool>` draws the row (a card that carries its header), so the timeline
     * draws no generic row and only the card. Any other value is the usual tool row.
     */
    row: Schema.optionalKey(Schema.Literals(['hidden'])),
    /**
     * How a run of consecutive calls names this tool's share (DSH's process groups): `Ran` 2 `commands`, `read` 1
     * `file`. Tools with the same three words count together; a tool without one counts as a tool called. `counted:
     * false` names the share without a number (`coordinated subagents`): its calls are no count of what they act on.
     */
    activity: Schema.optionalKey(
      Schema.Struct({
        verb: Schema.NonEmptyString,
        one: Schema.NonEmptyString,
        many: Schema.NonEmptyString,
        counted: Schema.optionalKey(Schema.Literal(false)),
      }),
    ),
    /**
     * What the approval card reads first for a call of this tool, as Claude Code's and Codex's prompts lead: the action
     * and what it acts on ("Write notes.txt"), one quiet risk phrase, and the lines that will change. A tool with none
     * gets the generic reading (its label, its arguments as key-values, `Network` when it names a `url`).
     */
    approval: Schema.optionalKey(ToolApproval),
  }),
  /**
   * A page a plugin draws in place of the shell for one address (`?replay=<file>`, `?setup`, `#pair`): the page resolves
   * it before the shell mounts, so the shell names no plugin's boot mode. `beforeConnect`: drawn before the page has a
   * connection (a login, a pairing), so the server lists it in the page's boot data rather than `ui.contributions`.
   */
  Schema.TaggedStruct('PageRoute', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    title: Schema.NonEmptyString,
    on: Schema.Union([
      Schema.TaggedStruct('Query', { param: PanelParam }),
      Schema.TaggedStruct('Hash', { hash: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)) }),
    ]),
    beforeConnect: Schema.optionalKey(Schema.Boolean),
    source: IslandSource,
  }),
  /**
   * A list of rows a plugin's UI adds to the page's `UiSnapshot` (golden rule 12): a driver addresses its rows by
   * `items.<list>`, and a page command names that path in its `affects`. The plugin's web module fills the rows from the
   * page's state; the declaration lets an agent and a test know the list and its owner while it is empty. `title` says
   * what one row stands for (`Pending approval`).
   */
  Schema.TaggedStruct('ListProvider', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    list: Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/u)),
    title: Schema.NonEmptyString,
  }),
  /**
   * A command the composer's `/` and `+` menus offer (DSH's slash commands): `/<slash>` with its title and a line on what
   * it does, under its `section` (`thread`: about this thread, beside it; `commands`; `mcp`: MCP servers). It runs a page
   * command (`page.*`, as the palette runs one) or an operation whose input names the focused thread as `{threadId}`.
   * The REPL and the TUI run the operation (`run`, or `terminal` where `run` is a page command): words typed after the
   * name are that operation's `notre` flags and arguments over the declared input, and `opens` names the answer's field
   * holding the thread the terminal moves to (a fork, a handoff, a rewound conversation).
   */
  Schema.TaggedStruct('ComposerCommand', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    slash: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/)),
    title: Schema.NonEmptyString,
    description: Schema.optionalKey(Schema.String),
    /**
     * An icon name the page knows (`iconMasks`: `plan`, `chat`, `archive`…). Every declaration names one; a manifest
     * loaded without it decodes to the generic `dots` mark.
     */
    icon: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed('dots'))),
    section: Schema.Literals(['thread', 'commands', 'mcp']),
    run: Schema.Union([
      Schema.TaggedStruct('Page', { command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) }),
      Schema.TaggedStruct('Operation', { operation: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) }),
    ]),
    /** The operation a terminal runs where `run` is a page command (`/rewind` opens a panel on the page). */
    terminal: Schema.optionalKey(Schema.TaggedStruct('Operation', { operation: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) })),
    /**
     * The field of a page command's input that takes the words typed after the name: `/<slash> <words>` sent from the
     * composer runs the command with them, and no message is posted. Left out, the menu's pick is the only way to run it there.
     */
    words: Schema.optionalKey(Schema.NonEmptyString),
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
    /**
     * `true`: `<alias>:<target>` written in a message without its `@` (`b:k3f9`, as an agent's brief names an item) reads
     * as this kind's chip once its read finds the target; one it does not find stays the text it was written as.
     */
    bareRefs: Schema.optionalKey(Schema.Boolean),
    /** The section head its rows sit under; two sources with one title share it (`Threads and files`). */
    title: Schema.NonEmptyString,
    icon: Schema.optionalKey(Schema.String),
    /** The row field naming the row's own icon (an agent's glyph), drawn when the page knows that name; else the label's initial. */
    iconField: Schema.optionalKey(FieldPath),
    /** Which composer menus offer this source. Hiding suggestions leaves typed tokens and chips available. */
    menus: Schema.optionalKey(Schema.Literals(['/', '@', 'both', 'off'])),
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
    /** `true`: offered only in a thread that exists (a file needs its workspace). No source offers the focused thread itself. */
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
    Schema.makeFilter(source =>
      source.bareRefs !== true || source.alias !== undefined ? undefined : `mention source ${source.id} reads bare refs: give it the alias they start with`,
    ),
  ),
  PaletteScope,
  PaletteFallback,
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
    /** The plate's glyph (`chat`), as the object's actions page draws its header; absent: none. */
    icon: Schema.optionalKey(DisplayName),
    /** The plate's identity slot (`thread`, `backlog`); absent: neutral. */
    tone: Schema.optionalKey(DisplayName),
    /**
     * The operations a row of this kind offers, in order (the first two answer Enter and Mod+Enter): a curated list,
     * at most eight, as Raycast's action panel and Linear's context menu keep to what one acts on every day.
     */
    rowActions: Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(8)),
  }),
  Schema.TaggedStruct('PageCommand', {
    plugin: Schema.NonEmptyString,
    id: PageCommandId,
    /**
     * Ids that run it too, from before it moved into its plugin (`page.approval.approve`): keys, WebMCP tool names and
     * links that name the old id keep working. An alias the page already answers is dropped.
     */
    aliases: Schema.optionalKey(Schema.Array(PageCommandId).check(Schema.isMaxLength(4))),
    title: Schema.NonEmptyString,
    description: Schema.NonEmptyString,
    /** The JSON Schema (draft 2020-12) of the command's input object. */
    input: JsonObject,
    authority: Schema.Literals(['human', 'any']),
    readOnly: Schema.optionalKey(Schema.Boolean),
    destructive: Schema.optionalKey(Schema.Boolean),
    /**
     * Operation ids the command needs: the palette and the shortcuts leave it out while one is not served by an enabled
     * plugin (`SlotItem.requires`, for commands). Default: no requirement.
     */
    requires: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /** `true`: it acts on the focused thread; its rows are listed and it runs only while a thread tab is focused. */
    needsThread: Schema.optionalKey(Schema.Boolean),
    /**
     * The state of the focused thread's run it answers: `approval` while the run waits on an approval, `running` while its
     * turn runs. Its rows are listed and it runs only then, with `{run.id}` (the run) and `{run.intent}` (one id per
     * command, run and approval, kept across presses) filled, and for `approval` `{run.approval}` (the approval's key) and
     * `{run.request}` (the digest of the call the card shows, left out when it shows none). It acts on the focused thread.
     */
    when: Schema.optionalKey(RunControlWhen),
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
    Schema.makeFilter(command => runFactsRefused(command)),
  ),
])
export type UiContribution = typeof UiContribution.Type
export type ToolView = Extract<UiContribution, { readonly _tag: 'ToolView' }>
export type ListProvider = Extract<UiContribution, { readonly _tag: 'ListProvider' }>
export type ComposerCommand = Extract<UiContribution, { readonly _tag: 'ComposerCommand' }>
export type PageCommand = Extract<UiContribution, { readonly _tag: 'PageCommand' }>
export type SettingsSection = Extract<UiContribution, { readonly _tag: 'SettingsSection' }>
export type MentionSource = Extract<UiContribution, { readonly _tag: 'MentionSource' }>
export type RowKind = Extract<UiContribution, { readonly _tag: 'RowKind' }>
/**
 * A theme as its plugin declares it. `provenance` names where its colours and pictures come from and under which licence:
 * every author states it, and `contributeUi` leaves it out of what each page load reads, since no client draws it.
 */
export type ThemeContribution = Extract<UiContribution, { readonly _tag: 'Theme' }> & {
  readonly provenance: { readonly source: string; readonly license: string }
}
/** What a plugin hands `contributeUi`. */
export type UiDeclaration = Exclude<UiContribution, { readonly _tag: 'Theme' }> | ThemeContribution
export type MenuItem = Extract<UiContribution, { readonly _tag: 'MenuItem' }>
export type PathOpener = Extract<UiContribution, { readonly _tag: 'PathOpener' }>
export type CodeBlockAction = Extract<UiContribution, { readonly _tag: 'CodeBlockAction' }>
export type StatusItem = Extract<UiContribution, { readonly _tag: 'StatusItem' }>
export type ContextCard = Extract<UiContribution, { readonly _tag: 'ContextCard' }>
export type PaletteScope = typeof PaletteScope.Type
export type MentionChip = typeof MentionChip.Type

export const uiContributions = defineOperation({
  id: 'ui.contributions' satisfies typeof uiContributionsId,
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    "The UI plugins contribute: panel kinds (dockable panels, with the params they open on and where they open), slot items (named places such as thread.header.actions or statusbar.items) with their order constraints and where their code loads from, tool row views, Settings pages, the composer's `/` commands, its `@` mention sources, the row kinds a list's focused row stands for, typed page commands (`page.<plugin>.<name>`), context menu entries that run one, what opens a file path an answer links to, and themes (colours per scheme and an optional decoration). Plugins add entries with `contributeUi`. Read-only.",
  input: Schema.Struct({
    slot: Schema.optionalKey(SlotName),
    /** Every reader in the page says `false`, with the same input, so they share one answer (`pageCatalogs`). */
    evaluated: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'false leaves out the entries only the server evaluates: context cards and thread bands, which ui.contextCards and ui.threadBands answer drawn. Omitted sends them.',
    }),
  }),
  output: Schema.Array(UiContribution),
})
