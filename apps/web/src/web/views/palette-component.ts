import { SearchPin } from '@notrecode/runtime-contracts/search-pin'
import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { RevealListRow } from '@notrecode/web-plugin/keyboard-list'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { Duration, Effect, Queue, Record, Schema, Stream } from 'effect'
import { classes, inlineError } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '../errors.ts'
import { fuzzyMatches } from '@notrecode/web-plugin/fuzzy'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { KernelClient } from '../kernel-client.ts'
import { pageRegistry } from '../shell/page-registry.ts'
import { overlayStyles } from './overlay-styles.ts'
import { loadedShellActions, loadShellActions, PaletteContext, PaletteRowAction } from './palette.ts'
import { commandsOnly, everything, objectPage, rowActionsPage, capturePage, PaletteRows } from './palette-rows.ts'
import type { PaletteScope } from '@notrecode/runtime-contracts/ui-contribution'
import { PaletteScopes, ScopesRead } from './palette-scopes.ts'
import { RowObject } from './row-object.ts'
import { searchChips } from './search-chips.ts'
import { SearchPins } from './search-pins.ts'
import { rowActions } from './row-actions.ts'
import { bindingOf, isApple, keyLabel, shortcutFor, type Shortcut } from './shortcuts-list.ts'
import { type BoundPaletteRow, WebCommands } from '../ui-control/commands.ts'
import { WebKeys } from '../ui-control/key-bindings.ts'
import { PaletteCommand } from '@notrecode/web-plugin/palette-command'
import { PickMark, PickOption, ToolCatalog } from './palette-tool-catalog.ts'
import { loadedPaletteTools, loadPaletteTools, PaletteTool, ToolForm, ToolResult } from './palette-tools.ts'
import { descriptionNodes, shapeControl } from '@notrecode/web-plugin/settings-form/controls'
import { captureItems } from './palette-capture.ts'

/**
 * The command palette's body as an Effect UI component (`plans/30-effect-ui.md`, phase 3): the query, the rows and the
 * arrow keys' highlight, the `threads.search` hits, `tools.list` and a generated tool's form, call and result are its
 * own. The shell keeps whether it is open and what a command seeded it with (a query, a tool's form, a refusal), and
 * hears back the one row that ran: a shell action, a thread, or a human-only approval stays the shell's to run.
 */

export const PaletteProps = Schema.Struct({
  /** The query a command typed (`page.palette.open`), or empty. */
  query: Schema.String,
  /** The exposed operation whose form opens at once (`page.palette.tool`), or empty. */
  tool: Schema.String,
  /** Why the shell's last palette request was refused: shown until the person types. */
  error: Schema.String,
  context: PaletteContext,
  /** The focused row it opened on (`page.palette.forobject`, ⌘K on a row), or null. */
  object: Schema.NullOr(RowObject),
  /** Its actions are the whole list (Mod+.): the body opens on their page. */
  objectOnly: Schema.Boolean,
  /** Drawn as a phone's bottom sheet: the rows are the choices, so the query field waits for a tap instead of opening the keyboard. */
  sheet: Schema.Boolean,
  /** The server refused this page's read of the plugins' commands: the page's own are listed at once, under a line that says so. */
  needsReload: Schema.Boolean,
  /** A scope's create to run at once (`PaletteAction.Capture`), with the text still in the field; null otherwise. */
  capture: Schema.NullOr(
    Schema.Struct({
      scope: Schema.String,
      operation: Schema.String,
      input: Schema.Record(Schema.String, Schema.Json),
      list: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Drawn as the phone's full Search screen: the field waits at the thumb and the tiles fill an empty field. */
  screen: Schema.optionalKey(Schema.Boolean),
  /** The panel kinds pinned on the rail (`Rails.pinnedPanel`), for the first-result card's Pin or Unpin action. */
  pinnedKinds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** A tile's own sheet is open over the Search screen: the screen's Escape belongs to that sheet first. */
  tileSheetOpen: Schema.optionalKey(Schema.Boolean),
})
export type PaletteProps = typeof PaletteProps.Type

/** The pin an actions page offers for the row it was opened from, and whether that row is pinned now. */
const ActionPin = Schema.Struct({ pin: SearchPin, pinned: Schema.Boolean })
type ActionPin = typeof ActionPin.Type

export const PaletteMessage = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Moved: { key: Schema.String },
  Ran: { command: PaletteCommand },
  Closed: {},
  /** A row's Pin or Unpin pressed: the row joins the Pinned section, or leaves it. */
  RowPinned: { pin: SearchPin, pinned: Schema.Boolean },
  /** Pin or Unpin chosen on a row's actions page: the row it was opened from, then back to the list. */
  ActionPinned: {},
  /** Pin or Unpin pressed on a view row of the Search screen, whose tiles draw the rail's pinned views. */
  Pinned: { kind: Schema.String, pinned: Schema.Boolean },
  /** A scope chosen from the chip's menu, a typed prefix, or Backspace in an empty field (back to Everything). */
  ScopeChosen: { scope: Schema.String },
  /** The chip's menu opened or closed. */
  MenuToggled: {},
  /** The Search field's X pressed with text in it: the text is cleared first. */
  Cleared: {},
  /** The Search field took or lost the caret (its field's X shows while either text or focus is there). */
  InputFocused: { focused: Schema.Boolean },
  /** A row that types instead of running (the "N matching operations" row): the field takes the focus, then the text. */
  FieldFilled: { value: Schema.String },
  /** Retry on a failed scope: that scope's read runs again (council 2026-12-14). */
  Retried: {},
  /** A row that opens a nested page (`Change theme…`): its rows alone, under its title, with an empty field. */
  PageOpened: { page: Schema.String, title: Schema.String },
  /** A command row's own actions page (`PaletteRow.actions`): its actions alone, under the row's name. */
  RowActionsOpened: { key: Schema.String, title: Schema.String, icon: Schema.String, actions: Schema.Array(PaletteRowAction), pin: Schema.NullOr(ActionPin) },
  /** Back from a command row's actions page to the list it came from (Escape or Back), query and highlight kept. */
  RowActionsBack: {},
  /** ⌘K on a row that stands for an object: its curated actions, under a header that keeps the row's identity. */
  ObjectOpened: { object: RowObject, pin: Schema.NullOr(ActionPin) },
  /** A finger held on a row (`shell/row-press.ts`): what it offers, for a phone, where Mod+. has no key. */
  RowHeld: { key: Schema.String },
  /** Back from a row's actions to the list it came from (Escape or the header's Back), query and highlight kept. */
  ObjectBack: {},
  ScopesFound: { query: Schema.String, read: ScopesRead },
  /** A scope's create answered: the items it made, drawn in place to open each (`PaletteScope.capture`). */
  Captured: { scope: Schema.String, items: Schema.Array(Schema.Json) },
  ToolsLoaded: { tools: Schema.Array(PaletteTool) },
  ActionsLoaded: {},
  RowsRead: { name: Schema.String, answer: Schema.Json },
  CommandsChanged: {},
  Failed: { message: Schema.String },
  /** Text typed in a field, read by the field's shape when the form moves on or runs. */
  ToolDrafted: { path: Schema.Array(Schema.String), text: Schema.String },
  /** A value a switch, a select, a picker or a list's Add set. */
  ToolSet: { path: Schema.Array(Schema.String), value: Schema.Json },
  ToolUnset: { path: Schema.Array(Schema.String) },
  /** A picker's rows, from the list its field names. */
  PicksRead: { field: Schema.String, options: Schema.Array(PickOption) },
  /** Escape in the form: the step before, or back to the rows from the first one. */
  ToolEscaped: {},
  ToolConfirmed: {},
  ToolSubmitted: {},
  ToolBack: {},
  ToolAnswered: { result: ToolResult },
  ToolFailed: { message: Schema.String },
  Focused: {},
})
export type PaletteMessage = typeof PaletteMessage.Type

/** What the palette tells the shell: the command the chosen row runs, by id, or that it closed. */
export const PaletteEvents = UiSchema.TaggedEnum({
  Ran: { command: PaletteCommand },
  Closed: {},
  /** A row's Pin or Unpin: the shell saves it and the palette stays open. */
  RowPinned: { pin: SearchPin, pinned: Schema.Boolean },
  /** Pin or Unpin on a view row of the Search screen: the shell pins or unpins the kind. */
  Pinned: { kind: Schema.String, pinned: Schema.Boolean },
  /**
   * The highlight moved onto a row that shows what it would run (`PaletteRow.previews`, the theme quick pick): the page
   * paints that row's command at once, and saves nothing until Enter runs the row.
   */
  Previewed: { command: PaletteCommand },
  /** The highlight left the row that was previewing: the page goes back to what it had. */
  Unpreviewed: { command: PaletteCommand },
})

/** The shell actions' chunk (`shell-actions.ts`), shared with WebMCP: fetched once, the rows list them from then on. */
class LoadActions extends Command.Service<LoadActions>()('palette/LoadActions', { args: {}, success: PaletteMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(() => loadShellActions.pipe(Effect.as(PaletteMessage.ActionsLoaded()))))
}

/** A frame: a lazy body mounts some frames after the shell opened its dialog. */
const nextFrame = Effect.promise(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))

/**
 * The caret in the query field. A lazy component's first mount races the ref that names the field, and the one-shot
 * `HtmlCommand.focus` of that mount found nothing: the palette opened with the caret still in the composer (dogfood
 * 2026-12-14, the phone pass and the first ⌘K after a turn). It takes the focus across the next few frames instead, and
 * a person's key or tap stops it at once.
 */
export class FocusInput extends Command.Service<FocusInput>()('palette/FocusInput', { args: {}, success: PaletteMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => {
      let personActed = false
      const acted = () => {
        personActed = true
      }
      return Effect.gen(function* () {
        document.addEventListener('keydown', acted, true)
        document.addEventListener('pointerdown', acted, true)
        let settled = 0
        for (let frame = 0; frame < 60 && settled < 3 && !personActed; frame += 1) {
          const element = document.querySelector<HTMLElement>('#palette-input')
          if (element !== null && element.isConnected) {
            if (document.activeElement !== element) element.focus()
            settled += 1
          }
          yield* nextFrame
        }

        return PaletteMessage.Focused()
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            document.removeEventListener('keydown', acted, true)
            document.removeEventListener('pointerdown', acted, true)
          }),
        ),
      )
    }),
  )
}

/**
 * Every open reads `tools.list` again, so an operation a plugin just exposed is a row without a page reload; the first
 * open fetches the form, call and render code with it.
 */
