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
  /** The command that wait watches; absent for any other wait. */
  waitDetail: Schema.optionalKey(Schema.String),
  model: Schema.String,
  account: Schema.String,
  /** When it was first started, whatever it has done since. */
  startedAt: Schema.Number,
  /** Since when it works, or waits; null when that is not known. */
  since: Schema.NullOr(Schema.Number),
})
export type HoveredRow = typeof HoveredRow.Type

/**
 * A waiting row's words. A watched command is named by a note that speaks of later (“The change is on main”): "Waiting for:"
 * keeps it from reading as already true.
 */
export const waitingWords = (wait: { readonly on: string; readonly detail?: string | undefined }): string =>
  `${wait.detail === undefined ? 'Waiting ·' : 'Waiting for:'} ${wait.on}`
