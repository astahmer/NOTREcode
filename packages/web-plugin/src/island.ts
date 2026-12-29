import { type Component, UiSchema } from '@effect/ui'
import { Context, Schema } from 'effect'
import type { KernelClient } from './client.ts'

/** The parameters the host supplies to this instance, as text. */
export class IslandParams extends Context.Service<IslandParams, Readonly<Record<string, string>>>()('notrecode/web/IslandParams') {}

/**
 * Which drawn instance this is: the layout's panel id (`p12`), stable across a reload and a phone redraw, so state an
 * island keeps per instance outside its Model (a URL parameter) finds its own. A host that draws no panel provides none:
 * read it with `Effect.serviceOption`.
 */
export class IslandInstance extends Context.Service<
  IslandInstance,
  {
    readonly id: string
    /**
     * Whether the layout holds a panel of that id now. State a panel left under its id (a URL parameter) outlives it when
     * a reload restores the panel under a new id, or a link names another device's ids: a panel that opens takes over
     * what only a panel that is gone named. Without it every id counts as held.
     */
    readonly live?: (panel: string) => boolean
    /**
     * Whether someone opened this panel on the page with the params it has (a link, a palette row), and it has not moved
     * since. Those params then win over what the address bar carries for it; otherwise (a reload, Back, a panel that
     * moved) the address bar wins. Without it, nobody asked.
     */
    readonly asked?: () => boolean
  }
>()('notrecode/web/IslandInstance') {}

/**
 * What an island asks of the page that hosts it: open a panel (`OpenPanel`), or name its own tab (`TitleChanged`: the
 * panel's title, kept with the layout and shown on its tab and its rail entry; `''` gives the kind's title back).
 */
