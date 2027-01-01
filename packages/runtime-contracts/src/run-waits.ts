import { Schema } from 'effect'

/**
 * Why a run waits, in a person's words, for every surface to draw the same line (Claude Code's "Rate limited · retrying
 * in 42 s"): `label` leads, `detail` says what happened, `hint` the way out. `attempt` of `attempts` when the wait is a
 * retry. `retryNow` names the event that ends the wait at once (`runs.signal`), so a "Retry now" knows what to send.
 */
export const WaitReason = Schema.Struct({
  label: Schema.String,
  detail: Schema.NullOr(Schema.String),
  hint: Schema.NullOr(Schema.String),
  attempt: Schema.NullOr(Schema.Int),
  attempts: Schema.NullOr(Schema.Int),
  retryNow: Schema.NullOr(Schema.String),
})
export type WaitReason = typeof WaitReason.Type

/** "42 s", "3 min 05 s", "1 h 12 min": how long until a wait ends, to the second while it is short. */
const countdown = (millis: number): string => {
  const seconds = Math.max(0, Math.ceil(millis / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min ${String(seconds % 60).padStart(2, '0')} s`
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`
}

/** The local time a wait ends: the clock today, the day too when it is another one. */
const clock = (input: { readonly at: number; readonly now: number }): string => {
  const end = new Date(input.at)
  const time = end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (end.toDateString() === new Date(input.now).toDateString()) return time
  return `${end.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`
}

/** From an hour on, a person plans around the time itself, so the line names it beside the countdown. */
const namesClock = 60 * 60 * 1000

/**
 * The one line every surface draws for an explained wait (Claude Code's "Rate limited · retrying in 42 s"): the web
 * card ticks it, the TUI status line and the CLI print it, the runs panels lead their row with it. A wait with no
 * deadline is parked: only a person (Retry now) or a signal ends it.
 */
const waitLine = (input: { readonly reason: WaitReason; readonly until: number | null; readonly now: number }): string =>
  input.until === null
    ? `${input.reason.label} · paused${input.reason.attempt === null ? '' : ` after ${input.reason.attempt} ${input.reason.attempt === 1 ? 'attempt' : 'attempts'}`}`
    : `${input.reason.label} · retrying in ${countdown(input.until - input.now)}${input.until - input.now < namesClock ? '' : `, at ${clock({ at: input.until, now: input.now })}`}${input.reason.attempt === null || input.reason.attempts === null ? '' : ` · attempt ${input.reason.attempt} of ${input.reason.attempts}`}`

export class RunWaits {
  static readonly duration = countdown
  static readonly line = waitLine
  static readonly clock = clock
}
