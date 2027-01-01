import { type TuiSlot, TuiContributions } from '@notrecode/cli-plugin/tui'
import type { ContextCardView } from '@notrecode/runtime-contracts/context-cards'
import type { DraftSuggestionRow } from '@notrecode/runtime-contracts/draft-suggestions'
import type { Rect } from '../render/screen.ts'
import { Text } from '../render/text.ts'
import { ApprovalAnswers } from './approval-answers.ts'
import { Look } from './look.ts'
import type { Model } from './model.ts'
import { type PaneFrame, PanePolicy } from './pane-policy.ts'
import { Pastes } from './pastes.ts'

const aboveRows = 3
const cardRows = 3

/** The rows plugins suggest for the new-thread draft, the first three: ctrl+1..3 press them. */
const suggestions = (model: Model): ReadonlyArray<DraftSuggestionRow> =>
  model.selected === null && model.messages.length === 0 ? model.suggestions.slice(0, aboveRows) : []

/** The open thread's card views that draw in `slot`; none while the cards read belongs to another thread. */
const cardsIn = (model: Model, slot: TuiSlot): ReadonlyArray<ContextCardView> =>
  model.cards === null || model.cards.thread !== model.selected ? [] : model.cards.views.filter(view => TuiContributions.slotOf(view) === slot)

/** The card that needs the person now, first in the column's order; the timeline's own wait card, while one shows, is the one card. */
const threadCard = (model: Model): ContextCardView | null =>
  model.pending !== null || model.question !== null ? null : (cardsIn(model, 'tui.thread.card')[0] ?? null)

/**
 * The one-line card summaries above the composer, while the draft's suggested rows do not take the place. A card nobody has
 * looked up yet only offers the look, and the line has no button for it: it stays out.
 */
const aboveCards = (model: Model): ReadonlyArray<ContextCardView> =>
  suggestions(model).length > 0
    ? []
    : cardsIn(model, 'tui.composer.above')
        .filter(view => view.unknown !== true)
        .slice(0, aboveRows)

const aboveHeight = (model: Model) => {
  const lines = suggestions(model).length || aboveCards(model).length
  return lines === 0 ? 0 : lines + 2
}

/** The card's box: the reason it needs the person, its first rows and a line of keyed actions. */
const cardHeight = (card: ContextCardView | null) => (card === null ? 0 : 2 + 1 + Math.min(cardRows, card.rows.length) + (card.actions.length > 0 ? 1 : 0))

/** Whether the `menu` approval or the short model list holds the screen: in the column frame it takes the composer's and the footer's rows, as a prompt does. */
const menuOpen = (model: Model): boolean =>
  Look.column(model.look) &&
  (model.overlay._tag === 'ModelMenu' || (model.pending !== null && Look.menu(model.look) && ApprovalAnswers.pending(model) === undefined))

/** The frame with the transcript down to the last row and no composer or status line drawn. */
const withoutComposer = (frame: PaneFrame): PaneFrame =>
  frame.tooSmall
    ? frame
    : {
        ...frame,
        timeline: { ...frame.timeline, height: frame.status.y + frame.status.height - frame.timeline.y },
        composer: { ...frame.composer, y: frame.status.y + frame.status.height, height: 0 },
        status: { ...frame.status, y: frame.status.y + frame.status.height, height: 0 },
      }

const layoutOf = (model: Model) => {
  const size = { width: model.width, height: model.height }
  const intent = model.panes.intent
  const statusHeight = Look.lines(model.look) ? 2 : 1
  const provisional = PanePolicy.resolve({ size, intent, focus: model.focus, composerHeight: 3, statusHeight })
  // The column frame's composer draws its prompt where the box drew its border and padding.
  const margin = Look.column(model.look) ? Text.width(Look.prompt(model.look)) : 4
  const rows = Pastes.view(model.composer, model.pastes, Math.max(1, provisional.composer.width - margin)).rows.length
  const resolved = PanePolicy.resolve({ size, intent, focus: model.focus, composerHeight: rows + 2, statusHeight })
  const frame = menuOpen(model) ? withoutComposer(resolved) : resolved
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
  static readonly suggestions = suggestions
  static readonly threadCard = threadCard
  static readonly aboveCards = aboveCards
  static readonly contains = PanePolicy.contains
  static readonly minimum = PanePolicy.minimums
}
