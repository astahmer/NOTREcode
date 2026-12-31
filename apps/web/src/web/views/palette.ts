import { SearchPin } from '@notrecode/runtime-contracts/search-pin'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { PaletteCommand } from '@notrecode/web-plugin/palette-command'
import { Effect, Schema } from 'effect'
import type { PageActions, ShellAction } from '../shell-actions.ts'
import { RowObject } from './row-object.ts'

let loadedActions: PageActions | undefined

/**
 * Fetches the shell actions once (`shell-actions.ts`, a lazy chunk shared with the WebMCP glue): the shell asks right
 * after boot, so the palette's rows are here before the first ⌘K without their Schemas and texts in the entry. What
 * arrives reads the actions when asked, so a plugin's page commands come and go with the plugin.
 */
export const loadShellActions: Effect.Effect<PageActions> = Effect.suspend(() =>
  loadedActions === undefined
    ? pageCode(() => import('../shell-actions.ts')).pipe(
        Effect.map(chunk => chunk.pageActions),
        Effect.tap(actions => Effect.sync(() => (loadedActions = actions))),
      )
    : Effect.succeed(loadedActions),
)

/** The shell actions as they stand now, if their chunk arrived already. */
export const loadedShellActions = (): ReadonlyArray<ShellAction> | undefined => loadedActions?.()

