import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import type { ReviewH } from '../pull-request-review/review-context.ts'

const styles = {
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 1,
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
  }),
  text: css.class({ margin: 0, minWidth: 0, overflowWrap: 'anywhere' }),
}

export const WhitespaceOnlyRow = (
  h: ReviewH,
  options: {
    readonly key: string
    readonly path: string
    readonly hunkIndex: number | null
  },
) =>
  h.div
    .key(options.key)
    .class(styles.row)
    .attr('data-diff-whitespace-only', options.hunkIndex === null ? 'file' : 'hunk')
    .children(
      h.p.class(styles.text).children('Only whitespace changes here'),
      h.button
        .attr('type', 'button')
        .class(`${buttonClasses.ghostXs} ${phoneTargets}`)
        .on('click', PullRequestDetailPanelMessage.ShowedWhitespace({ path: options.path, hunkIndex: options.hunkIndex }))
        .children('Show'),
    )
