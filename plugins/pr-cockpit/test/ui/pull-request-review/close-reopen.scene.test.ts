import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import type { ForgeCapabilities } from '../../../src/domain/forge-capabilities.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { makePullRequestActivity, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestPanelParams,
  ReadPullRequestDetail,
  RunPullRequestAction,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PullRequestDetailUnreadable } from '../../../src/ui/queries/get-pull-request-detail.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import type { PullRequestReviewWrite } from '../../../src/domain/pull-request-review.ts'
import type { ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'

const target = makePullRequestTarget(7)
const detailTimer = `pull-request-detail-timer:${JSON.stringify(pullRequestTargetKey(target))}`
const openDetail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const closedDetail: PullRequestDetail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  state: 'closed',
  closedAt: '2026-12-24T15:00:00Z',
})
const mergedDetail: PullRequestDetail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  state: 'merged',
  mergedAt: '2026-12-24T15:00:00Z',
  closedAt: '2026-12-24T15:00:00Z',
})
const close = PullRequestAction.cases.close.make({})
const reopen = PullRequestAction.cases.reopen.make({})
const ready = PullRequestAction.cases.ready.make({})
const commentsForbidden = makePullRequestActivity({ permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false } })

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const textbox = (name: string) => HtmlLocator.role('textbox', { name })
const commentBox = textbox('Comment on the pull request')
const failure = Locator.attr('data-pr-close-reopen-failure')
const commentTab = (name: string) => Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), HtmlLocator.role('tab', { name }))

const sceneOf = (
  options: {
    readonly detail?: PullRequestDetail
    readonly activity?: PullRequestActivity
    readonly capabilities?: ForgeCapabilities
    readonly drafts?: ReviewDrafts
  } = {},
) =>
  Effect.gen(function* () {
    const detail = options.detail ?? openDetail
    const activity = options.activity ?? makePullRequestActivity()
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    const read = settleDetailReads(s, {
      detail: makeFoundDetailPage(detail, undefined, options.capabilities),
      activity,
      linkedThreads: [],
      ...(options.drafts === undefined ? null : { drafts: options.drafts }),
    })
    return settleActivityRead(read.click(button('Discussion')), activity)
  })

const accepted = (write: PullRequestReviewWrite) => reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
const commentWrite = (body: string) => ({ _tag: 'Comment', body }) as const

const settleAction = (
  s: Effect.Success<ReturnType<typeof sceneOf>>,
  action: 'close' | 'reopen',
  output: Parameters<typeof PullRequestDetailPanelMessage.SucceededRunPullRequestAction>[0]['output'],
  detail: PullRequestDetail,
) =>
  settleDetailReads(
    s.resolve(
      RunPullRequestAction,
      PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: PullRequestAction.cases[action].make({}), output }),
    ),
    {
      detail: makeFoundDetailPage(detail),
      linkedThreads: [],
    },
  )

