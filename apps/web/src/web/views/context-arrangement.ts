import { Schema } from 'effect'

/**
 * The context column's cards as a person arranged them: their order and the ones taken off the column, written to
 * `web.regions['context.cards']` (the setting the status bar's arrangement already lives in), so every page and device of
 * that person draws the same column. An empty order is the column's own: what needs you first, then each card's rank.
 */
export const CardArrangement = Schema.Struct({ order: Schema.Array(Schema.String), hidden: Schema.Array(Schema.String) })
export type CardArrangement = typeof CardArrangement.Type

/** The `web.regions` entry the arrangement is kept under. */
export const contextCardsRegion = 'context.cards'

/**
 * The ids in the arranged order. A card the arrangement never saw (a plugin added since) follows the card it followed in
 * the column's own order, so it lands near its neighbours instead of under every other card.
 */
const arrangedIds = (input: { readonly seen: ReadonlyArray<string>; readonly order: ReadonlyArray<string> }): ReadonlyArray<string> => {
  const known = input.order.filter(id => input.seen.includes(id))
  return input.seen.reduce<ReadonlyArray<string>>((ids, id, index) => {
    if (ids.includes(id)) return ids
    const before = input.seen.slice(0, index).findLast(other => ids.includes(other))
    const at = before === undefined ? 0 : ids.indexOf(before) + 1
    return [...ids.slice(0, at), id, ...ids.slice(at)]
  }, known)
}

/**
 * The cards to draw, in the person's order: a card they took off stays off, unless it needs them now (a question waits),
 * which the column never hides.
 */
const drawn = <Card extends { readonly id: string; readonly needs: string | null }>(input: {
  readonly cards: ReadonlyArray<Card>
  readonly arrangement: CardArrangement
}): ReadonlyArray<Card> =>
  arrangedIds({ seen: input.cards.map(card => card.id), order: input.arrangement.order })
    .flatMap(id => input.cards.filter(card => card.id === id))
    .filter(card => card.needs !== null || !input.arrangement.hidden.includes(card.id))

/** The order once `card` was dropped on `target`: it takes the target's place, as a sortable list moves a row. */
const dropped = (input: { readonly order: ReadonlyArray<string>; readonly card: string; readonly target: string }): ReadonlyArray<string> => {
  const at = input.order.indexOf(input.target)
  if (at === -1 || input.card === input.target || !input.order.includes(input.card)) return input.order
  const rest = input.order.filter(id => id !== input.card)
  return [...rest.slice(0, at), input.card, ...rest.slice(at)]
}

/** The order once `card` moved one place up (`-1`) or down (`1`); at either end it stays. */
const stepped = (input: { readonly order: ReadonlyArray<string>; readonly card: string; readonly by: -1 | 1 }): ReadonlyArray<string> => {
  const target = input.order[input.order.indexOf(input.card) + input.by]
  return target === undefined || !input.order.includes(input.card) ? input.order : dropped({ order: input.order, card: input.card, target })
}

/** The arrangement once `card` was taken off the column (`hidden`) or put back on it. */
const shown = (input: { readonly arrangement: CardArrangement; readonly card: string; readonly hidden: boolean }): CardArrangement => {
  const others = input.arrangement.hidden.filter(id => id !== input.card)
  return { ...input.arrangement, hidden: input.hidden ? [...others, input.card] : others }
}

export const ContextArrangement = { arrangedIds, drawn, dropped, stepped, shown }
