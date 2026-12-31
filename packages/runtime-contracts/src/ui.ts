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
 * A named slot plugins put UI in. The page's own are in `slotCatalog` (`slot-catalog.ts`); `<area>.<part>` names and `timeline.card:<type>`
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
    /**
     * The shared panel the frame keeps its values in, through `notre.state` (the helper served at
     * `/ui/frame/notre/state.js`): a kind its own plugin declared with `sharePanel`, of the thread the panel is open
     * for (`threadId`). `id` names the panel param whose value is the panel's id; without it the thread has one panel
     * of the kind, named by the kind. The page draws a line under the frame when nothing it changes is saved.
     */
    shared: Schema.optionalKey(Schema.Struct({ kind: Schema.NonEmptyString, id: Schema.optionalKey(PanelParam) })),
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
 * none (one that streams only what changes from now), so any event before that read answers reads again. Set
 * `watchSnapshot: true` when the last event can serve as that first snapshot for another reader of the open watch. Zero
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

export type { ApprovalView } from './approval-view.ts'

export type {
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
  Walkthrough,
} from './ui-contribution.ts'

export const uiOperations = defineOperation({
  id: 'ui.operations',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    'The operation ids the current generation serves, split into the queries that only read and the others, so a page whose credential cannot read `plugins.list` (an invited guest) still decides which slot items draw, and a call by id knows which ids only read. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ queries: Schema.Array(Schema.String), others: Schema.Array(Schema.String) }),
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
    "Read one prebuilt UI file (ES module, CSS or a sandboxed frame's HTML) from a plugin's own folder, with its SHA-256, so a client loads plugin UI over the same channel as every other call (also through the relay). Only files under the plugin's `ui/` folder are served. Read-only.",
  input: Schema.Struct({ plugin: Schema.NonEmptyString, path: Schema.NonEmptyString }),
  output: Schema.Struct({ source: Schema.String, sha256: Schema.String, contentType: Schema.Literals(['text/javascript', 'text/css', 'text/html']) }),
  error: UiModuleUnavailable,
})