export class LoadTools extends Command.Service<LoadTools>()('palette/LoadTools', { args: {}, success: PaletteMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        loadPaletteTools.pipe(
          Effect.flatMap(body => body.list(client)),
          Effect.map(tools => PaletteMessage.ToolsLoaded({ tools })),
          Effect.catch(error => Effect.succeed(PaletteMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** One page command's row query (`PageCommand.rows`), read once per open when the query first names it. */
export class ReadRows extends Command.Service<ReadRows>()('palette/ReadRows', {
  args: { name: Schema.String, operation: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  success: PaletteMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (rows: { readonly name: string; readonly operation: string; readonly input: Record.ReadonlyRecord<string, Schema.Json> }) =>
        client.invokeById(rows.operation, rows.input, { readOnly: true }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
          Effect.map(answer => PaletteMessage.RowsRead({ name: rows.name, answer })),
          Effect.catch(error => Effect.succeed(PaletteMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * The scopes' rows for a query (`palette-scopes.ts`): typing restarts the run, so the delay debounces and only the query
 * that rests for 150 ms reaches the kernel; the rows at rest (Recent threads) are read at once. A typed query answers
 * several times, once per scope (`PaletteScopes.read`); `tab` asks that scope alone.
 */
export class ReadScopes extends Command.Service<ReadScopes>()('palette/ReadScopes', {
  args: { query: Schema.String, threadId: Schema.String, tab: Schema.optionalKey(Schema.String) },
  success: PaletteMessage,
  stream: true,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly query: string; readonly threadId: string; readonly tab?: string }) =>
        Stream.unwrap((input.query === '' ? Effect.void : Effect.sleep(Duration.millis(150))).pipe(Effect.as(PaletteScopes.read(input)))).pipe(
          Stream.provideService(KernelClient, client),
          Stream.map(read => PaletteMessage.ScopesFound({ query: input.query, read })),
        )
    }),
  )
}

/** A picker's rows: the list operation its field names, read once when the form opens. */
export class ReadPicks extends Command.Service<ReadPicks>()('palette/ReadPicks', {
  args: {
    field: Schema.String,
    list: Schema.String,
    rows: Schema.optionalKey(Schema.String),
    value: Schema.optionalKey(Schema.String),
    label: Schema.optionalKey(Schema.String),
    mark: Schema.optionalKey(PickMark),
  },
  success: PaletteMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        field,
        ...source
      }: {
        readonly field: string
        readonly list: string
        readonly rows?: string
        readonly value?: string
        readonly label?: string
        readonly mark?: typeof PickMark.Type
      }) =>
        loadPaletteTools.pipe(
          Effect.flatMap(body => body.readPicks(client, source)),
          Effect.map(options => PaletteMessage.PicksRead({ field, options })),
          Effect.catch(error => Effect.succeed(PaletteMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** A generated form's call: the operation by id, its output rendered with the exposure's `render` spec. */
export class RunTool extends Command.Service<RunTool>()('palette/RunTool', {
  args: { operation: Schema.String, input: Schema.Json },
  success: PaletteMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ operation, input }: { readonly operation: string; readonly input: Schema.Json }) =>
        loadPaletteTools.pipe(
          Effect.flatMap(body => body.answer(client, { _tag: 'RunTool', operation, input })),
          Effect.map(answer =>
            answer._tag === 'Tool'
              ? PaletteMessage.ToolAnswered({ result: answer.result })
              : PaletteMessage.ToolFailed({ message: answer._tag === 'Failed' ? answer.message : answer.state }),
          ),
          Effect.catch(error => Effect.succeed(PaletteMessage.ToolFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * A scope's create (`PaletteScope.capture`): the operation its row named, run with the input the declaration built — the
 * typed title and, from a column's row, its status — answered as the items it made, so the palette confirms them in place
 * rather than closing on a write nobody sees (`PaletteAction.Capture`).
 */
export class CaptureTo extends Command.Service<CaptureTo>()('palette/CaptureTo', {
  args: {
    scope: Schema.String,
    operation: Schema.String,
    input: Schema.Record(Schema.String, Schema.Json),
    list: Schema.optionalKey(Schema.String),
  },
  success: PaletteMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        scope,
        operation,
        input,
        list,
      }: {
        readonly scope: string
        readonly operation: string
        readonly input: Record.ReadonlyRecord<string, Schema.Json>
        readonly list?: string
      }) =>
        captureItems({ client, operation, input, list }).pipe(
          Effect.map(items => PaletteMessage.Captured({ scope, items })),
          Effect.catch(error => Effect.succeed(PaletteMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const PaletteInput = Html.ref('PaletteInput', 'input')
/** The form's Run: disabled while it runs, which drops the focus, so the answer hands it back (Escape stays the palette's). */
const ToolRun = Html.ref('ToolRun', 'button')

/** A form a row filled completely: Run takes the focus, so the Enter after the pick runs it. */
const FocusRun = Mount.make('PaletteFocusRun', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    // Mounted on the step's fields: Run sits in the form's action bar beside them.
    const target = (element.closest('form') ?? element).querySelector('#tool-run')
    if (target instanceof HTMLElement) target.focus()
  }),
)

/**
 * A form takes the focus on its first field as it appears, and a step-by-step form on each new step's: the row that
 * opened it was chosen from the query field.
 */
export const FocusFirstField = Mount.make('PaletteFocusFirstField', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    const target = element.querySelector('[data-tool-field] :is(input, textarea, button), #tool-run')
    if (target instanceof HTMLElement) target.focus()
  }),
)

const styles = {
  body: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }),
  screenBody: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }),
  screenMain: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }),
  /** Typed results stand on the chips and the field, by the thumb: a short list leaves its room at the top. */
  screenResults: css.class({ justifyContent: 'flex-end' }),
  tilesHost: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }),
  screenList: css.class({
    flex: '0 1 auto',
    minHeight: 0,
    minWidth: 0,
    padding: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    // One left edge of 16 px for the typed rows and their section headings too, as the field, tabs and tiles keep.
    '& > p[id^="palette-section"]': { paddingInline: 2 },
    '& > div > button[role="option"]': { paddingLeft: 2 },
    '& > div > [data-pin-row] > button[role="option"]': { paddingLeft: 2 },
    // Best result last on the screen and first in the document: the list opens scrolled to it, at the thumb.
    '&[data-upward]': { display: 'flex', flexDirection: 'column-reverse' },
    '&[data-upward] > *': { flex: 'none' },
    '&[data-upward] > div': { flexDirection: 'column-reverse' },
    // The one heading of an upward list (what an unmatched query could be used with) stays over its rows.
    '&[data-upward] > p[id^="palette-section"]': { order: 1 },
  }),
  screenFieldWrap: css.class({
    position: 'relative',
    flex: 'none',
    paddingInline: 2,
    paddingBlock: 1,
    backgroundColor: 'bg',
  }),
  screenField: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    boxSizing: 'border-box',
    minHeight: '46px',
    paddingLeft: 1.5,
    paddingRight: 0,
    paddingBlock: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg-subtle',
    '&:focus-within': { borderColor: 'accent' },
  }),
  screenInput: css.class({
    flex: 1,
    minWidth: 0,
    width: 0,
    height: '44px',
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'field',
    outline: 'none',
    _placeholder: { color: 'fg-subtle' },
  }),
  screenClose: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '44px',
    height: '44px',
    padding: 0,
    border: 'none',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    touchAction: 'manipulation',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    minWidth: 0,
    padding: 2,
    backgroundColor: 'bg-sidebar',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  cardMain: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.75,
    width: '100%',
    minWidth: 0,
    padding: 0,
    border: 'none',
    borderRadius: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  cardLines: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: 1, minWidth: 0 }),
  cardLabel: css.class({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 'lg',
    fontWeight: 'semibold',
    lineHeight: 'snug',
  }),
  cardActions: css.class({ display: 'flex', gap: 1, minWidth: 0 }),
  cardPrimary: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    minWidth: 0,
    minHeight: '44px',
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'fg',
    borderRadius: 'md',
    backgroundColor: 'fg',
    color: 'bg',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'medium',
    cursor: 'pointer',
    touchAction: 'manipulation',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  cardAction: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    minWidth: 0,
    minHeight: '44px',
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'medium',
    cursor: 'pointer',
    touchAction: 'manipulation',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  cardPrimaryDanger: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    minWidth: 0,
    minHeight: '44px',
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'danger',
    borderRadius: 'md',
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'medium',
    cursor: 'pointer',
    touchAction: 'manipulation',
    _hover: { backgroundColor: 'danger-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  askRow: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '58px',
    paddingInline: 2,
    paddingBlock: 0.75,
    borderWidth: 0,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    textAlign: 'left',
    cursor: 'pointer',
    touchAction: 'manipulation',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  askPlate: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '36px',
    height: '36px',
    borderRadius: 'md',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
  }),
  searchRow: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 1.25,
    paddingBlock: 0,
    paddingInline: 1.75,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg-subtle',
  }),
  input: css.class({
    // A long query keeps its own column: the chip at the field's right never slides over the text, so the input may
    // shrink to nothing (council 2026-12-14: the typed text ran under the scope chip).
    flex: 1,
    minWidth: 0,
    width: 0,
    height: '48px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    outline: 'none',
    _placeholder: { color: 'fg-subtle' },
    phone: { height: '52px' },
  }),
  /**
   * A row that the list's bottom edge cuts keeps a gap before the footer's hairline, so it reads as a row below rather
   * than as a row sliced by the bar (council r4: no half row looks clipped at the footer).
   */
  list: css.class({ minHeight: 0, padding: 0.75, paddingBlockEnd: '12px', overflowY: 'auto', scrollPaddingBlockEnd: '12px' }),
  /** At rest a section label pins to the list's top: its rows never slide under it and a fold never shows it alone. */
  sectionHeading: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    margin: 0,
    paddingBlock: 0.5,
    paddingInline: 0.75,
    backgroundColor: 'bg-raised',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  row: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    width: '100%',
    minHeight: '40px',
    paddingBlock: 1,
    paddingInline: 1.5,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'pointer',
    // DESIGN: a selected row is a wash and an accent edge, so it reads in greyscale too; hover is the wash alone.
    _hover: { backgroundColor: 'bg-hover' },
    // B (council round 2): one wash read 1.17:1 over the panel; two layers of the same 8 % ink step it once.
    '&[data-active="true"]': { backgroundColor: 'bg-active', backgroundImage: 'linear-gradient(to right, bg-active, bg-active)' },
    '&[data-active="true"]::before': { content: '""', position: 'absolute', insetBlock: 0, insetInlineStart: 0, width: '2px', backgroundColor: 'accent' },
    '&[data-lines="2"]': { minHeight: '44px' },
    // A phone's row is the Touch row plus a step: 48 px, thumb-first (council 2026-12-14).
    phone: { minHeight: '48px' },
  }),
  /** Room at the row's end for its pin button, on every row of a list so the noun column stays one column. */
  rowBesidePin: css.class({ paddingRight: 5, phone: { paddingRight: 6 } }),
  /** A row and its pin button: the button lies over the row's end, so the highlight still spans the whole width. */
  pinRow: css.class({
    position: 'relative',
    display: 'flex',
    minWidth: 0,
    // A pointer finds the button on the row it is over; a finger has no hover, so a touch screen always shows it.
    _hover: { '& > [data-palette-pin]': { opacity: 1 } },
    '&[data-pin-row="active"] > [data-palette-pin]': { opacity: 1 },
  }),
  pin: css.class({
    position: 'absolute',
    insetBlock: 0,
    insetInlineEnd: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '40px',
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    opacity: 0,
    touchAction: 'manipulation',
    _hover: { color: 'fg' },
    _focusVisible: { opacity: 1, outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-pressed="true"]': { opacity: 1, color: 'accent-ink' },
    phone: { width: '48px', opacity: 1 },
    '@media (hover: none)': { opacity: 1 },
  }),
  /** The Search screen's pinned rows, over the tiles: a long list scrolls in its own part and leaves the tiles their place. */
  screenPins: css.class({
    flex: 'none',
    maxHeight: '40%',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    // Nothing is chosen until the keys can choose: the highlight waits for the field's focus.
    '&[data-quiet] button[role="option"]': { backgroundColor: 'transparent', backgroundImage: 'none' },
    '&[data-quiet] button[role="option"]::before': { display: 'none' },
    '& > div > [data-pin-row] > button[role="option"]': { paddingLeft: 2 },
  }),
  lines: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', flex: 1, minWidth: 0 }),
  descriptionRow: css.class({ display: 'flex', maxWidth: '100%', color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  metaHead: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }),
  metaTail: css.class({ flex: 'none' }),
  label: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'medium' }),
  match: css.class({ backgroundColor: 'transparent', color: 'accent-ink', fontWeight: 'semibold' }),
  /** The verb that takes something away reads in the danger ink, its plate in the danger wash (council 2026-12-14). */
  dangerLabel: css.class({ color: 'danger-ink' }),
  dangerPlate: css.class({ backgroundColor: 'danger-subtle', borderColor: 'danger-subtle', color: 'danger-ink' }),
  /** A hairline above the one row that cannot be undone, splitting it from the page's reversible verbs. */
  divider: css.class({ flex: 'none', height: '1px', marginInline: 0.75, marginBlock: 0.5, backgroundColor: 'border' }),
  /** On the selected row's wash, the muted line and the noun take the next step of the text ramp (grey on grey). */
  mutedOnActive: css.class({ color: 'fg-muted' }),
  /**
   * The row's glyph plate: 24 px, one identity tone (`kind-*`), neutral for anything the tone table does not know. The
   * neutral plate keeps a hairline so it stays visible on the selected row's wash in light.
   */
  plate: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    boxSizing: 'border-box',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'lg',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
  }),
  /** A bare glyph in the same 28 px column, for an action listed inside a row that is already tinted (no box in a box). */
  plateBare: css.class({ borderColor: 'transparent', backgroundColor: 'transparent' }),
  /** Pulled left by the gap after Back so the header plate starts on the rows' icon column (14 + 28 + 10 − 10 = 42). */
  headPlate: css.class({ marginInlineStart: '-10px' }),
  /** The glyph keeps its size inside the bigger plate: the tint must never outweigh the symbol. */
  plateGlyph: css.class({ width: '16px', height: '16px' }),
  /** A read in flight: a 2 px accent strip in the field's own hairline, so a cached list never looks frozen. */
  loadingStrip: css.class({ flex: 'none', height: '2px', backgroundColor: 'accent' }),
  /** The Search screen's read strip takes no height: its line is drawn above it, over the results' last 2 px, so they stand still when a read starts or ends. */
  screenLoadingStrip: css.class({
    position: 'relative',
    zIndex: 1,
    flex: 'none',
    height: 0,
    '&::before': { content: '""', position: 'absolute', insetInline: 0, top: '-2px', height: '2px', backgroundColor: 'accent' },
  }),
  /** The first open's rows, before any read answered: bars that say "loading", and that no key can select. */
  skeleton: css.class({ display: 'flex', flexDirection: 'column', gap: 1, padding: 0.75 }),
  skeletonRow: css.class({ display: 'flex', alignItems: 'center', gap: 1.25, minHeight: '40px', paddingBlock: 1, paddingInline: 1.5 }),
  skeletonPlate: css.class({ flex: 'none', width: '28px', height: '28px', borderRadius: 'lg', backgroundColor: 'bg-muted' }),
  skeletonLine: css.class({ flex: 1, height: '12px', borderRadius: 'xs', backgroundColor: 'bg-muted' }),
  /** A scope whose read failed: its own row with a Retry, never a shorter list that reads as zero results. */
  failures: css.class({ display: 'flex', flexDirection: 'column', flex: 'none' }),
  failure: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 1,
    margin: 0,
    paddingInline: 1.75,
    paddingBlock: 0.75,
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  /** The failure's own mark: a warning glyph, not a coloured sentence (council r3). */
  failureGlyph: css.class({ width: '16px', height: '16px', color: 'warning-ink' }),
  failureRetry: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    minHeight: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  /** A phone's sheet: Cancel closes it, as a sheet's own chrome does. */
  cancel: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    minHeight: '28px',
    paddingInline: 0.5,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
  }),
  /** The actions page's header: the row's own glyph, label and kind, so the person never loses which row they act on. */
  objectHead: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 1.25,
    paddingInline: 1.75,
    paddingBlock: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  back: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'base',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
  }),
  objectMeta: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  /** A fixed slot for the row's `›`: the kind column keeps its column whether a row opens a page or not. */
  chevronSlot: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '12px',
    height: '16px',
    color: 'fg-subtle',
  }),
  /** The noun at the row's right edge: a fixed column, so every row's word lands under the one above it. */
  // On the active row's wash `fg-subtle` reads 3.95:1 in dark mode; `fg-muted` keeps 4.5:1.
  kind: css.class({ flex: 'none', minWidth: '72px', color: 'fg-subtle', fontSize: 'xs', textAlign: 'right', '[data-active="true"] &': { color: 'fg-muted' } }),
  /** A trailing note in the subtle ink (`3 of 4`), at the row's right before its chevron slot. */
  rowHint: css.class({
    flex: 'none',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    '[data-active="true"] &': { color: 'fg-muted' },
  }),
  /** The mark's own column, reserved on every row: a waiting row must not indent its plate or its title. */
  stateSlot: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', justifyContent: 'center', width: '14px', height: '14px' }),
  // DSH's thread marks: a ring while it works, a dot while it waits on someone, × when it failed, ✓ when done.
  state: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '14px',
    height: '14px',
    boxSizing: 'border-box',
    borderRadius: 'full',
    color: 'fg-subtle',
    fontSize: 'sm',
    lineHeight: 1,
    '&[data-state="working"]': { borderWidth: '1.5px', borderStyle: 'solid', borderColor: 'accent', borderTopColor: 'transparent' },
    '&[data-state="waiting"]': {
      borderWidth: '3px',
      borderStyle: 'solid',
      borderColor: 'transparent',
      backgroundColor: 'warning',
      backgroundClip: 'padding-box',
    },
    '&[data-state="failed"]': { color: 'danger-ink' },
    '&[data-state="done"]': { color: 'success-ink' },
  }),
  // A phone has no keyboard to press them with.
  keys: css.class({ display: 'inline-flex', flex: 'none', gap: 0.5, phone: { display: 'none' } }),
  keysThen: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  key: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '20px',
    height: '20px',
    paddingInline: 0.5,
    boxSizing: 'border-box',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontFamily: 'inherit',
    fontSize: 'xs',
  }),
  /** The one scope control: a chip at the field's right, before Ask the agent. */
  chip: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-active' },
    phone: { minHeight: '44px', minWidth: '44px', justifyContent: 'center' },
  }),
  /** The chip's menu, under the field: one row per scope, the chosen one marked. */
  menu: css.class({
    display: 'flex',
    flex: 'none',
    flexDirection: 'column',
    gap: 'px',
    padding: 0.75,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  menuRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-active="true"]': { backgroundColor: 'bg-active' },
    phone: { minHeight: '44px' },
  }),
  menuPlate: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    color: 'fg-muted',
  }),
  menuLabel: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  hideOnPhone: css.class({ phone: { display: 'none' } }),
  ask: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  footer: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 2,
    paddingInline: 1.75,
    paddingBlock: 0.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-muted',
    fontSize: 'xs',
    // A phone keeps the bar (S5/S7): a finger must see how to open a row's actions and how to close.
    phone: { display: 'flex', paddingBlock: 0.5 },
  }),
  hint: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5 }),
  /** The action bar pushes the verbs left and the ways out right, as Raycast's does. */
  footerGap: css.class({ flex: 1 }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0, padding: 1.75, overflowY: 'auto' }),
  formHead: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1 }),
  title: css.class({ margin: 0, fontSize: 'base', fontWeight: 'semibold' }),
  step: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  formDescription: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  fields: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm' }),
  fieldLabel: css.class({ color: 'fg', fontWeight: 'medium' }),
  fieldDescription: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  confirm: css.class({ display: 'flex', alignItems: 'center', gap: 1, color: 'danger-ink', fontSize: 'sm', phone: { minHeight: '44px' } }),
  actions: css.class({ display: 'flex', justifyContent: 'space-between', gap: 1, paddingTop: 0.5 }),
  // The palette footer's key hints, pressable: Escape and Enter, as Raycast's action bar names them.
  action: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    _disabled: { cursor: 'default', opacity: 0.6 },
    phone: { minHeight: '44px', minWidth: '44px' },
  }),
  primaryAction: css.class({ color: 'fg', fontWeight: 'medium' }),
  output: css.class({ margin: 0, maxHeight: '220px', overflow: 'auto', fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'pre-wrap' }),
  status: css.class({ color: 'fg-muted' }),
  table: css.class({ width: '100%', borderCollapse: 'collapse', fontSize: 'xs', '& th, & td': { paddingInline: 0.75, paddingBlock: 0.5, textAlign: 'left' } }),
}

