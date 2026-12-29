import type { Html } from '@effect/ui/html'
import { panelClasses } from '@notrecode/web-plugin/panel'
import type { PullRequestAuthor, PullRequestChangeSize, PullRequestLabel } from '../../domain/pull-request.ts'
import { css } from '@notrecode/design/css'

const styles = {
  author: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  mark: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '16px',
    height: '16px',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: '3xs',
    fontWeight: 'medium',
    lineHeight: 'none',
  }),
  markLarge: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '20px',
    height: '20px',
    borderRadius: 'full',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: '3xs',
    fontWeight: 'medium',
    lineHeight: 'none',
  }),
  login: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  ghost: css.class({ fontStyle: 'italic' }),
  labels: css.class({ display: 'inline-flex', flexWrap: 'wrap', gap: 0.5, minWidth: 0 }),
  labelDot: css.class({ flex: 'none', width: '8px', height: '8px', borderRadius: 'full' }),
  size: css.class({ display: 'inline-flex', gap: 0.5, flex: 'none', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  additions: css.class({ color: 'success-ink' }),
  deletions: css.class({ color: 'danger-ink' }),
}

export type AuthorMarkSize = 'default' | 'large'

export const AuthorMark = <M>(h: Html.H<M>, author: PullRequestAuthor | null, options: { readonly size?: AuthorMarkSize } = {}) =>
  author === null
    ? h.span.class(`${styles.author} ${styles.ghost}`).attr('data-pull-request-author', '').children('Deleted account')
    : h.span
        .class(styles.author)
        .attr('data-pull-request-author', author.login)
        .children(
          h.span
            .class(options.size === 'large' ? styles.markLarge : styles.mark)
            .attr('aria-hidden', 'true')
            .children(author.login.slice(0, 1)),
          h.span.class(styles.login).children(author.login),
        )

const LABEL_COLOR = /^[0-9a-f]{6}$/iu

const LABEL_CHIPS_SHOWN = 3

export const LabelDot = <M>(h: Html.H<M>, label: PullRequestLabel) =>
  LABEL_COLOR.test(label.color) &&
  h.span
    .class(styles.labelDot)
    .attr('aria-hidden', 'true')
    .style({ backgroundColor: `#${label.color}` })

const LabelChip = <M>(h: Html.H<M>, label: PullRequestLabel) =>
  h.span.class(panelClasses.chip).attr('data-pull-request-label', label.name).children(LabelDot(h, label), label.name)

export const LabelChips = <M>(h: Html.H<M>, labels: ReadonlyArray<PullRequestLabel>, shown: number = LABEL_CHIPS_SHOWN) => {
  if (labels.length === 0) {
    return false
  }
  const rest = labels.slice(shown)
  const restNames = rest.map(label => label.name).join(', ')
  return h.span
    .class(styles.labels)
    .attr('data-pull-request-labels', '')
    .children(
      labels.slice(0, shown).map(label => LabelChip(h, label).key(label.name)),
      rest.length > 0 &&
        h.span
          .class(panelClasses.chip)
          .attr('role', 'img')
          .attr('aria-label', `${rest.length} more ${rest.length === 1 ? 'label' : 'labels'}: ${restNames}`)
          .attr('data-tip', restNames)
          .children(`+${rest.length}`),
    )
}

export const LineCounts = <M>(h: Html.H<M>, counts: { readonly additions: number; readonly deletions: number }) =>
  h.span
    .class(styles.size)
    .attr('role', 'img')
    .attr(
      'aria-label',
      `${counts.additions} ${counts.additions === 1 ? 'addition' : 'additions'}, ${counts.deletions} ${counts.deletions === 1 ? 'deletion' : 'deletions'}`,
    )
    .children(h.span.class(styles.additions).children(`+${counts.additions}`), h.span.class(styles.deletions).children(`−${counts.deletions}`))

export const ChangeSize = <M>(h: Html.H<M>, size: PullRequestChangeSize | null) =>
  size !== null && LineCounts(h, size).attr('data-tip', `${size.changedFiles} ${size.changedFiles === 1 ? 'file' : 'files'} changed`)
