import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { css } from '@notrecode/design/css'
import { ReviewMessage } from './pull-request-review-message.ts'
import { unansweredWriteOf } from './pull-request-review-state.ts'
import type { PullRequestReviewState, ReviewFacts } from './pull-request-review-state.ts'
import { reviewing } from './review-context.ts'
import type { ReviewContext, ReviewH } from './review-context.ts'

const styles = {
  notice: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 0.5,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'warning-subtle',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'xs',
  }),
  mutedNotice: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 0.5,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'xs',
  }),
  icon: css.class({
    display: 'inline-flex',
    flex: 'none',
    width: '14px',
    height: '14px',
    marginTop: 0.25,
    color: 'warning-ink',
    '& > span': { width: '14px', height: '14px' },
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, flex: '1 1 0', minWidth: 0 }),
  text: css.class({ margin: 0, color: 'fg', fontSize: 'xs', overflowWrap: 'anywhere' }),
  loadFailure: css.class({ margin: 0, color: 'warning-ink', fontSize: 'xs', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75 }),
  bareActions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, minWidth: 0 }),
  forgeLink: css.class({ '&:is(a)': { paddingLeft: 0 } }),
}

const ForgeLink = (h: ReviewH, context: ReviewContext) =>
  h.a
    .class(`${buttonClasses.ghostSm} ${styles.forgeLink}`)
    .attr('href', context.pullRequestUrl)
    .attr('target', '_blank')
    .attr('rel', 'noreferrer')
    .children('Open on the forge')

const WarningIcon = (h: ReviewH) => h.span.class(styles.icon).attr('aria-hidden', 'true').children(h.span.class(iconMasks.alert).attr('aria-hidden', 'true'))

const LoadNewCommitsButton = (h: ReviewH, loading: boolean) =>
  h.button
    .attr('type', 'button')
    .class(buttonClasses.secondarySm)
    .attr('aria-busy', String(loading))
    .disabled(loading)
    .on('click', reviewing(ReviewMessage.ClickedLoadNewCommits()))
    .children(loading ? 'Loading new commits…' : 'Load new commits')

export const NewCommitsNotice = (
  h: ReviewH,
  newCommits: Exclude<ReviewFacts['newCommits'], 'none'>,
  options: { readonly message?: string | null; readonly marker?: string; readonly loadFailure?: string | null } = {},
) => {
  const loading = newCommits === 'loading'
  const message =
    options.message === undefined
      ? 'New commits were pushed since this diff was read. Your review is on the commits shown here; loading the new ones keeps your drafts and marks those whose lines changed.'
      : options.message
  const marker = options.marker ?? 'data-pr-new-commits'
  const failure = options.loadFailure === undefined || options.loadFailure === null ? null : options.loadFailure
  if (message === null && failure === null) {
    return h.div.class(styles.bareActions).attr('role', 'status').attr(marker, '').children(LoadNewCommitsButton(h, loading))
  }
  return h.div
    .class(styles.mutedNotice)
    .attr('role', 'status')
    .attr(marker, '')
    .children(
      h.div
        .class(styles.body)
        .children(
          message !== null && h.p.class(styles.text).children(message),
          failure !== null &&
            h.p
              .class(styles.loadFailure)
              .attr('role', 'status')
              .attr('data-pr-files-load-failure', '')
              .children(`The new commits could not be loaded: ${failure}`),
          h.div.class(styles.actions).children(LoadNewCommitsButton(h, loading)),
        ),
    )
}

export const MaybeSentNotice = (h: ReviewH, context: ReviewContext, taskKey: string) =>
  unansweredWriteOf(context.review, taskKey) !== null &&
  h.div
    .class(styles.notice)
    .attr('role', 'status')
    .attr('data-pr-maybe-sent', taskKey)
    .children(
      WarningIcon(h),
      h.div.class(styles.body).children(
        h.p
          .class(styles.text)
          .children(
            'This was sent, but no answer has come back here: it may already be on the forge, or another window may still be sending it. Check there before you send it again.',
          ),
        h.div.class(styles.actions).children(
          ForgeLink(h, context),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.secondarySm)
            .on('click', reviewing(ReviewMessage.ToldWhetherSent({ taskKey, sent: true })))
            .children('It is there'),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.secondarySm)
            .on('click', reviewing(ReviewMessage.ToldWhetherSent({ taskKey, sent: false })))
            .children('It is not there'),
        ),
      ),
    )

export const HeldReplyNotice = (h: ReviewH, context: ReviewContext, threadId: string) =>
  context.review.heldReplies.includes(threadId) &&
  h.div
    .class(styles.notice)
    .attr('role', 'status')
    .attr('data-pr-held-reply', threadId)
    .children(
      WarningIcon(h),
      h.div
        .class(styles.body)
        .children(
          h.p
            .class(styles.text)
            .children('Your reply waits in a review you have not submitted on the forge. Nobody else sees it until you submit that review there.'),
          h.div.class(styles.actions).children(ForgeLink(h, context)),
        ),
    )

export const DraftStorageNotices = (h: ReviewH, review: PullRequestReviewState) => [
  review.keepingRefused &&
    h.div
      .key('drafts-not-kept')
      .class(styles.notice)
      .attr('role', 'alert')
      .attr('data-pr-drafts-not-kept', '')
      .children(
        WarningIcon(h),
        h.div
          .class(styles.body)
          .children(
            h.p
              .class(styles.text)
              .children('This browser refused to store your drafts: what you wrote last is lost when this panel closes. Send it or copy it first.'),
          ),
      ),
  review.setAsideAs !== null &&
    h.div
      .key('drafts-set-aside')
      .class(styles.notice)
      .attr('role', 'status')
      .attr('data-pr-drafts-set-aside', review.setAsideAs)
      .children(
        WarningIcon(h),
        h.div
          .class(styles.body)
          .children(
            h.p
              .class(styles.text)
              .children(
                `The drafts kept earlier for this pull request could not be read. They were set aside in this browser’s storage, under “${review.setAsideAs}”.`,
              ),
          ),
      ),
]
