import { type TuiSlot, TuiContributions } from '@notrecode/cli-plugin/tui'
import type { ContextCardView } from '@notrecode/runtime-contracts/context-cards'
import type { Rect } from '../render/screen.ts'
import type { Model } from './model.ts'
import { PanePolicy } from './pane-policy.ts'
import { Pastes } from './pastes.ts'

const aboveRows = 3
const cardRows = 3

/** The open thread's card views that draw in `slot`; none while the cards read belongs to another thread. */
const cardsIn = (model: Model, slot: TuiSlot): ReadonlyArray<ContextCardView> =>
  model.cards === null || model.cards.thread !== model.selected ? [] : model.cards.views.filter(view => TuiContributions.slotOf(view) === slot)

/** The card that needs the person now, first in the column's order; the timeline's own wait card, while one shows, is the one card. */
const threadCard = (model: Model): ContextCardView | null =>
  model.pending !== null || model.question !== null ? null : (cardsIn(model, 'tui.thread.card')[0] ?? null)

/**
 * The one-line card summaries above the composer. A card nobody has looked up yet only offers the look, and the line has
 * no button for it: it stays out.
 */
const aboveCards = (model: Model): ReadonlyArray<ContextCardView> =>
  cardsIn(model, 'tui.composer.above')
    .filter(view => view.unknown !== true)
    .slice(0, aboveRows)

const aboveHeight = (model: Model) => {
  const lines = aboveCards(model).length
  return lines === 0 ? 0 : lines + 2
}

/** The card's box: the reason it needs the person, its first rows and a line of keyed actions. */
const cardHeight = (card: ContextCardView | null) => (card === null ? 0 : 2 + 1 + Math.min(cardRows, card.rows.length) + (card.actions.length > 0 ? 1 : 0))

const layoutOf = (model: Model) => {
  const size = { width: model.width, height: model.height }
  const intent = model.panes.intent
  const provisional = PanePolicy.resolve({ size, intent, focus: model.focus, composerHeight: 3 })
  const rows = Pastes.view(model.composer, model.pastes, Math.max(1, provisional.composer.width - 4)).rows.length
  const frame = PanePolicy.resolve({ size, intent, focus: model.focus, composerHeight: rows + 2 })
  const spare = frame.composer.height > 0 ? Math.max(0, frame.composer.y - 1) : 0
  const wantedCard = cardHeight(threadCard(model))
  const showCard = wantedCard > 0 && wantedCard <= spare
  const wantedAbove = aboveHeight(model)
  const showAbove = wantedAbove > 0 && wantedAbove + (showCard ? wantedCard : 0) <= spare
  const band = (y: number, height: number): Rect => ({ x: frame.composer.x, y, width: frame.composer.width, height })
  const above: Rect | null = showAbove ? band(frame.composer.y - wantedAbove, wantedAbove) : null
  const card: Rect | null = showCard ? band((above?.y ?? frame.composer.y) - wantedCard, wantedCard) : null
  const top = card?.y ?? above?.y ?? null
  return { ...frame, above, card, timeline: top === null ? frame.timeline : { ...frame.timeline, height: top } }
}

export class Layout {
  static readonly of = layoutOf
  static readonly threadCard = threadCard
  static readonly aboveCards = aboveCards
  static readonly contains = PanePolicy.contains
  static readonly minimum = PanePolicy.minimums
}
