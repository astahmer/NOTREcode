import { Schema } from 'effect'

/** A row an item draws in its host's list, as the host's hover card shows it: what runs, at what, on which model. */
export const HoveredRow = Schema.Struct({
  /** The row's own id: its thread's, or the item's for work with no thread of its own. */
  id: Schema.String,
  thread: Schema.NullOr(Schema.String),
  title: Schema.String,
  /** What it was asked, `''` when the title says it already. */
  task: Schema.String,
  /** What it does now, `''` when unknown. */
  doing: Schema.String,
  /** What it waits for (`2 runs to finish`), `''` while it works. */
  waitsFor: Schema.String,
  model: Schema.String,
  account: Schema.String,
  /** When it was first started, whatever it has done since. */
  startedAt: Schema.Number,
  /** Since when it works, or waits. */
  since: Schema.Number,
})
export type HoveredRow = typeof HoveredRow.Type
