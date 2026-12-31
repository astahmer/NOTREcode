import { Command, Component } from '@effect/ui'
import { Effect, Schema } from 'effect'
import { ContextColumnBounds } from '@notrecode/web-plugin/context-column'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { CardFolds, ContextCardFolds } from '../views/context-card-folds.ts'

/**
 * The context column's presentation on this device (owner round 39): whether it is shown, folded, or as the pane's width
 * says, and how the person left each card (`ContextCardFolds`). Kept per browser, as VS Code keeps its secondary side bar and
 * Linear its issue panel: a phone and a desk want different columns.
 */

export const ContextColumnState = Schema.Struct({
  /** `true` shown, `false` folded to its toggle, `null` as the pane's width says (shown on a wide pane). */
  open: Schema.NullOr(Schema.Boolean),
  /** How the person left each card, by `plugin.id`: open or on its one line, and what needed them then. */
  cards: CardFolds,
  /** The width the person dragged it to, in px; `null` is the default (`ContextColumnBounds.initial`). */
  width: Schema.NullOr(Schema.Number),
})
export type ContextColumnState = typeof ContextColumnState.Type

export const contextColumnKey = 'notrecode.context-column'

export const contextColumnDefault: ContextColumnState = { open: null, cards: {}, width: null }

const store = deviceStore(contextColumnKey, ContextColumnState, contextColumnDefault)

/**
 * The last `web.contextColumnStartsFolded` this browser read, so the first paint already places the column the way the
 * setting says instead of moving it when the settings answer.
 */
const startsFoldedStore = deviceStore('notrecode.context-column.starts-folded', Schema.Boolean, false)

/** What this browser kept; the default when nothing is kept, the storage is refused or the value is not ours. */
const readContextColumn = (): ContextColumnState => store.read()

/** The next state after the person folded or opened a card. */
const foldedCard = (
  state: ContextColumnState,
  input: { readonly card: string; readonly folded: boolean; readonly attention: string | null },
): ContextColumnState => ({
  ...state,
  cards: ContextCardFolds.pressed(state.cards, { card: input.card, open: !input.folded, attention: input.attention }),
})

/**
 * The next state after a drag of its edge (`null`: back to the default width). A drag stops at the minimum rather than
 * folding: the handle would leave the pointer mid-drag; the head's button folds it. The room beside the conversation
 * bounds what is drawn (`ContextColumnBounds.widest`), so a width kept on a wide window comes back there.
 */
const resizedColumn = (state: ContextColumnState, width: number | null): ContextColumnState => ({
  ...state,
  width: width === null ? null : Math.min(ContextColumnBounds.ceiling, Math.max(ContextColumnBounds.min, Math.round(width))),
})

/** The column's kept state on this device: read once at boot, then folded and resized cards' next state. */
export class ContextColumnStore {
  static readonly read = readContextColumn
  static readonly startsFolded = (): boolean => startsFoldedStore.read()
  static readonly foldedCard = foldedCard
  static readonly resized = resizedColumn
}

/**
 * The place the column takes beside the thread: the 320 px column, or its 40 px toggle. Read from the state above alone
 * (`shell-read.ts`, `ShellRead.contextColumnPlace`), so the panel draws the box on the first paint and no card's answer can
 * move the conversation; a pane too narrow for the column shows the strip above the composer instead, which the panel's own
 * container query settles. The vocabulary lives in `@notrecode/web-plugin/context-column`, since the panel that draws the
 * box moves into `plugins/threads`; the store stays the page's.
 */
export type { ContextColumnPlace } from '@notrecode/web-plugin/context-column'

export const RememberContextColumn = Command.make('RememberContextColumn', { args: { state: ContextColumnState } }, ({ state }) =>
  Effect.sync(() => store.write(state)).pipe(Effect.as(Component.noop)),
)

export const RememberContextColumnStartsFolded = Command.make('RememberContextColumnStartsFolded', { args: { folded: Schema.Boolean } }, ({ folded }) =>
  Effect.sync(() => startsFoldedStore.write(folded)).pipe(Effect.as(Component.noop)),
)