describe('close or reopen from the conversation composer', () => {
  it.effect('offers Close pull request, becomes Close with comment when typing, sends the comment first then closes', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.expect(button('Close pull request')).toExist()
      s.expect(button('Close with comment')).toBeAbsent()
      s.type(commentBox, 'Ship it.')
      s.expect(button('Close with comment')).toExist()
      s.click(button('Close with comment')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite('Ship it.') }))
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      s.expect(button('Closing…')).toExist()
      s.expect(button('Closing…')).toHaveAttribute('disabled', '')
      s.expect(button('Comment')).toHaveAttribute('disabled', '')
      s.resolve(WritePullRequestReview, accepted(commentWrite('Ship it.')))
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(1)
      s.expect(button('Closing…')).toHaveAttribute('disabled', '')
      s.expect(commentBox).toHaveValue('')
      settleAction(s, 'close', { _tag: 'Done' }, closedDetail).expect(button('Reopen pull request')).toExist()
      s.expect(button('Closing…')).toBeAbsent()
    }),
  )

  it.effect('closes alone without a comment and reopens with a comment after it is accepted', () =>
    Effect.gen(function* () {
      const closed = yield* sceneOf({ detail: closedDetail })
      closed.expect(button('Reopen pull request')).toExist()
      closed.type(commentBox, 'It was closed by mistake.')
      closed
        .click(button('Reopen with comment'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite('It was closed by mistake.') }))
      closed.expect(button('Reopening…')).toExist()
      closed.resolve(WritePullRequestReview, accepted(commentWrite('It was closed by mistake.')))
      expect(closed.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(1)
      settleAction(closed, 'reopen', { _tag: 'Done' }, openDetail).expect(button('Close pull request')).toExist()

      const open = yield* sceneOf()
      open.click(button('Close pull request')).expectExact(RunPullRequestAction.make({ pullRequest: target, action: close }))
      open.expect(button('Closing…')).toHaveAttribute('disabled', '')
      settleAction(open, 'close', { _tag: 'Done' }, closedDetail).expect(button('Reopen pull request')).toExist()

      const reopened = yield* sceneOf({ detail: closedDetail })
      reopened.click(button('Reopen pull request')).expectExact(RunPullRequestAction.make({ pullRequest: target, action: reopen }))
      reopened.expect(button('Reopening…')).toHaveAttribute('disabled', '')
      settleAction(reopened, 'reopen', { _tag: 'Done' }, openDetail)
    }),
  )

  it.effect('shows the exact failure sentence after a posted comment and retries only closing', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.type(commentBox, 'Ship it.')
        .click(button('Close with comment'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite('Ship it.') }))
      s.resolve(WritePullRequestReview, accepted(commentWrite('Ship it.')))
      const failed = settleAction(s, 'close', { _tag: 'Blocked', message: 'The pull request is locked.' }, openDetail)
      failed.expect(Locator.text('Your comment was posted, but the pull request could not be closed: The pull request is locked.', { exact: true })).toExist()
      failed.expect(failure).toHaveAttribute('data-pr-close-reopen-failure', 'close')
      failed.expect(commentBox).toHaveValue('')
      failed.expect(button('Close pull request')).toExist()
      failed.click(button('Close pull request'))
      expect(failed.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(1)
      expect(failed.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      failed.expect(button('Closing…')).toHaveAttribute('disabled', '')
      settleAction(failed, 'close', { _tag: 'Done' }, closedDetail).expect(failure).toBeAbsent().expect(button('Reopen pull request')).toExist()
    }),
  )

  it.effect('closes nothing and shows the maybe-sent notice when the comment was not confirmed, and pressing again sends nothing twice', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.type(commentBox, 'Ship it.')
        .click(button('Close with comment'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite('Ship it.') }))
      s.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({
            pullRequest: target,
            write: commentWrite('Ship it.'),
            output: { _tag: 'Unconfirmed', message: 'GitHub timed out' },
          }),
        ),
      )
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      s.expect(Locator.attr('data-pr-maybe-sent', 'comment')).toExist()
      s.expect(commentBox).toHaveValue('Ship it.')
      s.expect(button('Close with comment')).toHaveAttribute('disabled', '')
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
    }),
  )

  it.effect('offers no button without the right or on a merged pull request, and only the no-comment button when comment is not allowed', () =>
    Effect.gen(function* () {
      const noRight = yield* sceneOf({
        detail: makePullRequestDetail({
          number: 7,
          title: 'Add the merge queue',
          merge: { ...openDetail.merge, viewerPermissions: ['merge', 'ready'] },
        }),
      })
      noRight.expect(button('Close pull request')).toBeAbsent()
      const noCapability = yield* sceneOf({ capabilities: { actions: ['merge', 'ready'], mergeMethods: ['squash'] } })
      noCapability.expect(button('Close pull request')).toBeAbsent()
      const merged = yield* sceneOf({ detail: mergedDetail })
      merged.expect(button('Close pull request')).toBeAbsent()
      merged.expect(button('Reopen pull request')).toBeAbsent()
      const closedNoReopen = yield* sceneOf({
        detail: makePullRequestDetail({
          number: 7,
          title: 'Add the merge queue',
          state: 'closed',
          closedAt: '2026-12-24T15:00:00Z',
          merge: { ...closedDetail.merge, viewerPermissions: ['close'] },
        }),
      })
      closedNoReopen.expect(button('Reopen pull request')).toBeAbsent()

      const cannotComment = yield* sceneOf({
        detail: makePullRequestDetail({
          number: 7,
          title: 'Add the merge queue',
          merge: { ...openDetail.merge, viewerPermissions: ['close'] },
        }),
        activity: commentsForbidden,
      })
      cannotComment.expect(commentBox).toBeAbsent()
      cannotComment.expect(button('Close pull request')).toExist().click(button('Close pull request'))
      cannotComment.expectExact(RunPullRequestAction.make({ pullRequest: target, action: close }))
      settleAction(cannotComment, 'close', { _tag: 'Done' }, closedDetail)
    }),
  )

  it.effect('keeps Cmd/Ctrl+Enter on commenting only', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.type(commentBox, 'Just a comment.').keydown(commentBox, 'Enter', { meta: true })
      s.expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite('Just a comment.') }))
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      s.resolve(WritePullRequestReview, accepted(commentWrite('Just a comment.')))
      settleDetailReads(s, { detail: makeFoundDetailPage(openDetail), linkedThreads: [] })
    }),
  )

  it.effect('disables the close button while Ready for review is running', () =>
    Effect.gen(function* () {
      const draft = makePullRequestDetail({ number: 7, title: 'Add the merge queue', isDraft: true })
      const s = yield* sceneOf({ detail: draft })
      s.type(commentBox, 'Ship it.')
        .expect(button('Close with comment'))
        .toExist()
        .click(button('Ready for review'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: ready }))
        .expect(button('Close with comment'))
        .toHaveAttribute('disabled', '')
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: ready, output: { _tag: 'Done' } }),
      )
      settleDetailReads(s, { detail: makeFoundDetailPage({ ...draft, isDraft: false }), linkedThreads: [] })
    }),
  )

  it.effect('hides a close failure once a fresh read shows the pull request closed or merged, and keeps it while still offered', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Close pull request'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: close }))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action: close,
            output: { _tag: 'Blocked', message: 'The pull request is locked.' },
          }),
        )
      settleDetailReads(s, { detail: makeFoundDetailPage(openDetail), linkedThreads: [] })
      s.expect(failure).toExist()
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(closedDetail) }))
      s.expect(failure).toBeAbsent().expect(button('Reopen pull request')).toExist()

      const merged = yield* sceneOf()
      merged.click(button('Close pull request')).resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: close,
          output: { _tag: 'Blocked', message: 'The pull request is locked.' },
        }),
      )
      settleDetailReads(merged, { detail: makeFoundDetailPage(mergedDetail), linkedThreads: [] })
      merged.expect(failure).toBeAbsent()
      merged.expect(button('Close pull request')).toBeAbsent()
      merged.expect(button('Reopen pull request')).toBeAbsent()
    }),
  )

  it.effect('blocks both close buttons while a comment may have been sent, whatever the box holds', () =>
    Effect.gen(function* () {
      const unanswered = { _tag: 'Comment', body: 'Ship it.' } as const
      const empty = yield* sceneOf({ drafts: { ...noReviewDrafts, unanswered: [unanswered] } })
      empty.expect(Locator.attr('data-pr-maybe-sent', 'comment')).toExist()
      empty.expect(button('Close pull request')).toHaveAttribute('disabled', '')
      expect(empty.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)

      const withText = yield* sceneOf({
        drafts: { ...noReviewDrafts, texts: [{ field: { _tag: 'Comment' }, text: 'Ship it.' }], unanswered: [unanswered] },
      })
      withText.expect(Locator.attr('data-pr-maybe-sent', 'comment')).toExist()
      withText.expect(button('Close with comment')).toHaveAttribute('disabled', '')
    }),
  )

  it.effect('shows only the failure retry button while its retry is busy, though the box holds text', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.type(commentBox, 'Ship it.')
        .click(button('Close with comment'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite('Ship it.') }))
      s.resolve(WritePullRequestReview, accepted(commentWrite('Ship it.')))
      const failed = settleAction(s, 'close', { _tag: 'Blocked', message: 'The pull request is locked.' }, openDetail)
      failed.type(commentBox, 'Again.')
      failed.expect(Locator.attr('data-pr-close-reopen-retry', 'close')).toExist()
      failed.click(Locator.attr('data-pr-close-reopen-retry', 'close'))
      failed.expect(Locator.attr('data-pr-close-reopen-retry', 'close')).toHaveText('Closing…')
      failed.expect(Locator.attr('data-pr-close-reopen-retry', 'close')).toHaveAttribute('disabled', '')
      failed.expect(Locator.attr('data-pr-close-reopen', 'close')).toBeAbsent()
      settleAction(failed, 'close', { _tag: 'Done' }, closedDetail)
    }),
  )

  it.effect('keeps the close busy after Done until a failed detail read brings the button back', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Close pull request')).expectExact(RunPullRequestAction.make({ pullRequest: target, action: close }))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: close, output: { _tag: 'Done' } }),
      )
      s.expect(button('Closing…')).toExist()
      s.expect(button('Closing…')).toBeDisabled()
      settleDetailReads(s, { detail: new PullRequestDetailUnreadable({ message: 'away' }), linkedThreads: [] })
      s.expect(button('Closing…')).toBeAbsent()
      s.expect(button('Close pull request')).toExist()
      s.expect(button('Close pull request')).toBeDisabled(false)
    }),
  )

  it.effect('disables the close failure retry while a comment is being sent or may have been sent without posting the close comment', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      const retry = Locator.attr('data-pr-close-reopen-retry', 'close')
      s.click(button('Close pull request'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: close }))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.FailedRunPullRequestAction({ pullRequest: target, action: close, message: 'The request timed out.' }),
        )
      s.expect(retry).toExist().expect(retry).toBeDisabled(false)
      s.type(commentBox, 'Ship it.').keydown(commentBox, 'Enter', { meta: true })
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toHaveLength(1)
      s.expect(retry).toBeDisabled()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      s.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({
            pullRequest: target,
            write: commentWrite('Ship it.'),
            output: { _tag: 'Unconfirmed', message: 'GitHub timed out' },
          }),
        ),
      )
      s.expect(Locator.attr('data-pr-maybe-sent', 'comment')).toExist()
      s.expect(retry).toBeDisabled()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      settleDetailReads(s, { detail: makeFoundDetailPage(openDetail), linkedThreads: [] })
    }),
  )

  it.effect('keeps a close comment’s Preview tab while it fails, returns to Write when sent, and shows the close failure and retry after posting', () =>
    Effect.gen(function* () {
      const preview = Locator.attr('data-pr-writing-preview')

      const sent = yield* sceneOf()
      sent
        .type(commentBox, 'Ship it.')
        .click(commentTab('Preview'))
        .expect(commentTab('Preview'))
        .toHaveAttribute('aria-selected', 'true')
        .click(button('Close with comment'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite('Ship it.') }))
        .resolve(WritePullRequestReview, accepted(commentWrite('Ship it.')))
      sent.expect(commentTab('Write')).toHaveAttribute('aria-selected', 'true').expect(preview).toBeAbsent().expect(commentBox).toHaveValue('')
      settleAction(sent, 'close', { _tag: 'Done' }, closedDetail)

      const refused = yield* sceneOf()
      refused
        .type(commentBox, 'Ship it.')
        .click(commentTab('Preview'))
        .click(button('Close with comment'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite('Ship it.') }))
        .resolve(
          WritePullRequestReview,
          reviewing(
            ReviewMessage.SucceededWriteReview({
              pullRequest: target,
              write: commentWrite('Ship it.'),
              output: { _tag: 'Blocked', message: 'The review is locked.' },
            }),
          ),
        )
      refused.expect(commentTab('Preview')).toHaveAttribute('aria-selected', 'true').expect(preview).toHaveText('Ship it.')
      expect(refused.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)

      const failed = yield* sceneOf()
      failed
        .type(commentBox, 'Ship it.')
        .click(commentTab('Preview'))
        .click(button('Close with comment'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite('Ship it.') }))
        .resolve(WritePullRequestReview, accepted(commentWrite('Ship it.')))
      failed.expect(commentTab('Write')).toHaveAttribute('aria-selected', 'true').expect(commentBox).toHaveValue('')
      settleAction(failed, 'close', { _tag: 'Blocked', message: 'The pull request is locked.' }, openDetail)
      failed
        .expect(commentTab('Write'))
        .toHaveAttribute('aria-selected', 'true')
        .expect(commentBox)
        .toHaveValue('')
        .expect(Locator.text('Your comment was posted, but the pull request could not be closed: The pull request is locked.', { exact: true }))
        .toExist()
        .expect(failure)
        .toHaveAttribute('data-pr-close-reopen-failure', 'close')
        .expect(Locator.attr('data-pr-close-reopen-retry', 'close'))
        .toExist()
    }),
  )
})
