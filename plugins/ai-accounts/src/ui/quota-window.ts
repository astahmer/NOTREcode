import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import type { QuotaWindow } from '../contracts.ts'
import { QuotaSummary } from '../quota-summary.ts'

/**
 * One quota window as dshfiles' `AccountUsageCard` draws it (`usage-overview.tsx`, `status-strip-quota.png`): its label
 * and what is left, a bar of what is left, and its reset. The status bar's account cards and the AI accounts panel draw
 * windows through this one module, so both read "28% left" with the same tones and the same reset words.
 */

type QuotaTone = 'ok' | 'low' | 'critical'

const toneText = {
  ok: css.class({ color: 'fg-muted' }),
  low: css.class({ color: 'warning-ink', fontWeight: 'medium' }),
  critical: css.class({ color: 'danger-ink', fontWeight: 'medium' }),
}

const styles = {
  window: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'baseline',
    columnGap: 1,
    rowGap: 0.25,
    fontVariantNumeric: 'tabular-nums',
  }),
  label: css.class({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '3xs',
    color: 'fg-muted',
    '[data-spent] > &': { color: 'danger-ink', fontWeight: 'medium' },
    phone: { fontSize: '2xs' },
  }),
  left: css.class({
    fontSize: 'xs',
    fontWeight: 'semibold',
    color: 'fg',
    '[data-over] > &': { color: 'fg-muted', fontWeight: 'normal' },
    phone: { fontSize: 'sm' },
  }),
  // The account's own Usage pane: what is left is the headline, the bar a step thicker (dshfiles' usage dashboard).
  leftPane: css.class({ fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'tight' }),
  barPane: css.class({ height: '6px' }),
  reset: css.class({
    gridColumn: '1 / -1',
    fontSize: '3xs',
    color: 'fg-muted',
    '[data-spent] > &': { color: 'danger-ink', fontWeight: 'semibold' },
    phone: { fontSize: '2xs' },
  }),
  bar: css.class({ gridColumn: '1 / -1', position: 'relative', height: '4px', borderRadius: 'full', backgroundColor: 'bg-active', overflow: 'hidden' }),
  fill: css.class({
    position: 'absolute',
    insetBlock: 0,
    left: 0,
    borderRadius: 'full',
    // dshfiles' quota card: a healthy window is green, so amber and red read as a change of state.
    backgroundColor: 'success',
    '&[data-tone="low"]': { backgroundColor: 'warning-ink' },
    '&[data-tone="critical"]': { backgroundColor: 'danger-ink' },
  }),
  // The list card's windows: one line each, the label, a bar across the card, what is left and when it resets.
  compact: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(48px, 1fr) auto auto',
    alignItems: 'center',
    columnGap: 0.75,
    rowGap: 0.5,
    width: '100%',
    minWidth: 0,
    fontSize: '3xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    phone: { fontSize: '2xs' },
  }),
  compactBar: css.class({ position: 'relative', height: '4px', borderRadius: 'full', backgroundColor: 'bg-active', overflow: 'hidden' }),
  compactLeft: css.class({ fontWeight: 'semibold', color: 'fg', textAlign: 'right' }),
  // A table cell (the AI accounts list): the bar over one line, what is left then its reset, never wrapping.
  cell: css.class({
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    gap: 0.5,
    minWidth: 0,
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }),
  cellLine: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  // No colour of its own: a healthy window takes `cellOk`, the others their tone (one colour class per element).
  cellLeft: css.class({ fontWeight: 'semibold', overflow: 'hidden', textOverflow: 'ellipsis' }),
  cellOk: css.class({ color: 'fg' }),
  cellReset: css.class({ flex: 'none', color: 'fg-muted', fontSize: '3xs', phone: { fontSize: '2xs' } }),
}

/** The bar is what is left, as DSH draws it: a full bar is a fresh window, an empty one a spent window. */
const meter = <M>(h: Html.Tags<M>, input: { readonly left: number; readonly tone: QuotaTone; readonly compact?: boolean; readonly pane?: boolean }) =>
  h.span
    .class(input.compact === true ? styles.compactBar : styles.bar, input.pane === true ? styles.barPane : '')
    .attr('aria-hidden', 'true')
    .children(
      h.span
        .class(styles.fill)
        .attr('data-tone', input.tone)
        .style({ width: `${input.left}%` }),
    )

/** A window's tone, as DSH's QUOTA_TONE: amber at 15% left or less, red once spent; a window that is over is neutral. */
const tone = (window: QuotaWindow, now: number): QuotaTone => {
  if (QuotaSummary.isSpent(window, now)) return 'critical'
  if (QuotaSummary.isOver(window, now)) return 'ok'
  return QuotaSummary.percentLeft(window) <= 15 ? 'low' : 'ok'
}

