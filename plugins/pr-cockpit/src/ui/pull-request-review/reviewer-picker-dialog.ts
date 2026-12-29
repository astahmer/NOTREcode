import { Dialog } from '@effect/ui-kit'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import type { ReviewerCandidate } from '../../domain/pull-request-review.ts'
import { AuthorMark } from '../components/pull-request-meta.ts'
import { css } from '@notrecode/design/css'
import { ReviewMessage } from './pull-request-review-message.ts'
import { isTaskRunning, taskOf } from './pull-request-review-state.ts'
import { reviewerTaskKey } from './review-task-keys.ts'
import type { PullRequestReviewState } from './pull-request-review-state.ts'
import { reviewing } from './review-context.ts'
import type { ReviewH } from './review-context.ts'
import { TaskProblem } from './review-field-view.ts'

const REVIEWER_SEARCH_MAX_LENGTH = 100

const styles = {
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    maxHeight: '320px',
    margin: 0,
    padding: 0,
    overflowY: 'auto',
    listStyle: 'none',
    fontSize: 'sm',
  }),
  candidate: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  name: css.class({ flex: '1 1 0', minWidth: 0, color: 'fg-muted', overflowWrap: 'anywhere' }),
}

const CandidateRow = (h: ReviewH, candidate: ReviewerCandidate, review: PullRequestReviewState) => {
  const { login, kind, isRequested } = candidate
  const task = taskOf(review, reviewerTaskKey(candidate))
  const running = isTaskRunning(task)
  return h.li
    .key(`${kind}:${login}`)
    .class(styles.candidate)
    .attr('data-pr-reviewer-candidate', login)
    .children(
      AuthorMark(h, { login, avatarUrl: '' }),
      h.span.class(styles.name).children(kind === 'team' ? 'Team' : (candidate.name ?? '')),
      h.button
        .attr('type', 'button')
        .class(isRequested ? buttonClasses.ghostSm : buttonClasses.secondarySm)
        .attr('aria-label', isRequested ? `Remove the review request to ${login}` : `Request a review from ${login}`)
        .attr('aria-busy', String(running))
        .disabled(running)
        .on('click', reviewing(ReviewMessage.ClickedSetReviewerRequested({ reviewer: { login, kind }, requested: !isRequested })))
        .children(isRequested ? 'Remove' : 'Request'),
      TaskProblem(h, task),
    )
}

export const ReviewerPickerDialog = (h: ReviewH, review: PullRequestReviewState) => {
  const { reviewerSearch } = review
  const { found } = reviewerSearch
  const close = reviewing(ReviewMessage.ClosedDialog())
  return Dialog(h, {
    key: 'pull-request-reviewers',
    props: { open: true, id: 'pull-request-reviewers' },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => close, Settled: () => undefined },
    view: kitDialog =>
      h.div.attr('data-pr-reviewer-picker', '').children(
        kitDialog.portal(h.dialog)?.children(
          kitDialog.backdrop(h.div.class(dialogClasses.backdrop)),
          kitDialog.viewport(h.div.class(dialogClasses.layer)).children(
            kitDialog.popup(h.div.class(dialogClasses.sheet)).children(
              h.div
                .class(dialogClasses.head)
                .children(kitDialog.title(h.h2.class(dialogClasses.title)).children('Choose reviewers'), closeButton(h, { onPress: close })),
              kitDialog.initialFocus(
                h.input
                  .class(panelClasses.input)
                  .attr('type', 'search')
                  .attr('aria-label', 'Search people and teams')
                  .attr('placeholder', 'Search people and teams')
                  .attr('maxlength', String(REVIEWER_SEARCH_MAX_LENGTH))
                  .value(reviewerSearch.query)
                  .on('input', ({ value }) => reviewing(ReviewMessage.TypedReviewerSearch({ query: value }))),
              ),
              reviewerSearch.problem !== null && PanelParts.error(h, { message: `The possible reviewers could not be read: ${reviewerSearch.problem}` }),
              found === null &&
                reviewerSearch.searching &&
                PanelParts.loading(h, { label: 'Loading the possible reviewers', rows: 4, marker: 'data-pr-reviewers-loading' }),
              found !== null &&
                (found.candidates.length === 0
                  ? h.p.class(panelClasses.note).children('Nobody matches.')
                  : h.ul
                      .class(styles.list)
                      .attr('aria-label', 'Possible reviewers')
                      .attr('aria-busy', String(reviewerSearch.searching))
                      .children(found.candidates.map(candidate => CandidateRow(h, candidate, review)))),
              found?.truncated === true && h.p.class(panelClasses.note).children('More people match: narrow the search.'),
            ),
          ),
        ),
      ),
  })
}
