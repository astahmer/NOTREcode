import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { Schema } from 'effect'
import { NextPick, SpentAccount } from '../contracts.ts'

/** The answer `accounts.next` gives, as the Quota panel stores it. */
export const QuotaAnswer = Schema.Struct({
  next: Schema.NullOr(NextPick),
  others: Schema.Array(NextPick),
  spent: Schema.Array(SpentAccount),
})
export type QuotaAnswer = typeof QuotaAnswer.Type

const usePercent = (usedPercent: number | null) => Math.max(0, Math.min(100, usedPercent ?? 0))

const styles = {
  svg: css.class({ display: 'block', flex: 'none' }),
  track: css.class({ stroke: 'border-strong' }),
  arc: css.class({ stroke: 'fg-muted' }),
  arcAccent: css.class({ stroke: 'accent' }),
}

/** The ring mark: a track and an arc for what is used. */
export const quotaRingMark = <M>(h: Html.H<M>, input: { readonly usedPercent: number | null; readonly size: number; readonly accent?: boolean }) => {
  const radius = 8.5
  const circumference = 2 * Math.PI * radius
  const dash = input.usedPercent === null ? null : `${(usePercent(input.usedPercent) / 100) * circumference} ${circumference}`
  return h
    .el('svg')
    .attr('viewBox', '0 0 24 24')
    .attr('width', String(input.size))
    .attr('height', String(input.size))
    .attr('aria-hidden', 'true')
    .attr('focusable', 'false')
    .attr('class', styles.svg)
    .children(
      h
        .el('circle')
        .attr('class', styles.track)
        .attrs({ cx: '12', cy: '12', r: String(radius), fill: 'none', 'stroke-width': '3' }),
      dash !== null &&
        h
          .el('circle')
          .attr('class', input.accent === true ? styles.arcAccent : styles.arc)
          .attrs({
            cx: '12',
            cy: '12',
            r: String(radius),
            fill: 'none',
            'stroke-width': '3',
            'stroke-dasharray': dash,
            transform: 'rotate(-90 12 12)',
          }),
    )
}