/** `weekly` → `Weekly`: a provider's own window id reads as a label. */
const labelOf = (window: QuotaWindow) => `${window.label.slice(0, 1).toUpperCase()}${window.label.slice(1)}`

/** A window the provider counts in money (Mistral's API credit): its spend and its limit, in its currency. */
const amountOf = (window: QuotaWindow) =>
  window.used === undefined || window.limit === undefined || window.currency === undefined
    ? undefined
    : { used: window.used, limit: window.limit, currency: window.currency }

const leftWords = (window: QuotaWindow, now: number) => {
  if (QuotaSummary.isOver(window, now)) return 'Reset'
  if (QuotaSummary.isSpent(window, now)) return '0% left · limit reached'
  const amount = amountOf(window)
  if (amount !== undefined) return `${Math.max(0, amount.limit - amount.used).toFixed(2)} ${amount.currency} left`
  return `${Math.round(QuotaSummary.percentLeft(window))}% left`
}

/** When it resets, after the window's spend when it is money (dshfiles' caption: "$12.34 of $50.00 · resets in 3d"). */
const resetWords = (window: QuotaWindow, now: number) => {
  const amount = amountOf(window)
  const spend = amount === undefined ? undefined : `${amount.used.toFixed(2)} of ${amount.limit.toFixed(2)} ${amount.currency}`
  const reset = QuotaSummary.formatResetShort(window.resetsAt, now)
  if (window.resetsAt === null || reset === null) return spend ?? 'Reset time unavailable'
  const when = QuotaSummary.isOver(window, now) ? `Reset ${QuotaSummary.resetClock(window.resetsAt)}` : `Resets in ${reset}`
  return spend === undefined ? when : `${spend} · ${when}`
}

/** `4d 9h · Thu 08:00` before the reset, `13h ago · Thu 08:00` after it; null when the provider names no reset. */
const resetWhen = (window: QuotaWindow, now: number) => {
  if (window.resetsAt === null) return null
  const clock = QuotaSummary.resetClock(window.resetsAt)
  if (!QuotaSummary.isOver(window, now)) return `${QuotaSummary.formatResetShort(window.resetsAt, now)} · ${clock}`
  const since = QuotaSummary.formatResetShort(now, window.resetsAt)
  return `${since === 'now' ? 'just now' : `${since} ago`} · ${clock}`
}

/**
 * `36% left · 4d 9h · Thu 08:00`, or `Reset 13h ago · Thu 08:00` once it passed: what is left and when it resets on one
 * line, for a card that draws a window on two lines (owner 2026-12-17: the reset hid behind a hover).
 */
const denseWords = (window: QuotaWindow, now: number) => {
  const when = resetWhen(window, now)
  if (QuotaSummary.isOver(window, now)) return when === null ? 'Reset' : `Reset ${when}`
  const left = QuotaSummary.isSpent(window, now) ? '0% left' : leftWords(window, now)
  return when === null ? left : `${left} · ${when}`
}

/**
 * One window: label and what is left on a line, the bar, then its reset with the exact time on hover. `dense` (the
 * status bar's cards) puts the countdown beside what is left, so a window takes two lines instead of three.
 */
const row = <M>(h: Html.Tags<M>, input: { readonly window: QuotaWindow; readonly now: number; readonly pane?: boolean; readonly dense?: boolean }) => {
  const window = input.window
  const over = QuotaSummary.isOver(window, input.now)
  const spent = QuotaSummary.isSpent(window, input.now)
  const windowTone = tone(window, input.now)
  // A window whose reset passed reads nothing until the next reading: its old numbers are a period that is over.
  return h.div
    .key(window.id)
    .class(styles.window)
    .attr('data-account-window', window.id)
    .attr('data-over', over ? '' : undefined)
    .attr('data-spent', spent ? '' : undefined)
    .children(
      h.span.class(styles.label).children(labelOf(window)),
      h.span
        .class(styles.left, input.pane === true ? styles.leftPane : '', windowTone === 'ok' ? '' : toneText[windowTone])
        .attr('data-tip', input.dense === true && window.resetsAt !== null ? `Resets ${TextKit.timestamp({ at: window.resetsAt })}` : undefined)
        .children(input.dense === true ? denseWords(window, input.now) : leftWords(window, input.now)),
      meter(h, { left: over ? 0 : QuotaSummary.percentLeft(window), tone: windowTone, pane: input.pane === true }),
      ...(input.dense === true
        ? []
        : [
            h.span
              .class(styles.reset)
              .attr('data-tip', window.resetsAt === null ? undefined : TextKit.timestamp({ at: window.resetsAt }))
              .children(resetWords(window, input.now)),
          ]),
    )
}