/**
 * A row's plate per identity tone (council 2026-12-14): the shell's whole tone→token table. A tone it does not know, and a
 * command or an operation, draw the neutral plate — colour is decoration a contribution may add, never a requirement.
 */
const plateTones: Readonly<Record<string, string>> = {
  thread: css.class({ backgroundColor: 'kind-thread-subtle', borderColor: 'kind-thread-subtle', color: 'kind-thread' }),
  message: css.class({ backgroundColor: 'kind-message-subtle', borderColor: 'kind-message-subtle', color: 'kind-message' }),
  backlog: css.class({ backgroundColor: 'kind-backlog-subtle', borderColor: 'kind-backlog-subtle', color: 'kind-backlog' }),
  file: css.class({ backgroundColor: 'kind-file-subtle', borderColor: 'kind-file-subtle', color: 'kind-file' }),
}

/** A view's row (`view:<plugin>`) wears its plugin's tone, the one its rail tile, tab and Discover card wear. */
const viewPlate = css.class({ borderColor: 'transparent' })

const plateClass = (tone: string) => (tone.startsWith('view:') ? classes(viewToneOf(tone.slice('view:'.length)).tint, viewPlate) : (plateTones[tone] ?? ''))

/** What a state's mark says to a reader: the dot is decoration, the word is the fact. */
const stateWords: Readonly<Record<string, string>> = { failed: 'Failed', done: 'Done', waiting: 'Waiting for you', working: 'Working' }

/** The glyph a row's plate draws: the contributor's mask name, or the generic command glyph when it names none. */
const glyphNameOf = (icon: string): keyof typeof iconMasks => (icon !== '' && isMask(icon) ? icon : 'command')

const PaletteModel = Schema.Struct({
  query: Schema.String,
  /** The field holds the caret: the Search screen's X shows while text or focus is there. */
  focused: Schema.optionalKey(Schema.Boolean),
  /** The row the keys highlight; empty means the first one. */
  active: Schema.String,
  /** The chosen scope: Everything (`''`), the commands alone (`>`) or a scope's id. */
  scope: Schema.String,
  /** The scope chip's menu is open. */
  menu: Schema.Boolean,
  /** The scopes' last read: the tabs on offer and their rows for `scopedQuery`. */
  /** This open's scopes read answered once: before it does, the list is skeleton bars, never a Commands-only resting list. */
  answered: Schema.Boolean,
  /** The form opened from a row with every required field filled: its Run button takes the focus, one Enter runs it. */
  prefilled: Schema.Boolean,
  scoped: ScopesRead,
  scopedQuery: Schema.String,
  /** The one scope the last read asked, or `everything`: another tab's rows are unknown, not absent. */
  tab: Schema.String,
  /** The open nested page's title, while `scope` is one (`page:<action>`). */
  pageTitle: Schema.String,
  /** The command row whose own actions page is open (`PaletteRow.actions`), or null. */
  rowActions: Schema.NullOr(Schema.Struct({ key: Schema.String, title: Schema.String, icon: Schema.String, actions: Schema.Array(PaletteRowAction) })),
  /** The pin of the row whose actions page is open, or null when that row cannot be pinned. */
  actionPin: Schema.NullOr(ActionPin),
  /** The row's object, while its actions page is open (⌘K on a row); the prop's object otherwise. */
  object: Schema.NullOr(RowObject),
  /** Where Escape returns when the actions page closes: the query and the highlighted row it opened from. */
  before: Schema.NullOr(Schema.Struct({ query: Schema.String, active: Schema.String })),
  loading: Schema.Boolean,
  error: Schema.String,
  /** What `tools.list` offered at this open: one generated row per exposed operation. */
  tools: Schema.Array(PaletteTool),
  /** The shell actions' chunk arrived: the rows read it from its module (`loadedShellActions`), functions and all. */
  actionsReady: Schema.Boolean,
  /** The page commands whose row query this open asked for already. */
  asked: Schema.Array(Schema.String),
  /** Their answers, by action name. */
  queried: Schema.Record(Schema.String, Schema.Json),
  /** The generated action being filled in; `null` lists the rows. */
  form: Schema.NullOr(ToolForm),
  /** The pickers' rows of the open form, by field. */
  picks: Schema.Record(Schema.String, Schema.Array(PickOption)),
  result: Schema.NullOr(ToolResult),
  running: Schema.Boolean,
  /** What a scope's create made at this open, and the scope it belongs to; `null` until one runs. */
  captured: Schema.NullOr(Schema.Struct({ scope: Schema.String, items: Schema.Array(Schema.Json) })),
})
type PaletteModel = typeof PaletteModel.Type

const PaletteDef = Html.component({
  name: 'Palette',
  props: PaletteProps,
  model: PaletteModel,
  message: PaletteMessage,
  events: PaletteEvents,
  // The Search screen's tiles (category chips and docklayout's own tiles), placed above the field while the query is empty.
  slots: ['tiles'],
})

/**
 * What the palette lists for its model and the shell's current context: the same ranking the shell's rows always had
 * (`PaletteRows.rows`). The context is the live prop, never a copy taken at open: a plugin panel that registers while the
 * palette is open (the plugins' UI loads after boot) gets its row without the query changing.
 */
/** The row kind a plugin declares for the row the palette opened on, while that plugin is on. */
const kindOf = (object: RowObject | null) => (object === null ? undefined : pageRegistry.rowKinds().find(kind => kind.kind === object.kind))

/**
 * The focused row's actions, from the exposed operations this open read, its destructive ones last (council 2026-12-14):
 * the eight at most the kind curates, with the verb that cannot be undone at the bottom of the panel.
 */
const objectRowsOf = (model: PaletteModel, object: RowObject | null) => {
  const kind = kindOf(object)
  if (kind === undefined || object === null) return []
  const body = loadedPaletteTools()
  const destructive = (row: { readonly key: string }) => {
    const operation = row.key.slice('object:'.length)
    const tool = model.tools.find(each => each.operation === operation)
    return body !== undefined && tool !== undefined && body.isDestructive(tool)
  }
  const rows = PaletteRows.objectRows({ kind, object, tools: model.tools })
  return [...rows.filter(row => !destructive(row)), ...rows.filter(row => destructive(row))]
}

/** A form opened from a row gets the row's id in the field its operation names that kind by. */
const filledFromRow = (form: ToolForm, tools: ReadonlyArray<PaletteTool>, object: RowObject | null) => {
  const kind = kindOf(object)
  const tool = tools.find(each => each.operation === form.operation)
  const action = kind === undefined || tool === undefined ? undefined : rowActions({ kind, tools: [tool] })[0]
  if (action === undefined || object === null || Object.keys(form.value).length > 0) return { form, prefilled: false }
  return { form: { ...form, value: { [action.field]: object.id } }, prefilled: action.complete }
}

export const paletteRows = (model: PaletteModel, context: PaletteContext, object: RowObject | null = model.object): ReadonlyArray<BoundPaletteRow> =>
  WebCommands.rows(
    PaletteRows.rows({
      query: model.query,
      context,
      tools: model.tools,
      actions: loadedShellActions() ?? [],
      queried: model.queried,
      // A read for an older query lists nothing: its rows would run for words no longer typed.
      scoped:
        model.scopedQuery === model.query.trim()
          ? model.scoped
          : {
              scopes: model.scoped.scopes,
              rows: {},
              ...(model.scoped.fallbacks === undefined ? {} : { fallbacks: model.scoped.fallbacks }),
              ...(Object.keys(model.scoped.failures ?? {}).length === 0 ? {} : { failures: model.scoped.failures }),
            },
      scope: model.scope,
      object: objectRowsOf(model, object),
      rowActions: model.rowActions?.actions ?? [],
      ...(model.actionPin === null ? {} : { pinAction: PaletteRows.pinAction(model.actionPin.pin, model.actionPin.pinned) }),
      loading: model.loading,
      ...(model.captured === null ? {} : { captured: model.captured }),
    }),
  )

/** The row queries a query names now and this open has not read: each command's, once. */
const rowReads = (model: PaletteModel, context: PaletteContext) => {
  const query = { ...context, query: model.query }
  const reads = (loadedShellActions() ?? []).flatMap(action => {
    const read = model.asked.includes(action.name) ? undefined : action.rows?.read(query)
    return read === undefined ? [] : [{ name: action.name, ...read }]
  })
  return { asked: [...model.asked, ...reads.map(read => read.name)], commands: reads.map(read => ReadRows.make(read)) }
}

