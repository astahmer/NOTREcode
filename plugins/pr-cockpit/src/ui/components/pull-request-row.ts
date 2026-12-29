import type { Html } from '@effect/ui/html'
import { repositorySlug } from '../../domain/forge-repository.ts'
import { pullRequestTargetKey, pullRequestTargetOf } from '../../domain/pull-request-target.ts'
import type { PullRequestListEntry } from '../../domain/pull-request.ts'
import { css } from '@notrecode/design/css'
import { branchesLabelOf, PullRequestBranches } from './pull-request-branches.ts'
import { AuthorMark, ChangeSize, LabelChips } from './pull-request-meta.ts'
import { ChecksStateIcon, PullRequestStateIcon, ReviewDecisionIcon } from './pull-request-status-icons.ts'
import { RelativeTime } from './relative-time.ts'

export const pullRequestRowKey = (entry: Pick<PullRequestListEntry, 'repository' | 'number'>): string => pullRequestTargetKey(pullRequestTargetOf(entry))

const BRANCHES_CUT_BEFORE_OWN_LINE = 32
const UPDATED_CHARACTERS = 6

const styles = {
  row: css.class({
    position: 'relative',
    isolation: 'isolate',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    paddingBlock: 1.25,
    paddingInline: 1,
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    _hover: { backgroundColor: 'bg-hover' },
  }),
  line: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  meta: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: 1,
    rowGap: 0.5,
    minWidth: 0,
    paddingLeft: 3,
    color: 'fg-muted',
    fontSize: 'xs',
  }),
  link: css.class({
    display: 'flex',
    alignItems: 'baseline',
    gap: 0.75,
    flex: '1 1 0',
    minWidth: 0,
    color: 'fg',
    textDecoration: 'none',
    outline: 'none',
    _after: { content: '""', position: 'absolute', inset: 0, borderRadius: 'md' },
    '&:focus-visible::after': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  number: css.class({ flex: 'none', color: 'fg-subtle', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  title: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'md', fontWeight: 'medium' }),
  raised: css.class({ position: 'relative', zIndex: 1, display: 'inline-flex', alignItems: 'center', gap: 1, flex: 'none' }),
  repository: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  labels: css.class({ position: 'relative', zIndex: 1, minWidth: 0 }),
  branchesAndUpdated: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1, flexGrow: 1, minWidth: 0 }),
  updated: css.class({ position: 'relative', zIndex: 1, flex: 'none', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
}

export interface PullRequestRowOptions<M> {
  readonly entry: PullRequestListEntry
  readonly nowMillis: number
  readonly onOpen?: M
}

/**
 * Whether a click is a plain press: the primary button with no modifier key. A middle click never reaches `click`
 * (browsers send it as `auxclick`), and a modifier click asks the browser for a new tab or window.
 */
export const isPlainPrimaryClick = (click: Pick<Html.PointerPayload, 'button' | 'ctrl' | 'meta' | 'shift' | 'alt'>): boolean =>
  click.button === 0 && !click.ctrl && !click.meta && !click.shift && !click.alt

export const PullRequestRow = <M>(h: Html.H<M>, options: PullRequestRowOptions<M>) => {
  const { entry, onOpen } = options
  const branches = PullRequestBranches(h, { pullRequest: entry, form: 'shortened', clickable: onOpen !== undefined })
  const link = h.a.class(styles.link).attr('href', entry.url).attr('target', '_blank').attr('rel', 'noreferrer')
  return h.li
    .class(styles.row)
    .attr('data-pull-request', pullRequestRowKey(entry))
    .children(
      h.div
        .class(styles.line)
        .children(
          h.span.class(styles.raised).children(PullRequestStateIcon(h, entry)),
          (onOpen === undefined ? link : link.on('click', click => (isPlainPrimaryClick(click) ? onOpen : undefined), { preventDefault: true })).children(
            h.span.class(styles.number).children(`#${entry.number}`),
            ' ',
            h.span.class(styles.title).children(entry.title),
          ),
          h.span
            .class(styles.raised)
            .children(ChecksStateIcon(h, entry.checksState), ReviewDecisionIcon(h, entry.reviewDecision), ChangeSize(h, entry.changeSize)),
        ),
      h.div.class(styles.meta).children(
        AuthorMark(h, entry.author),
        h.span.class(styles.repository).attr('data-pull-request-repository', repositorySlug(entry.repository)).children(repositorySlug(entry.repository)),
        entry.labels.length > 0 && h.span.class(styles.labels).children(LabelChips(h, entry.labels)),
        h.span
          .class(styles.branchesAndUpdated)
          .style({ flexBasis: branches === false ? 'auto' : `${Math.min(branchesLabelOf(entry).length, BRANCHES_CUT_BEFORE_OWN_LINE) + UPDATED_CHARACTERS}ch` })
          .children(
            branches !== false && (onOpen === undefined ? branches : branches.on('click', click => (isPlainPrimaryClick(click) ? onOpen : undefined))),
            h.span
              .class(styles.updated)
              .children(RelativeTime(h, { atMillis: entry.updatedAt.epochMilliseconds, nowMillis: options.nowMillis, verb: 'Updated' })),
          ),
      ),
    )
}