/** A row that is not a window (extra usage): its label, its amount and, when a share is known, its bar. */
const amountRow = <M>(h: Html.Tags<M>, input: { readonly label: string; readonly amount: string; readonly used: number | null; readonly part: string }) =>
  h.div
    .class(styles.window)
    .attr('data-part', input.part)
    .children(
      h.span.class(styles.label).children(input.label),
      h.span.class(styles.left).children(input.amount),
      ...(input.used === null ? [] : [meter(h, { left: input.used, tone: input.used >= 100 ? 'critical' : 'ok' })]),
    )

/**
 * Every window of an account, a line each, for a list card (dshfiles' cards show Session and Weekly together): nothing
 * when no window was read, so an unknown quota draws no empty bar.
 */
const compact = <M>(h: Html.Tags<M>, input: { readonly windows: ReadonlyArray<QuotaWindow>; readonly now: number }) => {
  if (input.windows.length === 0) return null
  return h.div
    .class(styles.compact)
    .attr('data-part', 'account-quota')
    .children(
      ...input.windows.flatMap(window => {
        const over = QuotaSummary.isOver(window, input.now)
        const spent = QuotaSummary.isSpent(window, input.now)
        const windowTone = tone(window, input.now)
        const reset = QuotaSummary.formatResetShort(window.resetsAt, input.now)
        return [
          h.span.key(`${window.id}-label`).children(labelOf(window)),
          meter(h, { left: over ? 0 : QuotaSummary.percentLeft(window), tone: windowTone, compact: true }),
          h.span
            .key(`${window.id}-left`)
            .class(styles.compactLeft, windowTone === 'ok' ? '' : toneText[windowTone])
            .children(spent ? 'Limit reached' : leftWords(window, input.now)),
          h.span.key(`${window.id}-reset`).children(reset === null || over ? '' : reset),
        ]
      }),
    )
}

/** What a table cell says is left: `74%`, `Spent`, `6.13 EUR`, or `—` for a window that is over. */
const shortLeft = (window: QuotaWindow, now: number) => {
  if (QuotaSummary.isOver(window, now)) return '—'
  if (QuotaSummary.isSpent(window, now)) return 'Spent'
  const amount = amountOf(window)
  if (amount !== undefined) return `${Math.max(0, amount.limit - amount.used).toFixed(2)} ${amount.currency}`
  return `${Math.round(QuotaSummary.percentLeft(window))}%`
}

/**
 * One window as a cell of the accounts list (a column per window, Datadog's status cells): the bar of what is left,
 * then what is left and the countdown on one line; the reset's day and time on hover, the window's name in the label.
 */
const cell = <M>(h: Html.Tags<M>, input: { readonly window: QuotaWindow; readonly now: number }) => {
  const window = input.window
  const over = QuotaSummary.isOver(window, input.now)
  const windowTone = tone(window, input.now)
  const reset = over ? null : QuotaSummary.formatResetShort(window.resetsAt, input.now)
  return h.div
    .class(styles.cell)
    .attr('data-account-window', window.id)
    .attr('data-spent', QuotaSummary.isSpent(window, input.now) ? '' : undefined)
    .attr('aria-label', `${labelOf(window)}: ${leftWords(window, input.now)}, ${resetWords(window, input.now)}`)
    .attr('data-tip', window.resetsAt === null ? undefined : `${labelOf(window)} · resets ${TextKit.timestamp({ at: window.resetsAt })}`)
    .children(
      meter(h, { left: over ? 0 : QuotaSummary.percentLeft(window), tone: windowTone, compact: true }),
      h.span
        .class(styles.cellLine)
        .attr('aria-hidden', 'true')
        .children(
          h.span.class(styles.cellLeft, windowTone === 'ok' ? styles.cellOk : toneText[windowTone]).children(shortLeft(window, input.now)),
          ...(reset === null ? [] : [h.span.class(styles.cellReset).children(reset)]),
        ),
    )
}

/** DSH's last refresh: "Updated just now · 06/12/2026 02:08:04", the age then the short date and the clock to the second. */
const updated = (input: { readonly checkedAt: number | null; readonly now: number }) =>
  input.checkedAt === null
    ? 'Not read yet'
    : `Updated ${TextKit.age({ now: input.now, at: input.checkedAt, style: 'detail' })} · ${new Date(input.checkedAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'medium' })}`

export class QuotaWindowView {
  static readonly updated = updated
  static readonly toneText = toneText
  static readonly meter = meter
  static readonly tone = tone
  static readonly row = row
  static readonly amountRow = amountRow
  static readonly compact = compact
  static readonly cell = cell
  static readonly labelOf = labelOf
}