/** Every action a palette row or a page action runs: shell transitions, the picker, and the kernel writes the shell answers. */
export const PaletteAction = Schema.Union([
  Schema.TaggedStruct('NewThread', {}),
  Schema.TaggedStruct('SwitchThread', {
    threadId: Schema.String,
    title: Schema.String,
    /** An explicit keyboard open (Enter on a row): the composer takes the caret, a phone included. */
    focus: Schema.optionalKey(Schema.Boolean),
    /** A single click on a row: open in the focused group's preview tab (VS Code's italic tab). */
    preview: Schema.optionalKey(Schema.Boolean),
    /** Then open the thread's agent and model picker, once its composer is drawn. */
    picker: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct('ChangeModel', {}),
  /** An exposed operation from `tools.list`: opens its form. */
  Schema.TaggedStruct('OpenTool', { operation: Schema.String }),
  /** Calls the exposed operation with the input its form stands for. */
  Schema.TaggedStruct('RunTool', { operation: Schema.String, input: Schema.Json }),
  /**
   * Calls the operation a plugin's page command runs (`PageCommand.run`), with its placeholders filled; `copy` (a `Copy`
   * run) is the dotted path of the answer's text that goes onto the clipboard; `download` (a `Download` run) the dotted
   * path of the link the browser saves.
   */
  Schema.TaggedStruct('Operation', {
    operation: Schema.String,
    input: Schema.Record(Schema.String, Schema.Json),
    copy: Schema.optionalKey(Schema.String),
    download: Schema.optionalKey(Schema.String),
    correlationId: Schema.optionalKey(Schema.String),
  }),
  /**
   * A page command that opens the panel an operation names (`OpenPanel` with `from`), placeholders filled: `params` go to
   * the panel with the answer's text at each path of `answered`.
   */
  Schema.TaggedStruct('OpenAnswered', {
    operation: Schema.String,
    input: Schema.Record(Schema.String, Schema.Json),
    kind: Schema.String,
    params: Schema.Record(Schema.String, Schema.Json),
    answered: Schema.Record(Schema.String, Schema.String),
    /** The press's identity (`command-presses.ts`): the same press again while unanswered shows its panel instead. */
    press: Schema.String,
    /** The ids made for the panel's params (`{new.<param>}` in `from.input`); empty when the command names none. */
    fresh: Schema.Record(Schema.String, Schema.String),
    /** The open panel of `kind` the press shows at once (shown last whose params hold `params`), when `{open.…}` is read. */
    open: Schema.optionalKey(Schema.String),
    correlationId: Schema.optionalKey(Schema.String),
  }),
  /** A plugin's page-local command (`PageCommand.run` `PageEvent`): the page tells its islands, the server never hears. */
  Schema.TaggedStruct('PageEvent', { event: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }),
  /** A shell action (`shell-actions.ts`, the same declaration WebMCP registers as `page.<name>`) with its input. */
  Schema.TaggedStruct('Page', { name: Schema.String, input: Schema.Json }),
  /**
   * A scope's create row (`PaletteScope.capture`): the operation the typed text becomes, with its input built, so the
   * palette runs it and keeps the rows on screen to confirm what it made.
   */
  Schema.TaggedStruct('Capture', {
    scope: Schema.String,
    operation: Schema.String,
    input: Schema.Record(Schema.String, Schema.Json),
    /** The answer's items at a path (default: the answer itself), as the scope's declaration names it. */
    list: Schema.optionalKey(Schema.String),
  }),
])
export type PaletteAction = typeof PaletteAction.Type

/**
 * The shell's side of the palette: whether it is open, and what a command seeded the next open with. Its query, rows,
 * hits and forms belong to the Effect UI body (`palette-component.ts`); `revision` remounts that body when a command
 * reseeds an open palette (a typed query, a tool's form, a refusal to show).
 */
export const PaletteState = Schema.Struct({
  open: Schema.Boolean,
  query: Schema.String,
  tool: Schema.String,
  error: Schema.String,
  revision: Schema.Int,
  /** The focused row it opened on (`page.palette.forobject`, or ⌘K on a row): its actions lead the list. */
  object: Schema.NullOr(RowObject),
  /** The object's actions are the whole list (Mod+.), rather than Everything's first group (⌘K on its row). */
  objectOnly: Schema.Boolean,
  /** A scope's create the next body runs at once (`PaletteAction.Capture`), or null. */
  capture: Schema.NullOr(
    Schema.Struct({
      scope: Schema.String,
      operation: Schema.String,
      input: Schema.Record(Schema.String, Schema.Json),
      list: Schema.optionalKey(Schema.String),
    }),
  ),
})
export type PaletteState = typeof PaletteState.Type

export const paletteInitial: PaletteState = {
  open: false,
  query: '',
  tool: '',
  error: '',
  revision: 0,
  object: null,
  objectOnly: false,
  capture: null,
}

/** What the shell reads for the palette's rows: the thread it acts on and what that thread can do now. */
export const PaletteContext = Schema.Struct({
  threadId: Schema.String,
  /**
   * The thread a view that follows one opens on: the last thread tab focused, on screen or not. A phone showing its
   * thread list still opens Portals or the VCS graph on it, as `panel.open` does.
   */
  followedThreadId: Schema.String,
  runId: Schema.String,
  busy: Schema.Boolean,
  /** The thread's last turn failed: Retry runs it again. */
  runFailed: Schema.Boolean,
  /** The thread on screen is in Replay mode: its rows step and leave it instead of opening it. */
  replaying: Schema.optionalKey(Schema.Boolean),
  pendingApproval: Schema.NullOr(Schema.Struct({ runId: Schema.String, approval: Schema.String })),
  /** Budgets holding runs (paused or refused), with how many. */
  /** A thread tab (or the new-thread page) with its composer is focused. */
  composerOpen: Schema.Boolean,
  /** Its composer holds text or files to send. */
  canSend: Schema.Boolean,
  queueAction: Schema.optionalKey(Schema.Literals(['next', 'split'])),
  /** It takes another file now (no turn running, under the file limit). */
  canAttach: Schema.Boolean,
  /** The ids of the plugins the current generation loaded. */
  enabledPlugins: Schema.Array(Schema.String),
  /** Whether the plugins' UI has loaded; before it has, no row is hidden. */
  pluginsLoaded: Schema.Boolean,
  /** How many phone quick actions are bound (`web.quickActions`); a row action names the slots taken before it runs. */
  boundQuickActions: Schema.optionalKey(Schema.Number),
  /** The results pinned to the top of Search (`web.searchPins`), in order. */
  searchPins: Schema.optionalKey(Schema.Array(SearchPin)),
  /** The views removed from a rail's strip, each offered as Show <view>; absent or empty when there is none. */
  hiddenViews: Schema.optionalKey(Schema.Array(Schema.Struct({ panel: Schema.String, title: Schema.String }))),
})
export type PaletteContext = typeof PaletteContext.Type

/** One command a palette row offers beyond its own press (Raycast's action panel), listed on the row's actions page. */
export const PaletteRowAction = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  icon: Schema.optionalKey(Schema.String),
  /** A trailing note in the subtle ink (`3 of 4`): what the row's command will do before it runs. */
  hint: Schema.optionalKey(Schema.String),
  command: PaletteCommand,
})
export type PaletteRowAction = typeof PaletteRowAction.Type