/** The search for a scope's tab: that scope alone when it lists rows of its own, every scope for the rest. */
const searchFor = (input: { readonly query: string; readonly threadId: string; readonly scope: string; readonly scopes: ReadonlyArray<PaletteScope> }) => {
  const tab = input.scopes.some(scope => scope.id === input.scope) ? input.scope : everything
  return { tab, command: ReadScopes.make({ query: input.query.trim(), threadId: input.threadId, ...(tab === everything ? {} : { tab }) }) }
}

const activeKey = (model: PaletteModel, rows: ReadonlyArray<BoundPaletteRow>) =>
  rows.some(row => row.key === model.active) ? model.active : (rows[0]?.key ?? '')

/** Every registration on the page's registry: the plugins' page commands arrive with `ui.contributions`. */
const commandChanges = Stream.callback<PaletteMessage>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => pageRegistry.subscribe(() => Queue.offerUnsafe(queue, PaletteMessage.CommandsChanged()))),
    unsubscribe => Effect.sync(unsubscribe),
  ).pipe(Effect.andThen(Effect.never)),
)

/**
 * The row a finger is on, by the palette's own attribute: the shell's list-row press looks for a kind's attribute and
 * never matches one of these, so a hold inside the sheet belongs to the palette alone.
 */
const paletteRowKeyAt = (target: EventTarget | null): string | undefined =>
  target instanceof Element ? (target.closest('#palette-list [data-value]')?.getAttribute('data-value') ?? undefined) : undefined

/**
 * A finger held on a row there asks for what it offers: the same hold, slop and swallowed release a list row gives
 * (`shell/row-press.ts`), fetched as this body subscribes so the entry pays nothing for it.
 */
const rowHeld = Stream.unwrap(
  pageCode(() => import('../shell/row-press.ts')).pipe(
    Effect.map(chunk => chunk.RowHold.on(paletteRowKeyAt).pipe(Stream.map(({ target }) => PaletteMessage.RowHeld({ key: target })))),
  ),
)

/** What a row is pinned as, or undefined for a row that cannot be pinned (a create, a fallback, an action's own row). */
const pinOf = (row: BoundPaletteRow, pins: PaletteContext['searchPins']): ActionPin | undefined => {
  if (row.pin === undefined || row.fallback === true) return undefined
  const pin: SearchPin = {
    key: row.pin,
    label: row.label,
    command: row.command,
    ...(row.kind === '' ? {} : { kind: row.kind }),
    ...(row.icon === '' ? {} : { icon: row.icon }),
    ...(row.tone === '' ? {} : { tone: row.tone }),
    ...(row.object === undefined ? {} : { object: { kind: row.object.kind, id: row.object.id, label: row.object.label } }),
  }
  return { pin, pinned: SearchPins.has(pins, row.pin) }
}

/** What a row offers beyond its own press: its object's curated page, a command row's own actions, or its pin alone. */
const openedBy = (row: BoundPaletteRow | undefined, pins: PaletteContext['searchPins']): PaletteMessage | undefined => {
  if (row === undefined) return undefined
  const pin = pinOf(row, pins) ?? null
  if (row.object !== undefined) return PaletteMessage.ObjectOpened({ object: row.object, pin })
  const actions = row.actions ?? []
  if (actions.length === 0 && pin === null) return undefined
  return PaletteMessage.RowActionsOpened({ key: row.key, title: row.label, icon: row.icon, actions, pin })
}

/** A field's element id from its path: `tool-field-due-day`, as tests and WebMCP find it. */
const fieldId = (path: ReadonlyArray<string>) => `tool-field-${path.join('-').replace(/[^A-Za-z0-9_-]/gu, '-')}`

