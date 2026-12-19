import type { Html } from '@effect/ui/html'
import { Meter, Progress } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'

type MeterBarTone = 'neutral' | 'accent' | 'warning' | 'danger'

/**
 * A quantity against its limit as a thin bar (GitHub's storage meter, Linear's cycle progress): a muted track, a fill in
 * one of the tokens a view already paints with, no label inside it. The caller writes the number (`42%`, `3/7`) in its
 * own text next to the bar. The kit's `Meter` or `Progress` gives the role, clamps the value to `0..max` and sets
 * `aria-valuenow`, `aria-valuemin` and `aria-valuemax`.
 */
const styles = {
  track: css.class({
    display: 'block',
    boxSizing: 'border-box',
    width: '100%',
    height: '4px',
    borderRadius: 'xs',
    backgroundColor: 'bg-muted',
    overflow: 'hidden',
    '&[data-size="md"]': { height: '6px' },
  }),
  fill: css.class({
    display: 'block',
    backgroundColor: 'fg-muted',
    '&[data-tone="accent"]': { backgroundColor: 'accent' },
    '&[data-tone="warning"]': { backgroundColor: 'warning' },
    '&[data-tone="danger"]': { backgroundColor: 'danger' },
  }),
}

/** `auto`: the share of `max` read against the thresholds, so a budget or a quota keeps its ramp without painting the fill. */
const toneOf = (input: {
  readonly tone: MeterBarTone | 'auto'
  readonly share: number
  readonly thresholds: { readonly warning: number; readonly danger: number }
}): MeterBarTone => {
  if (input.tone !== 'auto') return input.tone
  if (input.share >= input.thresholds.danger) return 'danger'
  if (input.share >= input.thresholds.warning) return 'warning'
  return 'accent'
}

export const meterBar = <Msg>(
  h: Html.H<Msg>,
  input: {
    /** Required when several bars render side by side. */
    readonly key?: string
    readonly value: number
    /** Default 100. */
    readonly max?: number
    /** `progressbar` for work toward done (sub-items), `meter` (the default) for a level that stands still. */
    readonly role?: 'meter' | 'progressbar'
    /** The accessible name: the bar has no visible label. */
    readonly label: string
    readonly valueText?: string
    /** Default `neutral`. */
    readonly tone?: MeterBarTone | 'auto'
    /** Shares of `max` for `auto`; default `{ warning: 0.8, danger: 1 }`. */
    readonly thresholds?: { readonly warning: number; readonly danger: number }
    /** Track height: `sm` 4 px (default), `md` 6 px. */
    readonly size?: 'sm' | 'md'
  },
) => {
  const max = input.max ?? 100
  const props = { value: input.value, min: 0, max, ...(input.valueText === undefined ? {} : { valueText: input.valueText }) }
  const tone = toneOf({
    tone: input.tone ?? 'neutral',
    share: max <= 0 ? 0 : input.value / max,
    thresholds: input.thresholds ?? { warning: 0.8, danger: 1 },
  })
  const track = h.div
    .class(styles.track)
    .attr('data-size', input.size ?? 'sm')
    .attr('aria-label', input.label)
  const fill = h.div.class(styles.fill).attr('data-tone', tone)
  const keyed = input.key === undefined ? {} : { key: input.key }
  return input.role === 'progressbar'
    ? Progress(h, { ...keyed, props, view: bar => bar.root(track).children(bar.indicator(fill)) })
    : Meter(h, { ...keyed, props, view: bar => bar.root(track).children(bar.indicator(fill)) })
}
