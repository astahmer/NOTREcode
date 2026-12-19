import { Schema } from 'effect'

/**
 * Whether each context card is open, as the person left it (owner 2026-12-19: "I don't want to come back and see something
 * opened again if I didn't explicitly open it, unless there's something new that needs my attention"). A card nobody
 * touched stays on its one line unless it needs the person; a card they opened stays open; a card they closed stays closed
 * until it needs them for something it did not when they closed it (a new question, a new failure).
 */
export const CardFold = Schema.Struct({
  open: Schema.Boolean,
  /** What needed the person when they opened or closed it (`attentionOf`), `null` for nothing. */
  attention: Schema.NullOr(Schema.String),
})
export type CardFold = typeof CardFold.Type

export const CardFolds = Schema.Record(Schema.String, CardFold)
export type CardFolds = typeof CardFolds.Type

interface AttentionSource {
  readonly needs: string | null
  readonly rows: ReadonlyArray<{ readonly state: string | null }>
}

/** What needs the person on a card now, as one comparable string: why it needs them, or how many of its rows failed. */
const attentionOf = (card: AttentionSource): string | null => {
  if (card.needs !== null) return `needs:${card.needs}`
  const failed = card.rows.filter(row => row.state === 'failed' || row.state === 'error').length
  return failed === 0 ? null : `failed:${String(failed)}`
}

const isOpen = (card: AttentionSource & { readonly id: string }, folds: CardFolds): boolean => {
  const attention = attentionOf(card)
  const kept = folds[card.id]
  if (kept === undefined) return attention !== null
  if (kept.open) return true
  return attention !== null && attention !== kept.attention
}

/** The next folds after the person opened or closed one card, remembering what needed them then. */
const pressed = (folds: CardFolds, input: { readonly card: string; readonly open: boolean; readonly attention: string | null }): CardFolds => ({
  ...folds,
  [input.card]: { open: input.open, attention: input.attention },
})

export class ContextCardFolds {
  static readonly attentionOf = attentionOf
  static readonly isOpen = isOpen
  static readonly pressed = pressed
}