export const IslandEvents = UiSchema.TaggedEnum({
  OpenPanel: {
    kind: Schema.String,
    params: Schema.Record(Schema.String, Schema.Json),
    /** Open it in a split beside the panel the island is drawn in (DSH's "Open beside"); a phone shows it in place. */
    beside: Schema.optionalKey(Schema.Boolean),
    /**
     * Open it as a tab of the group that already holds a panel of this kind, wherever the person put that group; with none,
     * in a split as `beside` does. The group the island is drawn in never counts (unless the island is of this kind
     * itself), so a list stays in view: a panel already open there moves out (a background open leaves it there), and one open anywhere else is only shown.
     * Wins over `beside`; a phone shows it in place.
     */
    besideSameKind: Schema.optionalKey(Schema.Boolean),
    /** Open it in place of the panel the island is drawn in, which closes (a launcher's pick). */
    replace: Schema.optionalKey(Schema.Boolean),
    /** Open it in a new background tab without moving the focus off the panel that asked (Cmd/Ctrl-click). */
    background: Schema.optionalKey(Schema.Boolean),
  },
  TitleChanged: { title: Schema.String },
  /**
   * The panel's own params, merged over the ones it has and kept with the layout, so a reload opens it where it was (a
   * preview's address). The body mounts again with them: send it for state worth a remount, not for every keystroke.
   */
  ParamsChanged: { params: Schema.Record(Schema.String, Schema.Json) },
  /**
   * The panel shows something else than it was opened on, and already draws it (a file picked in a Files panel): its
   * params are merged as with `ParamsChanged`, `''` taking one out, but the body stays mounted. A link to what it showed
   * before then opens that, instead of focusing a panel that has moved on.
   */
  PanelMoved: { params: Schema.Record(Schema.String, Schema.Json) },
  /**
   * A press on a row that stands for a panel (a thread list row): past the drag threshold the page drags it over its
   * drop targets, as a tab drag does, and a drop opens `kind` with `params` there.
   */
  PressedSource: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.Json), title: Schema.String, x: Schema.Number, y: Schema.Number },
  /**
   * An item of the composer's attachment row (`thread.composer.attachments`) now holds these things the next message
   * carries without words (the annotations' draft ids, which the composer's send lists as `annotations`): while any item
   * holds one, Send works on an empty draft.
   */
  SendableChanged: { ids: Schema.Array(Schema.String) },
  /**
   * An item of a new thread's composer holds a thread setting (`key`, as `notre config set --thread` writes it) the thread
   * takes when its first message creates it, before that message's turn runs; `null` drops the draft. A thread that
   * exists writes its settings itself.
   */
  ThreadSettingDrafted: { key: Schema.NonEmptyString, value: Schema.NullOr(Schema.String) },
  /**
   * Runs one of the page's commands (`page.<command>`, as the palette and WebMCP do) with `input`, decoded by that
   * command's own Schema: an empty table's "Start a thread" is `{ command: 'thread.new', input: {} }`.
   */
  RunCommand: { command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) },
  /**
   * The pick this browser kept for its new threads gives way (`composerSeat.newThread`): Use for new threads saved what
   * threads with no pick of their own start on, so the model picked last no longer decides for the next one. The panel
   * that drew the item keeps it; no page command carries it.
   */
  NewThreadRouteForgotten: {},
  /**
   * Asks a person a question in the page's own dialog, then runs the one operation named here with `input` when they
   * confirm — for a control that does not outlive its question (a chip inside a ⋯ menu unmounts as the menu closes, which
   * would take the wait for the answer with it). The name is an operation's id, and the page runs only what a plugin
   * declared for a question (`asked-operations.gen.ts`, from each plugin's `./asked-operations` module): an event naming
   * anything else runs nothing and says so, so no island makes the page run an operation with the page's own rights. The
   * declaring plugin also says what the answer was, so the page repeats no word of it.
   */
  RunAsked: {
    title: Schema.String,
    body: Schema.optionalKey(Schema.String),
    confirm: Schema.String,
    operation: Schema.String,
    input: Schema.Record(Schema.String, Schema.Json),
  },
  /**
   * What the page should look like: a theme and a layout preset (`null`: no ask). `owner` names who asks (a profile):
   * the page applies a preset once per owner and preset on a browser, so a later rearrangement is not undone.
   */
  LookAsked: { owner: Schema.String, theme: Schema.NullOr(Schema.String), layout: Schema.NullOr(Schema.String) },
  /** A `SettingControl` picked the field's next value (`secret:BRAVE`); `null` takes it back out, to its default. */
  SettingChanged: { value: Schema.Json },
  /**
   * A slot item that asks a person something for its host (a first-run screen's form, `setup.*`) has the answer, shaped
   * as the slot's catalog entry names it; `null` when its write only changed what the host reads again.
   */
  Answered: { value: Schema.Json },
  /**
   * An item that draws some of its host's own rows (`thread.row.children`: a thread's live subagents) says which threads
   * it draws now, on its first answer and at each change. The host draws every other one itself, so a row is drawn once
   * and one the item does not know, or an item that is late or off, hides none.
   */
  RowsDrawn: { ids: Schema.Array(Schema.String), working: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) },
  /**
   * The pointer or keyboard focus came onto a row such an item draws (`on`), its words moved while it stayed there
   * (`changed`), or it left (`off`): the host opens its own hover card for it, so every row of a list has the one card.
   * `row` is a `HoveredRow` (`@notrecode/web-plugin/hovered-row`), which the host decodes: the page loads every event at
   * boot and draws no card itself.
   * The item gives the row the elements the card is placed by: `row-<id>`, its button `select-<id>`, `data-row-hover`;
   * with the host's `rowKey` param (a list about projects) each id is `<id>@<rowKey>`, as the host keys a nested row.
   */
  RowHovered: {
    phase: Schema.Literals(['on', 'changed', 'off']),
    row: Schema.Record(Schema.String, Schema.Json),
    /** Where the mouse left the row (`off`), so the host's card holds while the mouse is on its way there. */
    at: Schema.optionalKey(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
  },
  /**
   * A right click, the menu key or a phone's long press on such a row: the host opens its own row menu for that thread.
   * `id` carries the same `@<rowKey>` suffix when the host handed one.
   */
  RowMenuAsked: { id: Schema.String, x: Schema.Number, y: Schema.Number },
  /**
   * The page's first-run card (`shell.first-run`): `open` while it still holds the starter tasks back
   * (`thread.composer`'s `firstRun`), and `dismissed` once the person skipped it, so a remount keeps it away.
   */
  FirstRunChanged: { open: Schema.Boolean, dismissed: Schema.Boolean },
  /**
   * Something in the panel failed while it may be out of sight (a terminal's shell exited non-zero): a hidden panel is
   * marked until it is shown (the bottom panel's status item flashes a dot), as VS Code marks a terminal that exited.
   */
  Alerted: { message: Schema.String },
  /**
   * What closing the panel would cost now, as the question to ask first (a terminal whose shell runs a process: VS Code
   * and iTerm ask before ending it); `null` once closing costs nothing, and it closes without asking again.
   */
  ClosePrompt: { question: Schema.NullOr(Schema.String) },
})
export type IslandEvents = typeof IslandEvents.Type

/** The default export at a plugin's `./ui/*` package subpath. The host loads it only when drawn. */
export interface IslandModule<Events = IslandEvents, R = KernelClient | IslandParams> {
  readonly component: Component.Mountable<{}, Events, R, never>
  readonly events: Schema.Codec<Events>
  /**
   * The link parameters this plugin's UI opens on (the thread a link names), declared with `PluginUrl.declare`: the
   * host namespaces them (`p.<plugin>.<name>`), reads them as the island loads and hands them over through
   * `IslandParams`. Shareable filter, sort and search are `PanelUrl` state instead (`@notrecode/web-plugin/url-state`).
   */
  readonly urlParams?: Schema.Struct<Schema.Struct.Fields>
}

export { PluginUrl } from './params.ts'

/** Escape each id independently so a literal separator cannot create a nested row. */
export const makeRowKey = (threadId: string, under?: string): string => {
  const part = threadId.replaceAll('%', '%25').replaceAll('@', '%40')
  return under === undefined ? part : `${part}@${under}`
}

export const threadIdOfRowKey = (key: string): string => {
  const at = key.indexOf('@')
  return (at === -1 ? key : key.slice(0, at)).replaceAll('%40', '@').replaceAll('%25', '%')
}
