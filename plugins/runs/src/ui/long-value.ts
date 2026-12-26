import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'

const styles = {
  whole: css.class({ display: 'inline' }),
  summary: css.class({ display: 'inline', cursor: 'pointer', listStyle: 'none', '&::-webkit-details-marker': { display: 'none' } }),
  short: css.class({ '[open] > summary > &': { display: 'none' } }),
  toggle: css.class({ color: 'fg-muted', fontSize: 'xs', textDecorationLine: 'underline', textUnderlineOffset: '2px', whiteSpace: 'nowrap' }),
  whenShut: css.class({ '[open] > summary > &': { display: 'none' } }),
  whenOpen: css.class({ display: 'none', '[open] > summary > &': { display: 'inline' } }),
}

/**
 * One value of a change. A long one (a role prompt, a list of tools) shows its start and how much there is, and opens in
 * place: the answers stay in reach and nothing is left out unsaid.
 */
export const longValue = <M>(h: Html.H<M>, options: { readonly text: string; readonly max: number }) => {
  const { text, max } = options
  if (text.length <= max * 1.25) return text

  return h.details
    .attr('data-long-value', '')
    .class(styles.whole)
    .children(
      h.summary
        .class(styles.summary)
        .children(
          h.span.class(styles.short).children(`${TextKit.clip({ text, max })} `),
          h.span.class(`${styles.toggle} ${styles.whenShut}`).children(`Show all ${text.length} characters`),
          h.span.class(`${styles.toggle} ${styles.whenOpen}`).children('Show less'),
        ),
      h.div.children(text),
    )
}

/** The rows of a change with the one-line ones first, then the shorter of the long ones: a role prompt never hides the tools below it. */
export const shortFirst = <R extends { readonly now: string; readonly after: string }>({
  rows,
  max,
}: {
  readonly rows: ReadonlyArray<R>
  readonly max: number
}) => {
  const weight = (row: R) => {
    const longest = Math.max(row.now.length, row.after.length)
    return longest > max ? longest : 0
  }
  return rows.toSorted((left, right) => weight(left) - weight(right))
}