export interface PaletteRow {
  readonly key: string
  readonly label: string
  readonly description: string
  readonly keywords: string
  readonly action: PaletteAction
  /** What a pin of this row is stored under (`web.searchPins`); absent on a row that cannot be pinned. */
  readonly pin?: string
  /** The heading the row sits under: consecutive rows of one group share it. */
  readonly group: string
  /** The noun at the row's right edge (`Thread`, `Command`), from the row's contributor. */
  readonly kind: string
  /** An `iconMasks` name, from the row's contributor; `''` draws the neutral plate's default glyph. */
  readonly icon: string
  /** The identity slot of the row's glyph plate (`thread`, `backlog`); `''` draws it neutral. */
  readonly tone: string
  /** The object the row stands for, when its scope declares a `rowKind`: ⌘K opens its curated actions. */
  readonly object?: RowObject
  /** A scope row's state word (`working`, `failed`…), drawn as its mark; `''` for none. */
  readonly state?: string
  /** The nested page this row opens instead of running (`page:<action>`), as Linear's `Change theme…`. */
  readonly opens?: string
  /** Moving the highlight over this row previews what running it would do (`ShellAction.preview`), as VS Code's theme picker does. */
  readonly previews?: boolean
  /** The label starts with the place the row opens in (`PaletteEntry.inPlace`). */
  readonly inPlace?: boolean
  /** What a pick types into the field instead of running: a prefix row's `t:`, as VS Code's `?` list fills its prefix. */
  readonly fills?: string
  /** The keys that run this row from anywhere in the list (a row's primary and secondary action), in the shell's grammar. */
  readonly keys?: ReadonlyArray<string>
  /** The commands this row offers beyond its own press (`Add to quick actions`): ⌘K / Actions opens its actions page. */
  readonly actions?: ReadonlyArray<PaletteRowAction>
  /** A trailing note in the subtle ink (`3 of 4`), drawn at the right of the row. */
  readonly hint?: string
  /** Draw the row's glyph bare in its icon column, with no tile behind it (a row action inside a highlighted row). */
  readonly bareIcon?: boolean
  /** A verb that takes something away: its label and plate wear the danger ink, on the actions page (council 2026-12-14). */
  readonly danger?: boolean
  /** A hairline above this row, splitting the page's reversible verbs from the one that takes something away. */
  readonly divided?: boolean
  /**
   * A row the palette lists only because nothing matched (`PaletteFallback`, Raycast's `Use "…" with…`): the list draws its
   * own heading for it, even while a query is typed.
   */
  readonly fallback?: boolean
}

/** The palette's seed: opening it, or reseeding the open one. Its rows are `palette-rows.ts`, in the palette's own chunk. */
export class Palette {
  /** Opens the palette, or reseeds the open one: a new revision is a fresh body with this seed. */
  static seeded(
    state: PaletteState,
    seed: {
      readonly query?: string
      readonly tool?: string
      readonly error?: string
      readonly object?: RowObject | null
      readonly objectOnly?: boolean
      readonly capture?: PaletteState['capture']
    },
  ): PaletteState {
    // A reseed (a typed query, a form, a refusal) keeps the row it opened on, so the form's Back returns to its actions.
    return {
      open: true,
      query: seed.query ?? '',
      tool: seed.tool ?? '',
      error: seed.error ?? '',
      revision: state.revision + 1,
      object: seed.object === undefined ? state.object : seed.object,
      objectOnly: seed.objectOnly ?? state.objectOnly,
      capture: seed.capture ?? null,
    }
  }
}
