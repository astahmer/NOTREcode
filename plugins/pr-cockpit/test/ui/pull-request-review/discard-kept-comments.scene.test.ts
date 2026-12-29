import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import { makePullRequestActivity, makePullRequestDetail, makePullRequestFile, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import type { KeptComment, ReviewDrafts, ReviewField } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'

const target = makePullRequestTarget(7)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const patch = '@@ -0,0 +1,4 @@\n+one\n+two\n+three\n+four'
const file = makePullRequestFile({ patch })
const anchor = (line: number) => ({ path: file.path, start: null, end: { side: 'new' as const, line } })
const quoteFor = (line: number) => quotedLinesAt(parseUnifiedPatch(patch), anchor(line)) ?? { before: null, lines: [''], after: null }
const keptAt = (line: number, body: string): KeptComment => ({ anchor: anchor(line), quote: quoteFor(line), body })
const comments = [keptAt(1, 'One?'), keptAt(2, 'Two?'), keptAt(3, 'Three?'), keptAt(4, 'Four?')]
const lineField = (comment: KeptComment): ReviewField => ({ _tag: 'Line', anchor: comment.anchor, quote: comment.quote })
const summary: ReviewField = { _tag: 'Summary' }
const drafts: ReviewDrafts = {
  ...noReviewDrafts,
  comments,
  texts: [
    { field: summary, text: 'Looks nearly ready.' },
    { field: lineField(keptAt(5, '')), text: 'A new comment in progress.' },
    { field: { _tag: 'Line', anchor: anchor(4), quote: quoteFor(4) }, text: 'Four, edited?' },
  ],
}

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const hiddenRole = (role: 'button' | 'textbox' | 'heading', name: string | RegExp) => HtmlLocator.role(role, { name, hidden: true })
const inSubmitDialog = (role: 'button' | 'textbox' | 'heading', name: string | RegExp) =>
  Locator.inside(Locator.attr('data-pr-submit-review'), hiddenRole(role, name))
const inDiscard = (role: 'button' | 'heading', name: string | RegExp) => Locator.inside(Locator.attr('data-pr-discard-comments'), hiddenRole(role, name))
const filesRead = () => {
  const output: PullRequestFilesOutput = {
    _tag: 'Found',
    files: { headSha: detail.headSha, files: [file], truncated: false },
    fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
  }
  return PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output })
}

const sceneAtFiles = (draftsToUse: ReviewDrafts = drafts) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    const read = settleDetailReads(s, { detail: makeFoundDetailPage(detail), linkedThreads: [], activity: makePullRequestActivity(), drafts: draftsToUse })
    const files = settleActivityRead(read.click(button(/^Files changed/u)), makePullRequestActivity())
      .resolve(ReadPullRequestFiles, filesRead())
      .resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
    const viewed = files.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
    return viewed === undefined
      ? files
      : files.resolve(
          ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 1, afterWrite: 0 }),
          PullRequestDetailPanelMessage.GotViewedFilesMessage({
            message: ViewedFilesMessage.LoadedViewedFiles({
              pullRequest: target,
              readSeq: 1,
              afterWrite: 0,
              output: {
                _tag: 'Found',
                viewedFiles: { headSha: detail.headSha, states: {}, truncated: false },
                fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
              },
            }),
          }),
        )
  })

const submitWindow = () => Effect.map(sceneAtFiles(), s => s.click(button('Submit review (4)')))

describe('discard all pending review comments', () => {
  it.effect('asks from the submit review window with the count, offering Cancel first and the count on Discard', () =>
    Effect.gen(function* () {
      const s = yield* submitWindow()
      s.expect(inSubmitDialog('heading', '4 comments in this review')).toExist()
      s.expect(Locator.attr('data-pr-unfinished-comments', '1')).toExist()
      s.click(inSubmitDialog('button', 'Discard all'))
      s.expect(Locator.attr('data-pr-discard-comments')).toExist()
      s.expect(inDiscard('heading', 'Discard 4 comments?')).toExist()
      s.expect(Locator.text('They have not been sent and cannot be brought back. Your review summary and unfinished comments stay.', { exact: true })).toExist()
      s.expect(inDiscard('button', 'Cancel')).toHaveAttribute('autofocus', '')
      s.expect(inDiscard('button', 'Discard 4 comments')).toExist()
      s.expect(HtmlLocator.role('alertdialog', { hidden: true })).toExist()
    }),
  )

  it.effect('keeps the submit review window open on Cancel and Escape, with every comment still there', () =>
    Effect.gen(function* () {
      const cancelled = yield* submitWindow()
      cancelled.click(inSubmitDialog('button', 'Discard all')).click(inDiscard('button', 'Cancel'))
      cancelled.expect(Locator.attr('data-pr-discard-comments')).toBeAbsent()
      cancelled.expect(Locator.attr('data-pr-submit-review')).toExist()
      cancelled.expect(inSubmitDialog('button', 'Discard all')).toExist()
      cancelled.expect(inSubmitDialog('button', 'Remove the comment on src/queue.ts, line 1')).toExist()

      const escaped = yield* submitWindow()
      escaped
        .click(inSubmitDialog('button', 'Discard all'))
        .childEmit(Dialog, 'pull-request-discard-comments', DialogEvents.RequestedClose({ reason: 'escape-key' }))
      escaped.expect(Locator.attr('data-pr-discard-comments')).toBeAbsent()
      escaped.expect(Locator.attr('data-pr-submit-review')).toExist()
      escaped.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Looks nearly ready.')
    }),
  )

  it.effect('removes the counted comments on confirm and keeps the summary, unfinished text and edited kept comment text', () =>
    Effect.gen(function* () {
      const s = yield* submitWindow()
      s.click(inSubmitDialog('button', 'Discard all')).click(inDiscard('button', 'Discard 4 comments'))
      s.expect(Locator.attr('data-pr-discard-comments')).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-review')).toExist()
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Looks nearly ready.')
      s.expect(Locator.attr('data-pr-unfinished-comments', '2')).toExist()
      s.expect(inSubmitDialog('button', 'Remove the comment on src/queue.ts, line 1')).toBeAbsent()
      s.expect(inSubmitDialog('heading', /comments in this review/u)).toBeAbsent()
    }),
  )

  it.effect('offers no Discard all for one comment', () =>
    Effect.gen(function* () {
      const first = comments[0]
      if (first === undefined) {
        throw new Error('fixture comment missing')
      }
      const one: ReviewDrafts = { ...noReviewDrafts, comments: [first] }
      const files = (yield* sceneAtFiles(one)).click(button('Submit review (1)'))
      files.expect(inSubmitDialog('button', 'Remove the comment on src/queue.ts, line 1')).toExist()
      files.expect(inSubmitDialog('button', 'Discard all')).toBeAbsent()
    }),
  )
})
