import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PullRequestDetailPanel, ReadPullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { FindWritingCompletion, WaitWritingCompletion } from '../../../src/ui/pull-request-review/writing-completion-commands.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { writingModeOf } from '../../../src/ui/pull-request-review/writing-state.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const otherDetail = makePullRequestDetail({ number: 8, title: 'Another pull request' })

const story = () =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), linkedThreads: [] })
  })

describe('writing fields on a moving panel', () => {
  it.effect('forgets every writing mode when another pull request is shown, and keeps them when the same one is shown again', () =>
    Effect.gen(function* () {
      const s = yield* story()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.SelectedWritingMode({ field: { _tag: 'Comment' }, mode: 'preview', focusTextarea: false }),
        }),
      )
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.SelectedWritingMode({ field: { _tag: 'Summary' }, mode: 'preview', focusTextarea: false }),
        }),
      )
      expect(writingModeOf(s.model.review.writing, 'comment')).toBe('preview')
      expect(writingModeOf(s.model.review.writing, 'summary')).toBe('preview')

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      expect(writingModeOf(s.model.review.writing, 'comment')).toBe('preview')
      expect(writingModeOf(s.model.review.writing, 'summary')).toBe('preview')
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), linkedThreads: [] })

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.target?.number).toBe(8)
      expect(s.model.review.writing).toEqual({})
      settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), linkedThreads: [] })
    }),
  )

  it.effect('keeps request ids unique across pull requests so one repository’s answers never serve another', () =>
    Effect.gen(function* () {
      const s = yield* story()
      const firstRequest = { id: 1, kind: 'mention' as const, query: 'gr' }
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.TypedText({ field: { _tag: 'Comment' }, text: '@gr', localPeople: [] }),
        }),
      )
      s.expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request: firstRequest }))
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: firstRequest })))
      s.resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: 'comment',
            request: firstRequest,
            completion: { _tag: 'Mention', candidates: [{ login: 'grace', name: null }], truncated: false },
          }),
        ),
      )

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), linkedThreads: [] })
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.WritingCompletionFound({
            fieldKey: 'comment',
            request: firstRequest,
            completion: { _tag: 'Mention', candidates: [{ login: 'old-repository', name: null }], truncated: false },
          }),
        }),
      )
      expect(s.model.review.writing).toEqual({})

      const secondRequest = { id: 2, kind: 'mention' as const, query: 'gr' }
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.TypedText({ field: { _tag: 'Comment' }, text: '@gr', localPeople: [] }),
        }),
      )
      s.expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request: secondRequest }))
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: secondRequest })))
      s.resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: 'comment',
            request: secondRequest,
            completion: { _tag: 'Mention', candidates: [{ login: 'new-repository', name: null }], truncated: false },
          }),
        ),
      )
      expect(s.model.review.writing.comment?.answers).toEqual([
        { _tag: 'Mention', query: 'gr', candidates: [{ login: 'new-repository', name: null }], truncated: false },
      ])
    }),
  )
})