export const PaletteNoDeps = PaletteDef.make({
  init: $ => {
    const query = $.props.query
    const kind = kindOf($.props.object)
    const heading = kind === undefined || $.props.object === null ? '' : PaletteRows.objectHeading(kind, $.props.object)
    const onObject = $.props.objectOnly && heading !== ''
    const seeded = $.set({
      query,
      focused: false,
      active: '',
      scope: onObject ? objectPage : everything,
      menu: false,
      rowActions: null,
      actionPin: null,
      object: $.props.object,
      before: null,
      scoped: { scopes: PaletteScopes.known($.props.context.threadId), rows: {}, error: '', failures: {} },
      scopedQuery: '',
      tab: everything,
      pageTitle: onObject ? heading : '',
      // Every open reads its scopes (the Recent rows at rest): before that answer the list is skeleton bars, so a resting
      // palette never draws its Commands alone for as long as the Recent objects take to arrive (council r4).
      loading: query.trim() !== '',
      answered: false,
      error: $.props.error,
      tools: [],
      actionsReady: loadedShellActions() !== undefined,
      asked: [],
      queried: {},
      form: $.props.tool === '' ? null : ToolCatalog.formFor($.props.tool),
      prefilled: false,
      picks: {},
      result: null,
      running: false,
      captured: null,
    })
    const rows = rowReads(seeded.model, $.props.context)
    const opened = seeded.evolve({ asked: rows.asked })
    const capture = $.props.capture
    const reads = [
      LoadTools.make(),
      ...(loadedShellActions() === undefined ? [LoadActions.make()] : []),
      ...rows.commands,
      // A scope's create the shell seeded (`PaletteAction.Capture`): its rows confirm what it made in place.
      ...(capture === null
        ? []
        : [
            CaptureTo.make({
              scope: capture.scope,
              operation: capture.operation,
              input: capture.input,
              ...(capture.list === undefined ? {} : { list: capture.list }),
            }),
          ]),
    ]
    const search = [ReadScopes.make({ query: query.trim(), threadId: $.props.context.threadId })]
    // A form opened by a command takes its own focus as it mounts; the rows start in the query field, except on a sheet.
    return $.props.tool === '' && !$.props.sheet && $.props.screen !== true
      ? opened.run(...reads, ...search, FocusInput.make())
      : opened.run(...reads, ...search)
  },
  update: {
    // A typed `t:` or `>` picks that scope and leaves the rest in the field, as VS Code's `>` does; typing closes the menu.
    Typed: ($, { value }) => {
      const prefixed = PaletteScopes.prefixed(value, $.model.scoped.scopes)
      const query = prefixed?.rest ?? value
      const scope = prefixed?.scope ?? $.model.scope
      const search = searchFor({ query, threadId: $.props.context.threadId, scope, scopes: $.model.scoped.scopes })
      const typed = $.evolve({ query, scope, tab: search.tab, menu: false, active: '', loading: query.trim() !== '', error: '' })
      const rows = rowReads(typed.model, $.props.context)
      return typed.evolve({ asked: rows.asked }).run(...rows.commands, search.command)
    },
    // The last read may have asked one tab alone (`t:`): a wider list, or another tab, reads what it is missing.
    ScopeChosen: ($, { scope }) => {
      const focus = HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused())
      const chosen = $.evolve({ scope, menu: false, active: '' })
      const { query, scoped, tab } = $.model
      const search = searchFor({ query, threadId: $.props.context.threadId, scope, scopes: scoped.scopes })
      if (tab === everything || tab === search.tab) return chosen.run(focus)
      return chosen.evolve({ tab: search.tab, loading: query.trim() !== '' }).run(focus, search.command)
    },
    MenuToggled: $ => $.evolve({ menu: !$.model.menu }),
    Cleared: $ => {
      const cleared = $.evolve({ query: '', menu: false, active: '', loading: false, error: '' })
      const rows = rowReads(cleared.model, $.props.context)
      return cleared.evolve({ asked: rows.asked }).run(
        ...rows.commands,
        ReadScopes.make({ query: '', threadId: $.props.context.threadId }),
        HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused()),
      )
    },
    InputFocused: ($, { focused }) => $.evolve({ focused }),
    FieldFilled: ($, { value }) => $.run(HtmlCommand.focus(PaletteInput, () => PaletteMessage.Typed({ value }))),
    Retried: $ => {
      const { query, scope, scoped } = $.model
      const search = searchFor({ query, threadId: $.props.context.threadId, scope, scopes: scoped.scopes })
      return $.evolve({ loading: true, error: '', tab: search.tab }).run(search.command)
    },
    PageOpened: ($, { page, title }) =>
      $.evolve({ scope: page, tab: everything, pageTitle: title, menu: false, query: '', active: '' }).run(
        ReadScopes.make({ query: '', threadId: $.props.context.threadId }),
        HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused()),
      ),
    // A scope's create answered: the field clears, and the items it made lead the rows to open each; a refusal keeps the
    // text where it was, so it can be fixed and sent again.
    Captured: ($, { scope, items }) =>
      $.evolve({ captured: { scope, items }, scope: everything, tab: everything, pageTitle: '', query: '', active: '', loading: false, error: '' }).run(
        ReadScopes.make({ query: '', threadId: $.props.context.threadId }),
        HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused()),
      ),
    RowActionsOpened: ($, { key, title, icon, actions, pin }) =>
      $.evolve({
        scope: rowActionsPage,
        tab: everything,
        pageTitle: title,
        rowActions: { key, title, icon, actions },
        actionPin: pin,
        before: { query: $.model.query, active: $.model.active },
        query: '',
        active: '',
        menu: false,
      }).run(ReadScopes.make({ query: '', threadId: $.props.context.threadId })),
    RowActionsBack: $ => {
      const before = $.model.before
      return $.evolve({
        scope: everything,
        tab: everything,
        loading: (before?.query.trim() ?? '') !== '',
        pageTitle: '',
        rowActions: null,
        before: null,
        query: before?.query ?? $.model.query,
        active: before?.active ?? '',
      }).run(
        ReadScopes.make({ query: before?.query.trim() ?? '', threadId: $.props.context.threadId }),
        HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused()),
      )
    },
    // VS Code's theme picker paints the editor as the arrows move: a row that previews what it would run tells the shell
    // which one the highlight is on, and which one it left.
    ObjectOpened: ($, { object, pin }) =>
      $.evolve({
        scope: objectPage,
        tab: everything,
        object,
        actionPin: pin,
        before: { query: $.model.query, active: $.model.active },
        query: '',
        active: '',
        menu: false,
      }).run(ReadScopes.make({ query: '', threadId: $.props.context.threadId })),
    // Escape from a row's actions: Everything, with the query and the highlight the person had.
    ObjectBack: $ => {
      const before = $.model.before
      return $.evolve({
        scope: everything,
        tab: everything,
        loading: (before?.query.trim() ?? '') !== '',
        object: $.props.object,
        before: null,
        query: before?.query ?? $.model.query,
        active: before?.active ?? '',
      }).run(
        ReadScopes.make({ query: before?.query.trim() ?? '', threadId: $.props.context.threadId }),
        HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused()),
      )
    },
    // A held row opens what it offers: the same two messages Mod+. sends, found from the row the finger was on.
    RowHeld: ($, { key }) => {
      const next = openedBy(
        paletteRows($.model, $.props.context).find(candidate => candidate.key === key),
        $.props.context.searchPins,
      )
      return next === undefined ? $ : $.run(HtmlCommand.waitForPaint(() => next))
    },
    Moved: ($, { key }) => {
      const rows = paletteRows($.model, $.props.context)
      const before = rows.find(row => row.key === activeKey($.model, rows))
      const after = rows.find(row => row.key === key)
      const moved = $.evolve({ active: key }).run(RevealListRow.make({ id: `palette-row-${key}` }).pipe(Command.asNoop))
      if (after?.previews === true) return moved.emit(PaletteEvents.Previewed({ command: after.command }))
      return before?.previews === true ? moved.emit(PaletteEvents.Unpreviewed({ command: before.command })) : moved
    },
    // A row is the command it names (`ui-control/commands.ts`): the shell runs it through the page's controller, so a
    // row that opens an operation's form is `page.palette.tool` and this body remounts on the seed with the form.
    Ran: ($, { command }) => $.emit(PaletteEvents.Ran({ command })),
    // Escape: a preview the highlight left behind is put back before the palette goes (`ShellAction.preview` with no input).
    Closed: $ => {
      const rows = paletteRows($.model, $.props.context)
      const active = rows.find(row => row.key === activeKey($.model, rows))
      const closed = $.emit(PaletteEvents.Closed())
      return active?.previews === true ? $.emit(PaletteEvents.Unpreviewed({ command: active.command })).emit(PaletteEvents.Closed()) : closed
    },
    // A tab whose plugin went off while the palette was open falls back to Everything.
    // A typed query answers once per scope: each answer adds its rows in their ranked place, and the highlight follows
    // them: a row the person moved to stays, while the first row (the best match) takes the highlight whenever they did
    // not choose one.
    ScopesFound: ($, { query, read }) => {
      // An answer to words no longer typed says nothing about the ones that are.
      if (query !== $.model.query.trim()) return $
      const waiting = read.waiting ?? []
      // A prefix seeded (`page.palette.open` with `t:`) or typed before the first read names its tab once the scopes are known.
      const seeded = $.model.scope === everything ? PaletteScopes.prefixed($.model.query, read.scopes) : null
      if (seeded !== null) {
        const search = searchFor({ query: seeded.rest, threadId: $.props.context.threadId, scope: seeded.scope, scopes: read.scopes })
        return $.evolve({ scoped: read, scope: seeded.scope, tab: search.tab, query: seeded.rest, active: '', loading: seeded.rest.trim() !== '' }).run(
          search.command,
        )
      }
      // The same words asked again (a wider tab, Retry): a scope still being read keeps the rows it had.
      const again = $.model.scopedQuery === query
      const kept = again ? Record.filter($.model.scoped.rows, (_rows, id) => waiting.includes(id)) : {}
      const chosen = $.model.active
      const next = $.evolve({
        scoped: { ...read, rows: { ...kept, ...read.rows } },
        scopedQuery: query,
        answered: $.model.answered || waiting.length === 0 || Object.keys(read.rows).length > 0,
        loading: waiting.length > 0,
        // A refusal the shell seeded stays until the person types; a scope that could not be read says so.
        error: read.error === '' ? $.model.error : read.error,
        scope:
          $.model.scope === everything ||
          $.model.scope === commandsOnly ||
          $.model.scope.startsWith('page:') ||
          // A quick add stays open while its scope is still on offer: its plugin turned off falls back to Everything.
          read.scopes.some(scope =>
            $.model.scope.startsWith('capture:') ? scope.capture !== undefined && capturePage(scope.id) === $.model.scope : scope.id === $.model.scope,
          )
            ? $.model.scope
            : everything,
      })
      if (chosen === '') return next
      const rows = paletteRows(next.model, $.props.context)
      const reveal = (key: string) => RevealListRow.make({ id: `palette-row-${key}` }).pipe(Command.asNoop)
      // What the person saw before this answer: a typed query lists its commands at once, an opened palette nothing yet.
      const drawn = query !== '' || (again && $.model.answered) ? paletteRows($.model, $.props.context) : []
      const place = drawn.findIndex(row => row.key === chosen)
      if (rows.some(row => row.key === chosen)) return place !== -1 && rows.findIndex(row => row.key === chosen) > place ? next.run(reveal(chosen)) : next
      // The chosen row is gone: the first row takes over, in view, and stays when more rows arrive.
      const first = next.evolve({ active: '' })
      return place > 0 && rows[0] !== undefined ? first.run(reveal(rows[0].key)) : first
    },
    ToolsLoaded: ($, { tools }) => {
      const filled = $.model.form === null ? undefined : filledFromRow($.model.form, tools, $.props.object)
      const loaded = filled === undefined ? $.evolve({ tools }) : $.evolve({ tools, form: filled.form, prefilled: filled.prefilled })
      const form = loaded.model.form
      const tool = form === null ? undefined : tools.find(each => each.operation === form.operation)
      const body = loadedPaletteTools()
      if (form === null || tool === undefined || body === undefined) return loaded
      const shape = body.formOf(tool)
      const pickers = shape.fields.flatMap(field => (field.picker === undefined ? [] : [{ field: field.name, ...field.picker }]))
      // Linear's contextual default: a thread picker starts on the thread the palette was opened from.
      const focused = $.props.context.threadId
      const value = pickers.reduce(
        (seeded, picker) =>
          picker.list === 'threads.list' && focused !== '' && seeded[picker.field] === undefined ? { ...seeded, [picker.field]: focused } : seeded,
        form.value,
      )
      // A form a row filled completely opens on its last step (Raycast's ↵ on an action whose arguments are known): Enter runs it.
      const step = loaded.model.prefilled && shape.stepped ? Math.max(shape.fields.length - 1, 0) : form.step
      return loaded.evolve({ form: { ...form, value, step } }).run(...pickers.map(picker => ReadPicks.make(picker)))
    },
    PicksRead: ($, { field, options }) => $.evolve({ picks: { ...$.model.picks, [field]: options } }),
    ActionsLoaded: $ => {
      const ready = $.evolve({ actionsReady: true })
      const rows = rowReads(ready.model, $.props.context)
      return ready.evolve({ asked: rows.asked }).run(...rows.commands)
    },
    // A plugin's commands register once the page's `ui.contributions` answers, maybe after the person typed.
    CommandsChanged: $ => {
      const rows = rowReads($.model, $.props.context)
      return rows.commands.length === 0 ? $ : $.evolve({ asked: rows.asked }).run(...rows.commands)
    },
    RowsRead: ($, { name, answer }) => $.evolve({ queried: { ...$.model.queried, [name]: answer } }),
    // A failure while a form is open is that form's own: it stays beside the fields the person filled in.
    Failed: ($, { message }) =>
      $.model.form === null ? $.evolve({ error: message, loading: false }) : $.evolve({ loading: false, form: { ...$.model.form, error: message } }),
    ToolDrafted: ($, { path, text }) =>
      $.model.form === null ? $ : $.evolve({ form: { ...$.model.form, drafts: { ...$.model.form.drafts, [path.join('/')]: text }, error: '' } }),
    ToolSet: ($, { path, value }) => {
      const form = $.model.form
      const tool = form === null ? undefined : $.model.tools.find(each => each.operation === form.operation)
      const body = loadedPaletteTools()
      if (form === null || tool === undefined || body === undefined) return $
      const key = path.join('/')
      const drafts = Record.filter(form.drafts, (_, draft) => draft !== key && draft !== `${key}/$new`)
      const set = { ...form, value: body.setValue(tool, form.value, path, value), drafts, error: '' }
      // Raycast's dropdown argument: a pick on the field a step asks moves on by itself.
      const stepped = body.formOf(tool)
      const asked = stepped.stepped ? stepped.fields[form.step] : undefined
      const advance = asked !== undefined && asked.picker !== undefined && path.length === 1 && path[0] === asked.name && form.step < stepped.fields.length - 1
      return $.evolve({ form: advance ? { ...set, step: form.step + 1 } : set })
    },
    ToolUnset: ($, { path }) => {
      const form = $.model.form
      const body = loadedPaletteTools()
      if (form === null || body === undefined) return $
      const key = path.join('/')
      return $.evolve({
        form: {
          ...form,
          value: body.unsetValue(form.value, path),
          drafts: Record.filter(form.drafts, (_, draft) => draft !== key),
          error: '',
        },
      })
    },
    ToolConfirmed: $ => ($.model.form === null ? $ : $.evolve({ form: { ...$.model.form, confirmed: !$.model.form.confirmed, error: '' } })),
    ToolSubmitted: $ => {
      const form = $.model.form
      const tool = form === null ? undefined : $.model.tools.find(each => each.operation === form.operation)
      const body = loadedPaletteTools()
      if (form === null || tool === undefined || body === undefined || $.model.running) return $
      // VS Code's quick input: Enter on a step that is not the last checks that field and asks the next one.
      const shape = body.formOf(tool)
      const asked = shape.stepped && form.step < shape.fields.length - 1 ? shape.fields[form.step] : undefined
      if (asked !== undefined) {
        const error = body.fieldError(tool, form, asked.name)
        return $.evolve({ form: error === undefined ? { ...form, step: form.step + 1, error: '' } : { ...form, error } })
      }
      const built = body.inputOf(tool, form)
      if ('error' in built) return $.evolve({ form: { ...form, error: built.error } })
      // The previous refusal is about the values just changed: the run clears it before asking again.
      return $.evolve({ running: true, error: '', form: { ...form, error: '' } }).run(RunTool.make({ operation: tool.operation, input: built.input }))
    },
    ToolEscaped: $ => {
      const form = $.model.form
      if (form === null) return $
      // A form a row filled opened on its last step: Escape goes back to the row's actions, one level, as Raycast's does.
      if (form.step > 0 && !$.model.prefilled) return $.evolve({ form: { ...form, step: form.step - 1, error: '' } })
      return $.evolve({ form: null, prefilled: false, picks: {}, result: null, error: '' }).run(HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused()))
    },
    ToolBack: $ =>
      $.evolve({ form: null, prefilled: false, picks: {}, result: null, error: '' }).run(HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused())),
    // The form stays open with its result: the same action can run again with other values.
    ToolAnswered: ($, { result }) => $.evolve({ running: false, result }).run(HtmlCommand.focus(ToolRun, () => PaletteMessage.Focused())),
    ToolFailed: ($, { message }) =>
      ($.model.form === null ? $.evolve({ running: false, error: message }) : $.evolve({ running: false, form: { ...$.model.form, error: message } })).run(
        HtmlCommand.focus(ToolRun, () => PaletteMessage.Focused()),
      ),
    // A press on the button takes the caret from the field: it goes back where the keys work, never where it opens a keyboard.
    RowPinned: ($, { pin, pinned }) => {
      const event = PaletteEvents.RowPinned({ pin, pinned })
      return $.props.sheet || $.props.screen === true ? $.emit(event) : $.run(HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused())).emit(event)
    },
    ActionPinned: $ => {
      const { actionPin, before } = $.model
      if (actionPin === null) return $
      return $.evolve({
        scope: everything,
        pageTitle: '',
        rowActions: null,
        actionPin: null,
        object: $.props.object,
        before: null,
        query: before?.query ?? '',
        active: before?.active ?? '',
      })
        .run(
          ReadScopes.make({ query: before?.query.trim() ?? '', threadId: $.props.context.threadId }),
          HtmlCommand.focus(PaletteInput, () => PaletteMessage.Focused()),
        )
        .emit(PaletteEvents.RowPinned({ pin: actionPin.pin, pinned: !actionPin.pinned }))
    },
    Pinned: ($, { kind, pinned }) => $.emit(PaletteEvents.Pinned({ kind, pinned })),
    Focused: $ => $.evolve({ focused: true }),
  },
  subscriptions: () => [Subscription.make('commands', commandChanges), Subscription.make('held', rowHeld)],
  view: (h, model) => {
    const rows = paletteRows(model, h.props.context)
    const active = activeKey(model, rows)
    const move = (delta: number) => {
      const key = PaletteRows.nextKey(rows, active, delta)
      return key === '' ? undefined : PaletteMessage.Moved({ key })
    }
    // DSH's Ask DSH: the query becomes a new thread's first message, in its box for the person to send.
    const ask = PaletteMessage.Ran({ command: { id: 'page.thread.new', input: { draft: model.query.trim() } } })
    /** A row runs its command, or opens its nested page (Linear's `Change theme…`). */
    const chose = (row: BoundPaletteRow) => {
      if (row.fills !== undefined) return PaletteMessage.FieldFilled({ value: row.fills })
      if (row.key === PaletteRows.pinActionKey) return PaletteMessage.ActionPinned()
      return row.opens === undefined ? PaletteMessage.Ran({ command: row.command }) : PaletteMessage.PageOpened({ page: row.opens, title: row.label })
    }
    const ranOf = (key: string) => {
      const row = rows.find(candidate => candidate.key === key)
      return row === undefined ? undefined : chose(row)
    }
    const onObject = model.scope === objectPage
    const onRowActions = model.scope === rowActionsPage

    const apple = isApple()
    const screen = h.props.screen === true
    const typed = model.query.trim()

    /**
     * The label with the characters the query matched marked, as Linear's menu highlights them: a typed word that occurs
     * in the label marks that run ("palette" in "Plan the palette redesign"), never letters scattered around it; a word
     * with no contiguous run falls back to the fuzzy match.
     */
    const matched = (label: string) => {
      const hits = new Set<number>()
      if (typed === '') return hits
      const lower = label.toLowerCase()
      for (const word of typed
        .toLowerCase()
        .split(/[^a-z0-9]+/u)
        .filter(part => part !== '')) {
        const at = lower.indexOf(word)
        if (at !== -1) {
          for (let index = 0; index < word.length; index++) hits.add(at + index)
          continue
        }
        for (const index of fuzzyMatches(word, label)) hits.add(index)
      }
      return hits
    }
    const labelView = (label: string, labelClass: string = styles.label) => {
      const hits = matched(label)
      if (hits.size === 0) return h.span.class(labelClass).children(label)
      return h.span
        .class(labelClass)
        .children(...[...label].map((character, index) => (hits.has(index) ? h.mark.class(styles.match).children(character) : character)))
    }

    /** A scope row's state, as DSH's thread rows draw it: a ring while working, a dot while waiting, × failed, ✓ done. */
    const stateView = (state: string) => {
      const word = stateWords[state] ?? 'Working'
      const glyph = state === 'failed' ? '×' : state === 'done' ? '✓' : ''
      return h.span.class(styles.state).attr('data-state', state).attr('role', 'img').attr('aria-label', word).children(glyph)
    }

    /**
     * The page-wide key that runs the row's command, at the row's far end: two caps and a word for a sequence ("G then
     * N"), and the binding (`data-row-keys`) for a reader that wants the label alone.
     */
    const keysView = (shortcut: Shortcut | undefined) =>
      shortcut === undefined
        ? []
        : [
            h.span
              .class(styles.keys)
              .attr('data-row-keys', bindingOf(shortcut))
              .attr('aria-label', `Shortcut ${shortcut.keys.join(shortcut.sequence === true ? ' then ' : ' ')}`)
              .children(
                ...shortcut.keys.flatMap((key, index) => [
                  ...(index > 0 && shortcut.sequence === true ? [h.span.class(styles.keysThen).children('then')] : []),
                  h.kbd.class(styles.key).children(keyLabel(key, apple)),
                ]),
              ),
          ]

    // The noun at the row's right edge (council 2026-12-14): in the ordinary list it names what each row is; an explicitly
    // scoped list and a row's actions page already say it in the chip or the header, so they omit the column (decision:
    // omit). A phone sheet folds it into the muted line instead.
    const showKind = !h.props.sheet && model.scope === everything

    /** The muted line, split at its separators: the project truncates first, the age and the state word stay readable. */
    const metaView = (row: BoundPaletteRow, onActive: boolean, marksKind = false) => {
      // A row a plugin contributes without a line (`PaletteScope.capture`'s create row) reads as its noun, never as the
      // text "undefined" (and never throws the whole body away: a phone sheet drew nothing at all).
      const description = row.description ?? ''
      const line = description === '' ? (row.kind === '' ? '' : row.kind) : h.props.sheet && row.kind !== '' ? `${description} · ${row.kind}` : description
      const [head, ...tail] = line.split(' · ')
      // A kind-only line is the kind itself: `data-kind` marks it as the row's kind, as the desktop column does.
      const kindOnly = marksKind && description === '' && row.kind !== ''
      return h.span
        .class(classes(styles.descriptionRow, onActive && styles.mutedOnActive))
        .attr('data-kind', kindOnly ? row.kind : undefined)
        .children(h.span.class(styles.metaHead).children(head ?? ''), ...tail.map(part => h.span.class(styles.metaTail).children(` · ${part}`)))
    }

    const rowButton = (row: BoundPaletteRow) => {
      // A row that opens a nested page runs nothing itself, so it prints no key: the chevron says what it does.
      const shortcut =
        row.opens !== undefined || row.fallback === true
          ? undefined
          : row.keys === undefined || row.keys.length === 0
            ? shortcutFor(row.command.id)
            : { keys: row.keys, action: row.label, commands: [] }
      // An idle row carries no mark: an always-on hollow ring reported nothing and made every row look alike.
      const marked = row.state !== undefined && row.state !== '' && row.state !== 'idle' && row.state !== 'none'
      return h.button
        .attr('type', 'button')
        .class(classes(styles.row, !onObject && !onRowActions && styles.rowBesidePin))
        .attr('role', 'option')
        .attr('id', `palette-row-${row.key}`)
        .attr('data-value', row.key)
        .attr('data-lines', row.description === '' ? '1' : '2')
        .attr('data-active', row.key === active ? 'true' : 'false')
        .attr('data-danger', row.danger === true ? 'true' : undefined)
        .attr('aria-selected', row.key === active ? 'true' : 'false')
        .attr('aria-keyshortcuts', shortcut === undefined ? undefined : WebKeys.ariaKeys(bindingOf(shortcut), apple))
        .on('click', chose(row))
        .children(
          // The mark's column is on every row: a waiting thread must not shift its plate or its title (council round 2).
          h.span
            .class(styles.stateSlot)
            .attr('data-mark', marked ? 'on' : 'off')
            .children(marked ? stateView(row.state ?? '') : ''),
          h.span
            .class(classes(styles.plate, plateClass(row.tone), row.danger === true && styles.dangerPlate, row.bareIcon === true && styles.plateBare))
            .attr('data-tone', row.tone === '' ? 'neutral' : row.tone)
            .attr('aria-hidden', 'true')
            .children(h.span.class(classes(styles.plateGlyph, iconMasks[glyphNameOf(row.icon)])).attr('data-icon', glyphNameOf(row.icon))),
          h.span.class(styles.lines).children(
            row.danger === true ? h.span.class(classes(styles.label, styles.dangerLabel)).children(row.label) : labelView(row.label),
            // A phone's rows carry their kind only when it says something the glyph does not (Thread, Backlog): a
            // command's own "Command" line under its generic plate was noise at 40 px (council r3).
            ...(row.description === '' && (row.kind === '' || !h.props.sheet || row.kind === 'Command') ? [] : [metaView(row, row.key === active)]),
          ),
          ...(row.fills === undefined ? keysView(shortcut) : [h.kbd.class(styles.key).children(row.fills)]),
          ...(row.hint === undefined ? [] : [h.span.class(styles.rowHint).children(row.hint)]),
          ...(showKind && row.kind !== ''
            ? [
                h.span
                  .class(classes(styles.kind, row.key === active && styles.mutedOnActive))
                  .attr('data-kind', row.kind)
                  .children(row.kind),
              ]
            : []),
          h.span
            .class(styles.chevronSlot)
            .attr('data-chevron', row.opens === undefined ? 'none' : 'page')
            .attr('aria-hidden', 'true')
            .children(row.opens === undefined ? '' : '›'),
        )
    }

    /** The panel kind a view's row opens (`page.panel.open`), and whether the rail pins it. */
    const viewRowOf = (row: BoundPaletteRow): { readonly kind: string; readonly pinned: boolean } | undefined => {
      if (row.action._tag !== 'Page' || row.action.name !== 'panel.open') return undefined
      const input = row.action.input
      if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
      // SAFETY: a `panel.open` row's input is a JSON object whose `kind` is the panel kind string.
      const kind = (input as { readonly kind?: unknown }).kind
      if (typeof kind !== 'string' || kind === '') return undefined
      return { kind, pinned: (h.props.pinnedKinds ?? []).includes(kind) }
    }

    /** A row's Pin or Unpin. On the Search screen a view joins the tiles' own Pinned group, the rail's; everything else the rows. */
    const pinToggleOf = (row: BoundPaletteRow) => {
      const own = pinOf(row, h.props.context.searchPins)
      if (own === undefined) return undefined
      const viewed = screen && !own.pinned ? viewRowOf(row) : undefined
      if (viewed !== undefined) return { pinned: viewed.pinned, press: PaletteMessage.Pinned({ kind: viewed.kind, pinned: !viewed.pinned }) }
      return { pinned: own.pinned, press: PaletteMessage.RowPinned({ pin: own.pin, pinned: !own.pinned }) }
    }

    const rowView = (row: BoundPaletteRow) => {
      const toggle = pinToggleOf(row)
      if (toggle === undefined) return rowButton(row).key(row.key)
      const words = toggle.pinned ? 'Unpin' : 'Pin to the top'
      return h.div
        .key(row.key)
        .class(styles.pinRow)
        .attr('role', 'presentation')
        .attr('data-pin-row', row.key === active ? 'active' : '')
        .children(
          rowButton(row),
          h.button
            .attr('type', 'button')
            .class(styles.pin)
            .attr('data-palette-pin', row.key)
            // Not a stop of its own: the keys reach it on the row's actions page (⌘K).
            .attr('tabindex', '-1')
            .attr('aria-label', `${words}: ${row.label}`)
            .attr('aria-pressed', toggle.pinned ? 'true' : 'false')
            .attr('data-tip', words)
            .on('click', toggle.press)
            .children(h.span.class(classes(styles.plateGlyph, iconMasks.pin)).attr('aria-hidden', 'true')),
        )
    }

    /** The first result of typed text in the Search screen: a large card with its own actions under it. */
    const cardView = (row: BoundPaletteRow) => {
      const viewed = viewRowOf(row)
      const toggle = pinToggleOf(row)
      const marked = row.state !== undefined && row.state !== '' && row.state !== 'idle' && row.state !== 'none'
      const icon = glyphNameOf(row.icon)
      const opensSomething = row.opens !== undefined || viewed !== undefined
      const primaryLabel = opensSomething ? 'Open' : row.kind === 'Command' || row.kind === 'Operation' ? 'Run' : 'Open'
      return h.div
        .key(row.key)
        .class(styles.card)
        .attr('data-palette-card', row.key)
        .attr('data-active', row.key === active ? 'true' : 'false')
        .children(
          h.button
            .attr('type', 'button')
            .attr('role', 'option')
            .attr('id', `palette-row-${row.key}`)
            .attr('data-value', row.key)
            .attr('aria-selected', row.key === active ? 'true' : 'false')
            .class(styles.cardMain)
            .on('click', chose(row))
            .children(
              h.span
                .class(styles.stateSlot)
                .attr('data-mark', marked ? 'on' : 'off')
                .children(marked ? stateView(row.state ?? '') : ''),
              h.span
                .class(classes(styles.plate, plateClass(row.tone), row.danger === true && styles.dangerPlate))
                .attr('data-tone', row.tone === '' ? 'neutral' : row.tone)
                .attr('aria-hidden', 'true')
                .children(h.span.class(classes(styles.plateGlyph, iconMasks[icon])).attr('data-icon', icon)),
              h.span
                .class(styles.cardLines)
                .children(
                  row.danger === true
                    ? h.span.class(classes(styles.cardLabel, styles.dangerLabel)).children(row.label)
                    : labelView(row.label, styles.cardLabel),
                  ...(row.description === '' && row.kind === '' ? [] : [metaView(row, row.key === active, true)]),
                ),
            ),
          h.div
            .class(styles.cardActions)
            .attr('role', 'group')
            .attr('aria-label', row.label)
            .children(
              h.button
                .attr('type', 'button')
                .attr('id', 'palette-card-primary')
                .attr('data-palette-card-action', primaryLabel)
                .class(row.danger === true ? styles.cardPrimaryDanger : styles.cardPrimary)
                .on('click', chose(row))
                .children(primaryLabel),
              ...(toggle === undefined
                ? []
                : [
                    h.button
                      .attr('type', 'button')
                      .attr('id', 'palette-card-pin')
                      .class(styles.cardAction)
                      .on('click', toggle.press)
                      .children(toggle.pinned ? 'Unpin' : 'Pin to the top'),
                  ]),
            ),
        )
    }

    /**
     * At rest the list holds the pinned rows, then Recent (the scopes' rows) and Commands (every verb); a typed query is one flat
     * ranked list with no headings at all (council 2026-12-14), except the no-match block, which keeps its one heading so
     * the rows read as what the query could be used with. A scoped list or a page names itself in the chip.
     */
    const fallbackShown = rows.some(row => row.fallback === true)
    /** The Search screen's rows grow up from the field, best first; a page with a header of its own reads downward. */
    const upward = screen && model.form === null && model.pageTitle === '' && model.captured === null && !onObject && !onRowActions
    const firstResultKey = upward && typed !== '' && !fallbackShown ? rows[0]?.key : undefined
    const headings = model.form === null && model.scope === everything && (typed === '' || fallbackShown)
    const headingOf = (row: BoundPaletteRow) => (row.fallback === true || row.group === 'Pinned' || row.group === 'Recent' ? row.group : 'Commands')
    const sections = rows.reduce<Array<{ readonly heading: string; readonly rows: Array<BoundPaletteRow> }>>((found, row) => {
      const heading = headings ? headingOf(row) : ''
      const last = found.at(-1)
      if (last !== undefined && last.heading === heading) last.rows.push(row)
      else found.push({ heading, rows: [row] })
      return found
    }, [])

    // A refused read never answers (`kernel-client.ts` holds it): the list stands on the page's own commands.
    const settled = model.answered || h.props.needsReload
    const loading = model.loading && !h.props.needsReload
    const scopes = model.scoped.scopes
    const chosenScope = scopes.find(scope => scope.id === model.scope)
    /** The quick add of a scope's `capture` this body shows, while `scope` is its page (`capture:<scope id>`). */
    const captureScope = scopes.find(scope => scope.capture !== undefined && capturePage(scope.id) === model.scope)
    const capture = captureScope?.capture
    const emptyText = () => {
      if (loading) return 'Searching…'
      // The quick add says what to type in its placeholder: an empty line under it would say it twice.
      if (capture !== undefined) return ''
      if (chosenScope !== undefined && typed === '') return `Type to search ${chosenScope.title.toLowerCase()}.`
      return chosenScope === undefined ? 'No commands or threads match.' : `No ${chosenScope.title.toLowerCase()} match.`
    }

    /** The first open, before any read: bars in the rows' shape, and no key can select one (council 2026-12-14). */
    const skeletons = () =>
      h.div
        .attr('id', 'palette-skeletons')
        .class(styles.skeleton)
        .attr('aria-hidden', 'true')
        .children(
          ...Array.from({ length: 5 }, (_, index) =>
            h.div.key(`skeleton:${index}`).class(styles.skeletonRow).children(h.span.class(styles.skeletonPlate), h.span.class(styles.skeletonLine)),
          ),
        )

    /**
     * A read that failed: one row naming every scope that could not be answered, with the one Retry the arrow keys reach
     * (council r3: a per-scope list of failures was three rows of the same sentence above the same retry).
     */
    const failuresView = () =>
      h.div
        .attr('id', 'palette-failures')
        .class(styles.failures)
        .children(
          h.p
            .class(styles.failure)
            .attr(
              'data-tip',
              Object.entries(model.scoped.failures ?? {})
                .map(([title, message]) => `${title}: ${message}`)
                .join(' · '),
            )
            .children(
              h.span.class(classes(styles.failureGlyph, iconMasks.alert)).attr('aria-hidden', 'true'),
              h.span.children(`Could not read ${Object.keys(model.scoped.failures ?? {}).join(', ') || 'the palette'}`),
              h.button
                .attr('type', 'button')
                .attr('id', 'palette-retry')
                .class(styles.failureRetry)
                // Reachable from the keys: the palette's own rows are the list, this button the way out of a dead read.
                .attr('tabindex', '0')
                .on('click', PaletteMessage.Retried())
                .children('Retry'),
            ),
        )

    const drawRow = (row: BoundPaletteRow) => (row.key === firstResultKey ? cardView(row) : rowView(row))

    const listView = () =>
      h.div
        .attr('id', 'palette-list')
        .class(screen ? styles.screenList : styles.list)
        .attr('data-palette-list', screen ? undefined : '')
        .attr('role', 'listbox')
        .attr('data-upward', upward ? '' : undefined)
        .attr('aria-label', chosenScope?.title ?? 'Commands')
        .children(
          // The first frame, before this open's scopes read answered: bars in the rows' shape, never a resting list that
          // is missing its Recent section (council r4), and no key can select one.
          ...(!settled && model.form === null ? [skeletons()] : []),
          ...(settled || model.form !== null
            ? sections.flatMap(section => [
                ...(section.heading === ''
                  ? []
                  : [
                      h.p
                        .class(styles.sectionHeading)
                        .attr('data-palette-section', '')
                        .attr('id', section.rows[0]?.fallback === true ? 'palette-section-fallback' : `palette-section-${section.heading.toLowerCase()}`)
                        .children(section.heading),
                    ]),
                // The hairline before the verb that cannot be undone, on a row's actions page (council 2026-12-14).
                h.div
                  .class(overlayStyles.group)
                  .children(
                    ...section.rows.flatMap(row =>
                      row.divided === true
                        ? [h.div.key(`divider:${row.key}`).attr('data-divider', 'true').class(styles.divider), drawRow(row)]
                        : [drawRow(row)],
                    ),
                  ),
              ])
            : []),
          ...(settled && !loading && rows.length === 0 && model.form === null
            ? [h.p.attr('id', 'palette-empty').class(overlayStyles.empty).children(emptyText())]
            : []),
        )

    const needsReloadLine = () =>
      h.p.attr('id', 'palette-needs-reload').attr('role', 'status').class(styles.failure).children('Some commands need the new version. Reload to update.')

    /** What the scopes on show did not search, once each: a short query's rows are never read as all there is. */
    const notSearched = () => {
      if (onObject || model.form !== null || model.scopedQuery !== typed) return []
      const said = Object.entries(model.scoped.notSearched ?? {}).flatMap(([scope, parts]) =>
        model.scope === everything || model.scope === scope ? parts : [],
      )
      return said.length === 0
        ? []
        : [
            h.p
              .attr('id', 'palette-not-searched')
              .class(styles.failure)
              .children(`Not searched: ${[...new Set(said)].join(', ')}`),
          ]
    }

    /** The one scope control (council 2026-12-14): the list in force, and a menu of every scope with its own prefix. */
    const chipTitleOf = () => {
      if (chosenScope !== undefined) return chosenScope.title
      if (model.scope === commandsOnly) return 'Commands'
      if (model.scope.startsWith('capture:')) return capture?.title ?? model.pageTitle
      if (model.scope.startsWith('page:')) return model.pageTitle
      return 'Everything'
    }
    const chipTitle = chipTitleOf()
    /** What the field asks for: a page of one row's actions, a capture's title, a scope's own words, or the whole palette. */
    const placeholderOf = () => {
      if (onObject || onRowActions) return 'Search actions…'
      if (capture !== undefined) return capture.hint
      if (chosenScope !== undefined) return `Search ${chosenScope.title.toLowerCase()}…`
      if (h.props.screen === true) return 'Search everything'
      return h.props.sheet ? 'Search…' : 'Search threads, messages and commands…'
    }
    const chipView = () =>
      h.button
        .attr('type', 'button')
        .attr('id', 'palette-scope')
        .attr('aria-haspopup', 'listbox')
        .attr('aria-expanded', model.menu ? 'true' : 'false')
        .attr('aria-controls', 'palette-scope-menu')
        .class(styles.chip)
        .on('click', PaletteMessage.MenuToggled())
        .children(chipTitle, h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'))

    /** The Search screen's scopes as one row of plain toggle buttons between the results and the field. */
    const scopeChipsView = () =>
      h.div
        .class(searchChips.row)
        .attr('role', 'group')
        .attr('aria-label', 'Scopes')
        .children(
          ...[
            { id: everything, label: 'Everything' },
            ...scopes.map(scope => ({ id: scope.id, label: scope.title })),
            { id: commandsOnly, label: 'Commands' },
          ].map(option =>
            h.button
              .key(option.id === '' ? 'everything' : option.id)
              .attr('type', 'button')
              .attr('aria-pressed', model.scope === option.id ? 'true' : 'false')
              .attr('data-palette-scope-chip', option.id)
              .class(searchChips.chip)
              .on('click', PaletteMessage.ScopeChosen({ scope: option.id }))
              .children(option.label),
          ),
        )

    const menuRow = (id: string, title: string, prefix: string | undefined, icon: string) =>
      h.button
        .key(`scope:${id}`)
        .attr('type', 'button')
        .attr('role', 'option')
        .attr('aria-selected', model.scope === id ? 'true' : 'false')
        .attr('data-value', `scope-choice:${id}`)
        .attr('data-active', model.scope === id ? 'true' : 'false')
        .class(styles.menuRow)
        .on('click', PaletteMessage.ScopeChosen({ scope: id }))
        .children(
          h.span
            .class(styles.menuPlate)
            .attr('aria-hidden', 'true')
            .children(h.span.class(icon !== '' && isMask(icon) ? iconMasks[icon] : iconMasks.command)),
          h.span.class(styles.menuLabel).children(title),
          ...(prefix === undefined ? [] : [h.kbd.class(styles.key).children(prefix)]),
        )

    /** The actions page's header: Back, the row's plate, its label and its kind (council 2026-12-14). */
    const objectHeader = () => {
      const object = model.object
      const kind = kindOf(object)
      if (object === null || kind === undefined) return []
      const icon = kind.icon !== undefined && isMask(kind.icon) ? iconMasks[kind.icon] : iconMasks.command
      return [
        h.div
          .attr('id', 'palette-object')
          .class(styles.objectHead)
          .children(
            h.button
              .attr('type', 'button')
              .attr('id', 'palette-back')
              .class(styles.back)
              .attr('aria-label', 'Back to the list')
              .on('click', PaletteMessage.ObjectBack())
              .children('‹'),
            h.span
              .class(classes(styles.plate, styles.headPlate, plateClass(kind.tone ?? '')))
              .attr('data-tone', kind.tone ?? 'neutral')
              .attr('aria-hidden', 'true')
              .children(h.span.class(classes(styles.plateGlyph, icon))),
            h.span
              .class(styles.lines)
              .children(
                h.span.class(styles.label).children(object.label === '' ? object.id : object.label),
                h.span.class(styles.objectMeta).children(kind.title),
              ),
          ),
      ]
    }

    const menuView = () =>
      h.div
        .attr('id', 'palette-scope-menu')
        .attr('role', 'listbox')
        .attr('aria-label', 'Scopes')
        .class(styles.menu)
        .children(
          menuRow(everything, 'Everything', undefined, 'command'),
          ...scopes.map(scope => menuRow(scope.id, scope.title, scope.prefix === undefined ? undefined : `${scope.prefix}:`, scope.icon ?? 'command')),
          menuRow(commandsOnly, 'Commands', commandsOnly, 'terminal'),
        )

    /** Alt+↓ / Alt+↑ walks the scopes without opening the menu, so the chip is reachable from the keys alone. */
    const scopeCycle = (delta: number) => {
      const offerings = [everything, ...scopes.map(scope => scope.id), commandsOnly]
      const at = offerings.indexOf(model.scope)
      const index = at === -1 ? (delta > 0 ? 0 : offerings.length - 1) : (at + delta + offerings.length) % offerings.length
      return PaletteMessage.ScopeChosen({ scope: offerings[index] ?? everything })
    }

    /** The open command row's actions page header: Back, the row's plate and its name, as the object page draws its own. */
    const rowActionsHeader = () => {
      const row = model.rowActions
      if (row === null) return []
      const icon = row.icon !== '' && isMask(row.icon) ? iconMasks[row.icon] : iconMasks.command
      return [
        h.div
          .attr('id', 'palette-row-actions-head')
          .class(styles.objectHead)
          .children(
            h.button
              .attr('type', 'button')
              .attr('id', 'palette-back')
              .class(styles.back)
              .attr('aria-label', 'Back to the list')
              .on('click', PaletteMessage.RowActionsBack())
              .children('‹'),
            h.span
              .class(classes(styles.plate, styles.headPlate))
              .attr('data-tone', 'neutral')
              .attr('aria-hidden', 'true')
              .children(h.span.class(classes(styles.plateGlyph, icon))),
            h.span.class(styles.lines).children(h.span.class(styles.label).children(row.title), h.span.class(styles.objectMeta).children('Actions')),
          ),
      ]
    }

    /** The first row's actions the footer can open: an object's curated page or a command row's own actions. */
    const actionRow = rows.find(candidate => candidate.key === active)
    const actionMessage = openedBy(actionRow, h.props.context.searchPins)
    const hasActions = actionMessage !== undefined
    // Nothing to run (a read still in flight, an empty scope) means no key does anything: the bar names only the ways out
    // (council r4), never a disabled Actions a finger cannot press.
    const selectable = settled && rows.length > 0

    /** The keys this list answers, as Raycast's action bar names them (council 2026-12-14). */
    const footerView = () =>
      h.div
        .attr('id', 'palette-footer')
        .class(styles.footer)
        .attr('aria-hidden', h.props.sheet ? undefined : 'true')
        .children(
          ...(h.props.sheet
            ? [
                h.button.attr('type', 'button').attr('id', 'palette-cancel').class(styles.action).on('click', PaletteMessage.Closed()).children('Cancel'),
                h.span.class(styles.footerGap),
                ...(selectable && actionMessage !== undefined
                  ? [h.button.attr('type', 'button').attr('id', 'palette-actions').class(styles.action).on('click', actionMessage).children('Actions')]
                  : []),
                // The sheet's own Escape: one level back to the list, as the header's chevron is. A row's actions take
                // it too, since a command's page and a thread's page are the same page with different words.
                ...(onObject || onRowActions
                  ? [
                      h.button
                        .attr('type', 'button')
                        .attr('id', 'palette-sheet-back')
                        .class(styles.action)
                        .on('click', onObject ? PaletteMessage.ObjectBack() : PaletteMessage.RowActionsBack())
                        .children('Back'),
                    ]
                  : []),
              ]
            : [
                ...(selectable
                  ? [
                      h.span
                        .class(styles.hint)
                        // Enter runs an action on a page of actions, whether the page holds a thread's or a command's.
                        .children(h.kbd.class(styles.key).children('Enter'), onObject || onRowActions ? 'Run' : capture === undefined ? 'Open' : 'Add'),
                    ]
                  : []),
                h.span.class(styles.footerGap),
                // Nothing on a page of actions opens a page of actions: its own key would do nothing there.
                ...(!selectable || onObject || onRowActions || !hasActions
                  ? []
                  : [
                      h.span
                        .class(styles.hint)
                        .children(h.span.children('Actions'), h.kbd.class(styles.key).children(keyLabel('Mod', apple)), h.kbd.class(styles.key).children('K')),
                    ]),
                h.span.class(styles.hint).children(h.kbd.class(styles.key).children('Esc'), onObject || onRowActions ? 'Back' : 'Close'),
              ]),
        )

    type FormFields = ReturnType<NonNullable<ReturnType<typeof loadedPaletteTools>>['formOf']>['fields']
    /** One field the Settings way (`setting-controls.ts`): its control from its schema's shape, or a picker of its list's rows. */
    const controlOf = (form: ToolForm, field: FormFields[number]) => {
      const path = [field.name]
      const picks = model.picks[field.name]
      if (field.picker !== undefined && picks !== undefined && picks.length > 0) {
        const value = form.value[field.name]
        const chosen = typeof value === 'string' ? value : ''
        return SelectField(h, {
          key: fieldId(path),
          props: {
            id: fieldId(path),
            label: field.label,
            value: chosen,
            placeholder: field.placeholder === '' ? ToolCatalog.pickPrompt(field.label) : field.placeholder,
            wide: true,
            options: [...(field.required ? [] : [{ value: '', label: field.placeholder === '' ? 'None' : field.placeholder }]), ...picks],
          },
          onEmit: { Changed: ({ value: next }) => (next === '' ? PaletteMessage.ToolUnset({ path }) : PaletteMessage.ToolSet({ path, value: next })) },
        })
      }
      return shapeControl({
        h,
        shape: field.shape,
        root: form.value,
        path,
        key: `tool-${field.name}`,
        label: field.label,
        invalid: false,
        optional: !field.required,
        idOf: fieldId,
        draftOf: at => form.drafts[at.join('/')],
        placeholderOf: at => (at.length === 1 && at[0] === field.name ? field.placeholder : undefined),
        events: {
          edited: (at, text) => PaletteMessage.ToolDrafted({ path: at, text }),
          committed: (at, text) => PaletteMessage.ToolDrafted({ path: at, text }),
          set: (at, value) => PaletteMessage.ToolSet({ path: at, value }),
          unset: at => PaletteMessage.ToolUnset({ path: at }),
        },
      })
    }

    const resultView = (result: ToolResult) =>
      h.div
        .attr('id', 'tool-result')
        .attr('role', 'status')
        .children(
          ...(result.columns.length === 0
            ? []
            : [
                h.table
                  .class(styles.table)
                  .children(
                    h.thead.children(h.tr.children(...result.columns.map(column => h.th.children(column)))),
                    h.tbody.children(...result.rows.map(row => h.tr.children(...row.map(cell => h.td.children(cell))))),
                  ),
              ]),
          ...(result.lines.length === 0
            ? []
            : [
                h.pre
                  .class(styles.output)
                  .children(...result.lines.map(line => (line.status ? h.span.class(styles.status) : h.span).children(`${line.text}\n`))),
              ]),
        )

    /** What an operation does, in its first sentence: the rest is for the agents that read the whole of it. */
    const summaryOf = (tool: PaletteTool) => tool.description.split(/(?<=\.)\s+|\bRuns only when\b/iu)[0]?.trim() ?? ''

    /**
     * Raycast's argument form and VS Code's quick input: three fields or fewer are asked one at a time (Enter moves on,
     * Escape comes back), more are one form the Settings way; Enter runs, the answer shows under it, a refusal with its
     * hint next to the field that caused it.
     */
    const formView = (form: ToolForm, tool: PaletteTool) => {
      const body = loadedPaletteTools()
      const shape = body === undefined ? { fields: [], stepped: false } : body.formOf(tool)
      const step = Math.min(form.step, Math.max(shape.fields.length - 1, 0))
      const asked = shape.stepped ? shape.fields.slice(step, step + 1) : shape.fields
      const last = !shape.stepped || step >= shape.fields.length - 1
      const fieldView = (field: FormFields[number]) =>
        h.div
          .key(`field-${field.name}`)
          .class(styles.field)
          .attr('data-tool-field', field.name)
          .children(
            h.label
              .class(styles.fieldLabel)
              .attr('for', fieldId([field.name]))
              .attr('data-tip', field.name)
              .children(field.label),
            ...(field.description === '' ? [] : [h.p.class(styles.fieldDescription).children(...descriptionNodes(h, field.description))]),
            controlOf(form, field),
          )
      const summary = summaryOf(tool)
      return h.form
        .attr('id', 'tool-form')
        .class(styles.form)
        .attr('data-operation', tool.operation)
        .attr('novalidate', '')
        .on('submit', PaletteMessage.ToolSubmitted())
        .on('keydown', ({ key }) => (key === 'Escape' ? PaletteMessage.ToolEscaped() : undefined), { preventDefault: true })
        .children(
          h.div.class(styles.formHead).children(
            h.p.class(styles.title).attr('data-tip', tool.operation).children(ToolCatalog.title(tool)),
            ...(shape.stepped && shape.fields.length > 1
              ? [
                  h.span
                    .attr('id', 'tool-step')
                    .class(styles.step)
                    .children(`${step + 1}/${shape.fields.length}`),
                ]
              : []),
          ),
          ...(summary === '' || summary === tool.operation ? [] : [h.p.class(styles.formDescription).children(...descriptionNodes(h, summary))]),
          // Each step mounts its own fields, so the focus lands in the field the step asks.
          h.div
            .key(`step-${shape.stepped ? step : 'all'}`)
            .class(styles.fields)
            .onMount((model.prefilled ? FocusRun({}) : FocusFirstField({})).pipe(Mount.map(() => Component.noop)))
            .children(...asked.map(fieldView)),
          ...(last && body !== undefined && body.isDestructive(tool)
            ? [
                h.label
                  .class(styles.confirm)
                  .children(
                    h.input.attr('type', 'checkbox').attr('id', 'tool-confirm').checked(form.confirmed).on('click', PaletteMessage.ToolConfirmed()),
                    h.span.children('Confirm'),
                  ),
              ]
            : []),
          ...(form.error === '' ? [] : [h.p.class(inlineError).attr('role', 'alert').children(form.error)]),
          // Raycast's action bar: what Escape and Enter do, as buttons a pointer or a finger can press too.
          h.div.class(styles.actions).children(
            h.button
              .attr('id', 'tool-back')
              .class(styles.action)
              .attr('type', 'button')
              .on('click', step > 0 && shape.stepped && !model.prefilled ? PaletteMessage.ToolEscaped() : PaletteMessage.ToolBack())
              .children(h.kbd.class(classes(styles.key, styles.hideOnPhone)).children('Esc'), 'Back'),
            h.button
              .ref(ToolRun)
              .attr('id', 'tool-run')
              .class(classes(styles.action, styles.primaryAction))
              .attr('type', 'submit')
              .disabled(model.running)
              .children(model.running ? 'Running…' : last ? 'Run' : 'Next', h.kbd.class(classes(styles.key, styles.hideOnPhone)).children('↵')),
          ),
          ...(model.result === null || model.result.operation !== tool.operation ? [] : [resultView(model.result)]),
        )
    }

    const chosen = model.form === null ? undefined : model.tools.find(tool => tool.operation === model.form?.operation)
    const tilesShown =
      screen &&
      model.query.trim() === '' &&
      model.form === null &&
      model.scope === everything &&
      model.pageTitle === '' &&
      model.rowActions === null &&
      !onObject &&
      model.captured === null

    const searchInput = () =>
      h.input
        .ref(PaletteInput)
        .attr('id', 'palette-input')
        .class(screen ? styles.screenInput : styles.input)
        .attr('type', 'text')
        .attr(
          'aria-label',
          capture === undefined
            ? chosenScope === undefined
              ? screen
                ? 'Search'
                : 'Search commands and threads'
              : `Search ${chosenScope.title.toLowerCase()}`
            : capture.title,
        )
        .attr('role', 'combobox')
        .attr('aria-expanded', 'true')
        .attr('aria-controls', 'palette-list')
        .attr('aria-activedescendant', active === '' ? '' : `palette-row-${active}`)
        .attr('placeholder', placeholderOf())
        .value(model.query)
        .on('focus', () => PaletteMessage.InputFocused({ focused: true }))
        .on('blur', () => PaletteMessage.InputFocused({ focused: false }))
        .on('input', ({ value }) => PaletteMessage.Typed({ value }))
        .on(
          'keydown',
          ({ key, meta, ctrl, alt }) => {
            if (key === 'ArrowDown') return alt ? scopeCycle(1) : move(upward ? -1 : 1)
            if (key === 'ArrowUp') return alt ? scopeCycle(-1) : move(upward ? 1 : -1)
            // ⌘K (and Mod+.) opens the highlighted row's own actions page.
            if ((key === 'k' || key === '.') && (meta || ctrl)) {
              return actionMessage
            }
            // A row's own secondary key runs from anywhere in the list (Raycast's ⌘↵): Mod+Enter is the row that
            // declares it, never the highlight.
            if (key === 'Enter' && (meta || ctrl)) {
              const declared = rows.find(candidate => candidate.keys?.[0] === 'Mod')
              return declared === undefined ? undefined : chose(declared)
            }
            if (key === 'Enter') return ranOf(active)
            // The chip's menu closes first; then a row's actions go back to their list; then the palette closes.
            if (key === 'Escape') {
              // A tile's own sheet (the Search screen's tiles) answers Escape first.
              if (h.props.tileSheetOpen === true) return undefined
              if (model.menu) return PaletteMessage.MenuToggled()
              return onObject ? PaletteMessage.ObjectBack() : onRowActions ? PaletteMessage.RowActionsBack() : PaletteMessage.Closed()
            }
            // An empty field leaves Tab to the page: the focus moves on, to Ask the agent first.
            if (key === 'Tab' && typed !== '') return ask
            // Backspace in an empty field leaves the tab for Everything, as Raycast and Linear leave a nested page.
            if (key === 'Backspace' && model.query === '' && model.scope !== everything) return PaletteMessage.ScopeChosen({ scope: everything })
            return undefined
          },
          { preventDefault: true },
        )

    const escapeKey = ({ key }: { readonly key: string }) => {
      if (key !== 'Escape' || model.form !== null) return undefined
      // A tile's own sheet answers Escape before the palette or the Search screen.
      if (h.props.tileSheetOpen === true) return undefined
      // The chip's menu is one level: Escape closes it before the palette; the actions page one below that.
      if (model.menu) return PaletteMessage.MenuToggled()
      return onObject ? PaletteMessage.ObjectBack() : onRowActions ? PaletteMessage.RowActionsBack() : PaletteMessage.Closed()
    }

    /** The Search screen's typed row over the results: ask the agent about the query, through the palette's own ask message. */
    const askRowView = () =>
      h.button
        .attr('type', 'button')
        .attr('id', 'palette-ask-row')
        .class(styles.askRow)
        .on('click', ask)
        .children(
          h.span.class(styles.askPlate).attr('aria-hidden', 'true').children(h.span.class(iconMasks.bot)),
          h.span.class(styles.lines).children(h.span.class(styles.label).children(`Ask the agent about “${typed}”`)),
        )

    /** The pinned rows lead the resting Search screen too, whose tiles take the list's place. */
    const pinnedAboveTiles = () => {
      const pinned = rows.filter(row => row.group === 'Pinned')
      if (pinned.length === 0) return []
      return [
        h.div
          .key('pinned')
          .attr('id', 'palette-pinned')
          .class(styles.screenPins)
          .attr('role', 'listbox')
          .attr('aria-label', 'Pinned')
          // No heading: the tiles' own Pinned group follows, and each row shows its pin.
          .attr('data-quiet', model.focused === true ? undefined : 'true')
          .children(h.div.class(overlayStyles.group).children(...pinned.map(rowView))),
      ]
    }

    const askRow = upward && typed !== '' && !fallbackShown && settled && rows.length > 0 ? [askRowView()] : []

    const resultsContent = [
      ...(loading && !screen ? [h.div.attr('id', 'palette-loading').class(styles.loadingStrip)] : []),
      ...(Object.keys(model.scoped.failures ?? {}).length === 0 ? [] : [failuresView()]),
      ...(model.form !== null && chosen !== undefined
        ? [formView(model.form, chosen)]
        : [
            ...(model.menu ? [menuView()] : []),
            ...(onObject ? objectHeader() : []),
            ...(onRowActions ? rowActionsHeader() : []),
            ...(h.props.needsReload && !onObject && !onRowActions ? [needsReloadLine()] : []),
            ...(upward ? [...notSearched(), ...askRow, listView()] : [listView(), ...notSearched()]),
          ]),
      model.error === ''
        ? h.p.attr('id', 'palette-error').children('')
        : h.p.attr('id', 'palette-error').class(inlineError).attr('role', 'alert').children(model.error),
    ]

    if (screen) {
      const mainChildren = tilesShown
        ? [
            ...(h.props.needsReload ? [needsReloadLine()] : []),
            h.div
              .class(styles.tilesHost)
              .attr('data-palette-tiles', '')
              .children(...pinnedAboveTiles(), h.slots.tiles ?? null),
          ]
        : [...resultsContent, ...(loading ? [h.div.attr('id', 'palette-loading').class(styles.screenLoadingStrip)] : []), scopeChipsView()]
      const fieldClose = model.query !== '' || model.focused === true
      return h.div
        .attr('id', 'palette-body')
        .class(classes(styles.body, styles.screenBody))
        .attr('data-palette-screen', '')
        .on('keydown', escapeKey, { preventDefault: true })
        .children(
          h.div.class(classes(styles.screenMain, !tilesShown && styles.screenResults)).children(...mainChildren),
          h.div.class(styles.screenFieldWrap).children(
            h.div.class(styles.screenField).children(
              h.span.class(iconMasks.search).attr('aria-hidden', 'true'),
              searchInput(),
              fieldClose &&
                h.button
                  .attr('type', 'button')
                  .attr('id', 'search-screen-close')
                  .attr('aria-label', model.query !== '' ? 'Clear' : 'Close')
                  .class(styles.screenClose)
                  .on('click', model.query !== '' ? PaletteMessage.Cleared() : PaletteMessage.Closed())
                  .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
            ),
          ),
        )
    }

    return (
      h.div
        .attr('id', 'palette-body')
        .class(styles.body)
        // Escape anywhere but a form (which steps back itself): a row's actions go back to Everything, Everything closes.
        .on('keydown', escapeKey, { preventDefault: true })
        .children(
          h.div.class(styles.searchRow).children(
            h.span.class(iconMasks.search).attr('aria-hidden', 'true'),
            searchInput(),
            ...(h.props.sheet
              ? []
              : [
                  h.button
                    .attr('type', 'button')
                    .attr('id', 'palette-ask')
                    .class(styles.ask)
                    .on('click', ask)
                    .children(h.span.children('Ask the agent'), h.kbd.class(classes(styles.key, styles.hideOnPhone)).children('Tab')),
                ]),
            ...(onObject ? [] : [chipView()]),
          ),
          ...(loading ? [h.div.attr('id', 'palette-loading').class(styles.loadingStrip)] : []),
          ...(Object.keys(model.scoped.failures ?? {}).length === 0 ? [] : [failuresView()]),
          ...(model.form !== null && chosen !== undefined
            ? [formView(model.form, chosen)]
            : [
                ...(model.menu ? [menuView()] : []),
                ...(onObject ? objectHeader() : []),
                ...(onRowActions ? rowActionsHeader() : []),
                ...(h.props.needsReload && !onObject && !onRowActions ? [needsReloadLine()] : []),
                listView(),
                ...notSearched(),
              ]),
          model.error === ''
            ? h.p.attr('id', 'palette-error').children('')
            : h.p.attr('id', 'palette-error').class(inlineError).attr('role', 'alert').children(model.error),
          // A form names its own keys in its action bar.
          ...(model.form !== null && chosen !== undefined ? [] : [footerView()]),
        )
    )
  },
})

/** The palette on Effect UI: its Commands read through the page's connection, provided by the island at mount. */
export const PaletteBody = PaletteNoDeps.pipe(
  Component.provide([LoadActions.layer, LoadTools.layer, ReadScopes.layer, RunTool.layer, ReadRows.layer, ReadPicks.layer, FocusInput.layer, CaptureTo.layer]),
)
