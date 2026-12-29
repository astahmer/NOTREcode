import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Subscription } from '@effect/ui'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Schema } from 'effect'
import { vi } from 'vitest'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import type { PullRequestReviewWrite, ReviewSubmission } from '../../../src/domain/pull-request-review.ts'
import { PullRequestTarget, pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
  makeSubmittedReview,
} from '../../support/pull-request-fixtures.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { PullRequestActivityUnreadable } from '../../../src/ui/queries/get-pull-request-activity.ts'
import { PullRequestFilesUnreadable } from '../../../src/ui/queries/get-pull-request-files.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import { handoffButtonStyle } from '../../../src/ui/pull-request-handoff/handoff-button-style.ts'
import {
  makeDetailOutcomePage,
  makeFoundActivityPage,
  makeFoundChecksPage,
  makeFoundDetailPage,
  settleActivityRead,
  settleDetailReads,
} from '../../support/ui/pull-request-detail-pages.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { keepReviewDrafts, readReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-storage.ts'
import type { KeptComment, ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { FocusQuickApprovalIfFree } from '../../../src/ui/pull-request-review/focus-quick-approval.ts'
import {
  APPROVAL_DOES_NOT_COUNT_TEXT,
  QUICK_APPROVAL_GUARD_SUBSCRIPTION,
  quickApprovalBlockText,
  quickApprovalCommitText,
} from '../../../src/ui/pull-request-review/quick-approval.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const target = makePullRequestTarget(7)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const thirdHead = `c0ffee${'0'.repeat(34)}`

const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: FIXTURE_HEAD_SHA })
const pushedDetail = { ...detail, headSha: pushedHead }

const approvalWrite = (commit = FIXTURE_HEAD_SHA): ReviewSubmission => ({
  _tag: 'SubmitReview',
  verdict: 'approve',
  body: '',
  comments: [],
  expectedHeadSha: commit,
})
const approvalWithText = (body = 'Ship it.'): ReviewSubmission => ({ ...approvalWrite(), body })
const draftsWithApproval = (write: ReviewSubmission): ReviewDrafts => ({
  comments: [],
  texts: [{ field: { _tag: 'Summary' }, text: write.body }],
  closedTexts: [],
  unanswered: [write],
})
const anchor = { path: 'src/queue.ts', start: null, end: { side: 'new' as const, line: 2 } }
const quote = quotedLinesAt(parseUnifiedPatch(makePullRequestFile().patch ?? ''), anchor) ?? { before: null, lines: [], after: null }
const keptComment: KeptComment = { anchor, quote, body: 'Why open?' }
const lineField = { _tag: 'Line', anchor, quote } as const
const focused = [HtmlCommand.Focus, { found: true }] as const
const quickFocused = [FocusQuickApprovalIfFree, { found: true, focused: true }] as const

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const quick = (state: string) => Locator.attr('data-pr-quick-approval', state)
const status = Locator.attr('data-pr-quick-approval-status')
const block = (tag: string) => Locator.attr('data-pr-quick-approval-block', tag)
const advisory = Locator.attr('data-pr-approval-advisory')
const maybeSent = Locator.attr('data-pr-maybe-sent', 'summary')

const guardKey = (commit = FIXTURE_HEAD_SHA) => Subscription.keyOf(QUICK_APPROVAL_GUARD_SUBSCRIPTION, [pullRequestTargetKey(target), commit])

const expiredKey = (commit = FIXTURE_HEAD_SHA) => Subscription.keyOf('quick-approval-expired', [pullRequestTargetKey(target), commit])
const detailTimer = `pull-request-detail-timer:${JSON.stringify(pullRequestTargetKey(target))}`
const draftsChanges = `review-drafts-changes:${JSON.stringify(pullRequestTargetKey(target))}`
const problem = Locator.attr('data-pr-review-problem', 'summary')
const forgeFailure = { _tag: 'ForgeRequestFailed' as const, host: target.host, forgeName: 'GitHub', message: 'answered 502' }
const readAgainText = 'The pull request could not be read again: GitHub could not be read: answered 502'
const refusalLoadedText = 'This review was not sent: new commits arrived while it was being sent. They are loaded now: read them, then submit again.'

interface SceneOptions {
  readonly detail?: PullRequestDetail
  readonly activity?: PullRequestActivity
  readonly drafts?: ReviewDrafts
  readonly setAsideAs?: string | null
}

const activityFor = (shown: PullRequestDetail, activity?: PullRequestActivity) => activity ?? makePullRequestActivity({ headSha: shown.headSha })

const sceneOf = (options: SceneOptions = {}) =>
  Effect.gen(function* () {
    const shown = options.detail ?? detail
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(shown),
      activity: activityFor(shown, options.activity),
      ...(options.drafts === undefined ? null : { drafts: options.drafts }),
      ...(options.setAsideAs === undefined ? null : { setAsideAs: options.setAsideAs }),
    })
  })

const conversationOf = (options: SceneOptions = {}) =>
  Effect.gen(function* () {
    const shown = options.detail ?? detail
    const activity = activityFor(shown, options.activity)
    const s = yield* sceneOf(options)

    s.click(button('Discussion'))
    return settleActivityRead(s, activity)
  })

const ReadArgs = Schema.Struct({ pullRequest: PullRequestTarget, readSeq: Schema.Int, afterWrite: Schema.Int })

const settleFilesRead = (
  s: Effect.Success<ReturnType<typeof sceneOf>>,
  files: ReadonlyArray<PullRequestFile> = [makePullRequestFile()],
  headSha = FIXTURE_HEAD_SHA,
) => {
  const read = s
    .resolve(
      ReadPullRequestFiles,
      PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
        output: { _tag: 'Found', files: { headSha, files, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
      }),
    )
    .resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
  const entry = read.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (entry === undefined) {
    return read
  }
  const args = Schema.decodeUnknownSync(ReadArgs)(entry.command.args)
  return read.resolve(
    ReadPullRequestViewedFiles.make(args),
    PullRequestDetailPanelMessage.GotViewedFilesMessage({
      message: ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: args.pullRequest,
        readSeq: args.readSeq,
        afterWrite: args.afterWrite,
        output: {
          _tag: 'Found',
          viewedFiles: { headSha, states: {}, truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    }),
  )
}

const filesOf = (options: SceneOptions & { readonly files?: ReadonlyArray<PullRequestFile>; readonly filesHead?: string } = {}) =>
  Effect.gen(function* () {
    const shown = options.detail ?? detail
    const activity = activityFor(shown, options.activity)
    const s = yield* sceneOf(options)

    s.click(button(/^Files changed/u))
    settleActivityRead(s, activity)
    const read = settleFilesRead(s, options.files ?? [makePullRequestFile()], options.filesHead ?? shown.headSha)
    if (read.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestDetail')) {
      read.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(shown) }))
    }
    return read
  })

const inDialog = (marker: string, role: 'button' | 'textbox', name: string) =>
  Locator.inside(Locator.attr(marker), HtmlLocator.role(role, { name, hidden: true }))
const inSubmitDialog = (role: 'button' | 'textbox', name: string) => inDialog('data-pr-submit-review', role, name)
const submitForm = Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form'))
const textbox = (name: string) => HtmlLocator.role('textbox', { name })
const reviewWrite = (verdict: 'approve' | 'request-changes' | 'comment', body = ''): Extract<PullRequestReviewWrite, { readonly _tag: 'SubmitReview' }> => ({
  _tag: 'SubmitReview',
  verdict,
  body,
  comments: [],
  expectedHeadSha: FIXTURE_HEAD_SHA,
})
const submitWindow = (s: Effect.Success<ReturnType<typeof sceneOf>>, verdict: 'approve' | 'request-changes' | 'comment', summary = '') => {
  s.click(button('Submit review'))
  s.change(Locator.attr('value', verdict), { checked: true })
  if (summary !== '') {
    s.type(inDialog('data-pr-submit-review', 'textbox', 'Review summary'), summary)
  }
  return s.submit(submitForm)
}

const settleWindowReads = (
  s: Effect.Success<ReturnType<typeof sceneOf>>,
  activity: PullRequestActivity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }),
) => settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity }))

const settleDetailTimer = (s: Effect.Success<ReturnType<typeof sceneOf>>, page: ReturnType<typeof makeFoundDetailPage>) =>
  s
    .subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
    .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page }))

const detailChanged = (s: Effect.Success<ReturnType<typeof sceneOf>>, shown: PullRequestDetail, activity: PullRequestActivity, receivedAtMillis: number) => {
  settleDetailTimer(s, makeFoundDetailPage(shown, receivedAtMillis))
  if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')) {
    settleActivityRead(s, activity)
  }
  return s
}

const accepted = (write: PullRequestReviewWrite) => reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))

const classTokensOf = (s: Effect.Success<ReturnType<typeof sceneOf>>, locator: Locator.Locator) => {
  const [node] = s.all(locator)
  return (node?.attrs?.['class'] ?? '').split(/\s+/u).filter(token => token !== '')
}

const keepDrafts = (s: Effect.Success<ReturnType<typeof sceneOf>>) => s.current.subscriptions().find(key => key.startsWith('keep-review-drafts:')) ?? ''

describe('Pull request panel: quick approval', () => {
  it.effect('sends one approval on the second press from Conversation without a loaded diff, with no body or comments, to the detail commit', () =>
    Effect.gen(function* () {
      const s = yield* conversationOf()
      s.expect(button('Approve')).toExist()
      s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
      s.click(button('Approve')).expectNone()
      s.expect(button('Confirm approve?')).toExist()
      s.expect(button('Confirm approve?')).toHaveAttribute('aria-disabled', 'false')
      s.expect(button('Confirm approve?')).toHaveAttribute('disabled', false)
      s.expect(status).toHaveAttribute('role', 'status')
      s.expect(status).toHaveText(quickApprovalCommitText(FIXTURE_HEAD_SHA))
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
        .expect(quick('sending'))
        .toHaveText('Approving…')
      s.expect(quick('sending')).toHaveAttribute('aria-disabled', 'true')
      s.expect(quick('sending')).toHaveAttribute('aria-busy', 'true')
      s.expect(quick('sending')).toHaveAttribute('disabled', false)
      s.expect(status).toHaveAttribute('role', 'status')
      s.resolve(WritePullRequestReview, accepted(approvalWrite()))
        .resolve(...quickFocused)
        .expect(quick('approved'))
        .toHaveText('You approved')
      s.expect(quick('approved')).toHaveAttribute('role', 'status')
      s.expect(button('Approve')).toBeAbsent()
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }),
      })
        .expect(quick('approved'))
        .toHaveText('You approved')
        .expect(button(/^Approve/u))
        .toBeAbsent()
    }),
  )

  it.effect('shows Finish review instead of Approve for each started review, opens the window, and sends nothing', () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<{ readonly name: string; readonly drafts: ReviewDrafts }> = [
        { name: 'kept comment', drafts: { ...noReviewDrafts, comments: [keptComment] } },
        { name: 'summary', drafts: { ...noReviewDrafts, texts: [{ field: { _tag: 'Summary' }, text: 'Ship it.' }] } },
        { name: 'line comment', drafts: { ...noReviewDrafts, texts: [{ field: lineField, text: 'Why?' }] } },
      ]
      for (const { drafts } of cases) {
        const s = yield* conversationOf({ drafts })
        s.expect(button('Approve')).toBeAbsent()
        s.click(button('Finish review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
        s.expect(Locator.attr('data-pr-submit-review')).toExist()
        settleFilesRead(s)
      }
    }),
  )

  it.effect('shows Finish review when shown commits hold another commit than the detail', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'no diff' }) }),
      )
      settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
      settleActivityRead(s, makePullRequestActivity({ headSha: pushedHead }))
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'no diff' }) }),
      )
      s.click(inDialog('data-pr-submit-review', 'button', 'Cancel')).expectNone()
      s.expect(button('Finish review')).toExist()
      s.expect(button('Approve')).toBeAbsent()
      s.click(button('Finish review'))
        .expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
        .resolve(
          ReadPullRequestFiles,
          PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'no diff' }) }),
        )
    }),
  )

  it.effect('blocks approval while the diff loaded in Files changed is on another commit, naming both commits and sending nothing', () =>
    Effect.gen(function* () {
      const s = yield* filesOf({ detail: pushedDetail, activity: makePullRequestActivity({ headSha: pushedHead }), filesHead: FIXTURE_HEAD_SHA })
      s.expect(quick('blocked')).toHaveText('Approve')
      s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      s.expect(quick('blocked')).toHaveAttribute('disabled', false)
      s.expect(block('DiffOnOtherCommit')).toExist()
      s.expect(status).toHaveText(
        `The diff loaded here is on commit ${FIXTURE_HEAD_SHA.slice(0, 7)}, not on ${pushedHead.slice(0, 7)}: load the new commits before approving.`,
      )
      s.expect(status).toHaveAttribute('role', 'status')
      s.click(button('Approve')).expectNone()
      s.expect(quick('confirm')).toBeAbsent()
    }),
  )

  it.effect('blocks approval on new commits waiting or loading, an unknown commit, and a refresh being read again', () =>
    Effect.gen(function* () {
      const waiting = yield* sceneOf({ activity: makePullRequestActivity({ headSha: pushedHead }) })
      waiting
        .expect(quick('blocked'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(status)
        .toHaveText('New commits were pushed: load them before approving.')
      waiting.click(button('Approve')).expectNone()
      waiting.expect(button('Load new commits')).toExist()

      const loading = yield* sceneOf({ activity: makePullRequestActivity({ headSha: pushedHead }) })
      loading.click(button('Load new commits')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      loading
        .expect(quick('blocked'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(status)
        .toHaveText('New commits were pushed: load them before approving.')
      loading.expect(button('Loading new commits…')).toBeDisabled()
      loading.click(button('Approve'))
      expect(loading.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      loading.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(loading, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ headSha: pushedHead }),
      })

      const reading = yield* sceneOf()
      reading.click(button('Refresh')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      reading
        .expect(quick('blocked'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(status)
        .toHaveText('The pull request is being read again: approve once that read finishes.')
      reading.click(button('Approve'))
      reading.expect(button('Confirm approve?')).toBeAbsent()
      reading.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(reading, { detail: makeFoundDetailPage(detail) })
      reading.expect(button('Approve')).toExist()

      const unknown = yield* sceneOf({ detail: { ...detail, headSha: '' } })
      unknown
        .expect(quick('blocked'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(status)
        .toHaveText('The commit of this pull request is unknown: refresh it before approving.')
      unknown.click(button('Approve')).expectNone()
    }),
  )

  it.effect('keeps the confirmation cancelled when the commit changes or a block appears, even when it comes back', () =>
    Effect.gen(function* () {
      const s = yield* conversationOf()
      s.click(button('Approve')).expectNone()
      s.expect(button('Confirm approve?')).toExist()
      detailChanged(s, pushedDetail, makePullRequestActivity({ headSha: pushedHead }), PAGE_RECEIVED_AT + 1000)
      s.expect(button('Confirm approve?')).toBeAbsent()
      s.expect(button('Approve')).toExist()
      detailChanged(s, detail, makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }), PAGE_RECEIVED_AT + 2000)
      s.click(button('Approve')).expectNone()
      s.expect(button('Confirm approve?')).toExist()
      s.expect(quick('sending')).toBeAbsent()
    }),
  )

  it.effect('cancels the confirmation on Escape, blur, changing tab, opening a window, another panel settling a review, and three seconds', () =>
    Effect.gen(function* () {
      const escape = yield* sceneOf()
      escape.click(button('Approve')).expectNone()
      escape.fireDocument('keydown', { key: 'Escape' }).expectNone()
      escape.expect(button('Confirm approve?')).toBeAbsent().expect(button('Approve')).toExist()

      const blur = yield* sceneOf()
      blur.click(button('Approve')).expectNone()
      blur.blur(button('Confirm approve?')).expectNone()
      blur.expect(button('Confirm approve?')).toBeAbsent().expect(button('Approve')).toExist()

      const tab = yield* conversationOf()
      tab.click(button('Approve')).expectNone()
      tab.click(button('Summary')).expectNone()
      tab.expect(button('Confirm approve?')).toBeAbsent().expect(button('Approve')).toExist()

      const window = yield* sceneOf()
      window.click(button('Approve')).expectNone()
      window.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(window)
      window.click(inDialog('data-pr-submit-review', 'button', 'Cancel')).expectNone()
      window.expect(button('Confirm approve?')).toBeAbsent().expect(button('Approve')).toExist()

      const settled = yield* sceneOf()
      settled.click(button('Approve')).expectNone()
      const write = approvalWrite()
      settled.subscription(
        draftsChanges,
        reviewing(ReviewMessage.ChangedKeptDrafts({ change: { before: { ...noReviewDrafts, unanswered: [write] }, after: noReviewDrafts } })),
      )
      settled.expect(button('Confirm approve?')).toBeAbsent().expect(button('Approve')).toExist()

      const expired = yield* sceneOf()
      expired.click(button('Approve')).expectNone()
      expired.subscription(expiredKey(), reviewing(ReviewMessage.QuickApprovalExpired({ commit: FIXTURE_HEAD_SHA }))).expectNone()
      expired.expect(button('Confirm approve?')).toBeAbsent()
      expired.expect(button('Approve')).toExist()
      expired.expect(status).toBeAbsent()
    }),
  )

  it.effect('does not send when a double click ends on Confirm approve?, and never confirms on held Enter', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Approve')).expectNone()
      s.click(button('Confirm approve?')).expectNone()
      s.expect(button(/^Confirm approve\?$/u)).toExist()
      s.expect(quick('sending')).toBeAbsent()

      const held = yield* sceneOf()
      held.click(button('Approve')).expectNone()
      for (let repeat = 0; repeat < 4; repeat += 1) {
        held.keydown(button(repeat === 0 ? 'Confirm approve?' : 'Approve'), 'Enter', { repeat: true }).expectDefaultPrevented(true)
        held.expect(button('Confirm approve?')).toBeAbsent().expect(button('Approve')).toExist()
        held.expect(quick('sending')).toBeAbsent()
      }
    }),
  )

  it.effect('answers a refusal that names the commit already on the page without locking the button, and loads the new head when it moved', () =>
    Effect.gen(function* () {
      const same = yield* sceneOf()
      same.click(button('Approve')).expectNone()
      same.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      same.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      same.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: FIXTURE_HEAD_SHA } }),
        ),
      )
      same.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
      same
        .expect(HtmlLocator.role('alert'))
        .toHaveText('This review was not sent: new commits arrived while it was being sent. They are loaded now: read them, then submit again.')
      same.click(button('Discussion'))
      settleActivityRead(same)
      same
        .expect(HtmlLocator.role('alert'))
        .toHaveText('This review was not sent: new commits arrived while it was being sent. They are loaded now: read them, then submit again.')
      same.expect(HtmlLocator.role('alert')).toHaveCount(1)
      same.click(button(/^Files changed/u))
      settleFilesRead(settleActivityRead(same))
      same
        .expect(HtmlLocator.role('alert'))
        .toHaveText('This review was not sent: new commits arrived while it was being sent. They are loaded now: read them, then submit again.')
      same.expect(HtmlLocator.role('alert')).toHaveCount(1)

      const moved = yield* sceneOf()
      moved.click(button('Approve')).expectNone()
      moved.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      moved.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      moved.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      moved.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true').expect(status).toHaveText('New commits were pushed: load them before approving.')
      moved.click(button('Approve')).expectNone()
      moved.click(button('Load new commits')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      moved.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      moved.expect(button('Loading new commits…')).toExist()
      settleDetailReads(moved, {
        detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        activity: makePullRequestActivity({ headSha: pushedHead }),
      })
      moved.expect(button('Approve')).toExist()
      moved.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
      moved.expect(quick('confirm')).toBeAbsent()
      moved.click(button('Approve')).expectNone()
      moved.subscription(guardKey(pushedHead), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: pushedHead })))
      moved.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite(pushedHead) }))
      moved.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({
            pullRequest: target,
            write: approvalWrite(pushedHead),
            output: { _tag: 'Blocked', message: 'The review is locked.' },
          }),
        ),
      )
    }),
  )

  it.effect('says when loading the new commits failed, stays blocked, and offers to load them again', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
      expect(s.current.pending.map(entry => entry.command.name)).toEqual([
        'pr-cockpit/ReadPullRequestDetail',
        'pr-cockpit/ReadPullRequestChecks',
        'pr-cockpit/ReadPullRequestLinkedThreads',
        'pr-cockpit/ReadPullRequestActivity',
      ])
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) })
      s.expect(Locator.attr('data-pr-quick-approval-load-failure')).toHaveAttribute('role', 'alert')
      s.expect(Locator.attr('data-pr-quick-approval-load-failure')).toHaveText('The new commits could not be loaded: the connection dropped')
      s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      s.click(button('Load new commits')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) })
    }),
  )

  it.effect('shows the maybe-sent question and refuses to send before it is answered, in this panel and another one', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
        ),
      )
      s.expect(maybeSent).toExist()
      s.expect(maybeSent).toHaveText(/no answer has come back here/u)
      s.click(button('Approve')).expectNone()
      s.expect(quick('sending')).toBeAbsent()
      s.click(button('It is not there')).expectNone()
      s.expect(maybeSent).toBeAbsent()
      s.expect(button('Approve')).toExist()
      s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))

      const another = yield* sceneOf({ drafts: { ...noReviewDrafts, unanswered: [approvalWrite()] } })
      another.expect(maybeSent).toExist()
      another.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      another.click(button('Approve')).expectNone()
      another.click(button('It is not there')).expectNone()
      another.expect(maybeSent).toBeAbsent()
      another.expect(button('Approve')).toExist()
      another.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
      s.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Blocked', message: 'The review is locked.' } }),
        ),
      )
      s.expect(maybeSent).toBeAbsent()
    }),
  )

  it.effect('does not send when the maybe-sent question is answered with It is there', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
        ),
      )
      s.click(button('It is there'))
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      s.resolve(...quickFocused)
        .expect(quick('approved'))
        .toHaveText('You approved')
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }),
      })
        .expect(quick('approved'))
        .toHaveText('You approved')

      const anotherThere = yield* sceneOf({ drafts: { ...noReviewDrafts, unanswered: [approvalWrite()] } })
      anotherThere.click(button('It is there'))
      expect(anotherThere.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      anotherThere.resolve(...quickFocused)
      settleDetailReads(anotherThere, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }),
      })
        .expect(quick('approved'))
        .toHaveText('You approved')
    }),
  )

  it.effect('keeps a summary, kept comment, started line comment and verdict written after the second press when the approval is accepted', () =>
    Effect.gen(function* () {
      const s = yield* filesOf()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.click(button('Comment on line 2'))
        .resolve(...focused)
        .type(textbox('Comment on line 2'), 'Why open?')
        .click(button('Add to review'))
      s.click(button('Comment on line 1'))
        .resolve(...focused)
        .type(textbox('Comment on line 1'), 'Started here')
      s.click(button('Submitting…'))
      s.change(Locator.attr('value', 'request-changes'), { checked: true })
      s.type(inDialog('data-pr-submit-review', 'textbox', 'Review summary'), 'Keep this summary.')
      s.resolve(WritePullRequestReview, accepted(approvalWrite()))
      s.expect(inDialog('data-pr-submit-review', 'textbox', 'Review summary')).toHaveValue('Keep this summary.')
      s.expect(Locator.attr('value', 'request-changes')).toBeChecked(true)
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment'))).toHaveText(/Why open\?/u)
      s.expect(textbox('Comment on line 1')).toHaveValue('Started here')
      s.click(inDialog('data-pr-submit-review', 'button', 'Cancel'))
      s.expect(quick('approved')).toHaveText('You approved')
      s.expect(Locator.attr('data-pr-kept-comment')).toHaveText(/Why open\?/u)
      s.expect(textbox('Comment on line 1')).toHaveValue('Started here')
      settleWindowReads(s, makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }))
    }),
  )

  it.effect('shows You approved only on the newest commit, not after a new commit, request changes or dismissal, and still after a comment', () =>
    Effect.gen(function* () {
      const mine = (id: string, overrides: Parameters<typeof makeSubmittedReview>[0] = {}) =>
        makeSubmittedReview({ id, viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA, ...overrides })

      const approved = yield* sceneOf({ activity: makePullRequestActivity({ reviews: [mine('one')] }) })
      approved.expect(quick('approved')).toHaveText('You approved')
      approved.expect(button('Approve')).toBeAbsent()
      detailChanged(approved, pushedDetail, makePullRequestActivity({ headSha: pushedHead, reviews: [mine('one')] }), PAGE_RECEIVED_AT + 1000)
      approved.expect(quick('approved')).toBeAbsent()
      approved.expect(button('Approve')).toExist()

      const changed = yield* sceneOf({
        activity: makePullRequestActivity({
          reviews: [mine('one'), mine('two', { state: 'changes-requested', createdAt: '2026-12-13T12:00:00Z' })],
        }),
      })
      changed.expect(quick('approved')).toBeAbsent().expect(button('Approve')).toExist()

      const dismissed = yield* sceneOf({
        activity: makePullRequestActivity({
          reviews: [mine('one'), mine('two', { state: 'dismissed', createdAt: '2026-12-13T12:00:00Z' })],
        }),
      })
      dismissed.expect(quick('approved')).toBeAbsent().expect(button('Approve')).toExist()

      const commented = yield* sceneOf({
        activity: makePullRequestActivity({
          reviews: [mine('one'), mine('two', { state: 'commented', createdAt: '2026-12-13T12:00:00Z' })],
        }),
      })
      commented.expect(quick('approved')).toHaveText('You approved')

      const cut = yield* sceneOf({
        activity: makePullRequestActivity({
          truncated: true,
          reviews: [makeSubmittedReview({ id: 'theirs', viewerDidAuthor: false, commitSha: FIXTURE_HEAD_SHA })],
        }),
      })
      cut.expect(quick('approved')).toBeAbsent().expect(button('Approve')).toExist()

      const cutMine = yield* sceneOf({
        activity: makePullRequestActivity({ truncated: true, reviewsTruncated: false, reviews: [mine('one')] }),
      })
      cutMine.expect(quick('approved')).toHaveText('You approved')
      cutMine.expect(button('Approve')).toBeAbsent()

      const cutReviews = yield* sceneOf({
        activity: makePullRequestActivity({ truncated: true, reviewsTruncated: true, reviews: [mine('one')] }),
      })
      cutReviews.expect(quick('approved')).toBeAbsent().expect(button('Approve')).toExist()
    }),
  )

  it.effect('offers no quick approval on an own or closed pull request or without the right, and carries the advisory when approval does not count', () =>
    Effect.gen(function* () {
      const own = yield* sceneOf({
        activity: makePullRequestActivity({
          permissions: { comment: true, verdicts: ['comment'], requestReviewers: true, approvalCounts: true },
        }),
      })
      own.expect(button('Approve')).toBeAbsent().expect(quick('approved')).toBeAbsent()

      const closed = yield* sceneOf({ detail: { ...detail, state: 'closed' } })
      closed.expect(button('Approve')).toBeAbsent().expect(quick('approved')).toBeAbsent()

      const noRight = yield* sceneOf({
        activity: makePullRequestActivity({
          permissions: { comment: true, verdicts: [], requestReviewers: false, approvalCounts: true },
        }),
      })
      noRight.expect(button('Approve')).toBeAbsent().expect(quick('approved')).toBeAbsent()

      const advisoryButton = yield* sceneOf({
        activity: makePullRequestActivity({
          permissions: { comment: true, verdicts: ['comment', 'approve'], requestReviewers: false, approvalCounts: false },
        }),
      })
      advisoryButton.expect(button('Approve')).toExist()
      advisoryButton.expect(advisory).toHaveText(APPROVAL_DOES_NOT_COUNT_TEXT)

      const advisoryApproved = yield* sceneOf({
        activity: makePullRequestActivity({
          permissions: { comment: true, verdicts: ['comment', 'approve'], requestReviewers: false, approvalCounts: false },
          reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })],
        }),
      })
      advisoryApproved.expect(quick('approved')).toHaveText('You approved')
      advisoryApproved.expect(advisory).toHaveText(APPROVAL_DOES_NOT_COUNT_TEXT)
    }),
  )

  it.effect('keeps the button enabled and the confirmation through a background detail read, and cancels it when that read brings a new commit', () =>
    Effect.gen(function* () {
      const sending = yield* sceneOf()
      sending.click(button('Approve')).expectNone()
      sending.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      sending.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer()).expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
      sending.expect(button('Confirm approve?')).toExist()
      sending.expect(button('Confirm approve?')).toHaveAttribute('aria-disabled', 'false')
      sending.expect(quick('blocked')).toBeAbsent()
      sending.click(button('Confirm approve?'))
      expect(sending.current.pending.map(entry => entry.command.name).toSorted()).toEqual([
        'pr-cockpit/ReadPullRequestDetail',
        'pr-cockpit/WritePullRequestReview',
      ])
      expect(sending.current.pending.find(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')?.command.args).toEqual({
        pullRequest: target,
        write: approvalWrite(),
      })
      sending.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Blocked', message: 'The review is locked.' } }),
        ),
      )
      sending.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      sending.expect(button('Approve')).toExist()

      const moved = yield* sceneOf()
      moved.click(button('Approve')).expectNone()
      moved.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      moved.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer()).expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
      moved.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      moved.expect(button('Confirm approve?')).toBeAbsent()
      moved.expect(quick('blocked')).toBeAbsent()
      expect(moved.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      settleActivityRead(moved, makePullRequestActivity({ headSha: pushedHead }))
      moved.expect(button('Approve')).toExist()
    }),
  )

  it.effect('shows the accepted window verdict at once: approval, no You approved for request changes, comment unchanged', () =>
    Effect.gen(function* () {
      const approved = yield* filesOf()
      submitWindow(approved, 'approve').expectExact(WritePullRequestReview.make({ pullRequest: target, write: reviewWrite('approve') }))
      approved.resolve(WritePullRequestReview, accepted(reviewWrite('approve')))
      approved.expect(quick('approved')).toHaveText('You approved')
      approved.expect(button('Approve')).toBeAbsent()
      settleWindowReads(approved, makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }))
      approved.expect(quick('approved')).toHaveText('You approved')

      const oldApproval = makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] })
      const changed = yield* filesOf({ activity: oldApproval })
      changed.expect(quick('approved')).toHaveText('You approved')
      submitWindow(changed, 'request-changes', 'Must change.').expectExact(
        WritePullRequestReview.make({ pullRequest: target, write: reviewWrite('request-changes', 'Must change.') }),
      )
      changed.resolve(WritePullRequestReview, accepted(reviewWrite('request-changes', 'Must change.')))
      changed.expect(quick('approved')).toBeAbsent()
      changed.expect(button('Approve')).toExist()
      changed.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      changed.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      changed.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      settleFilesRead(changed)
      changed.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'not reachable' }),
        }),
      )
      changed.expect(quick('approved')).toBeAbsent()
      changed.expect(button('Approve')).toExist()

      const commented = yield* filesOf({ activity: oldApproval })
      commented.expect(quick('approved')).toHaveText('You approved')
      submitWindow(commented, 'comment', 'A note.').expectExact(WritePullRequestReview.make({ pullRequest: target, write: reviewWrite('comment', 'A note.') }))
      commented.resolve(WritePullRequestReview, accepted(reviewWrite('comment', 'A note.')))
      commented.expect(quick('approved')).toHaveText('You approved')
      settleWindowReads(commented, oldApproval)
      commented.expect(quick('approved')).toHaveText('You approved')
    }),
  )

  it.effect('replaces an activity read already running while the window is open, and stays blocked after closing until the new answer', () =>
    Effect.gen(function* () {
      const s = yield* filesOf({ drafts: { ...noReviewDrafts, unanswered: [approvalWrite()] } })
      s.click(button('Submit review')).expectNone()
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      settleFilesRead(s)
      const oldActivityRead = s.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')
      expect(oldActivityRead).toBeDefined()
      s.subscription(
        draftsChanges,
        reviewing(
          ReviewMessage.ChangedKeptDrafts({
            change: { before: { ...noReviewDrafts, unanswered: [approvalWrite()] }, after: noReviewDrafts },
          }),
        ),
      )
      const activityReads = s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')
      expect(activityReads).toHaveLength(1)
      expect(activityReads[0]).not.toBe(oldActivityRead)
      s.click(inDialog('data-pr-submit-review', 'button', 'Cancel'))
      s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      s.expect(status).toHaveText('An approval may already be on the forge: refresh the pull request to see whether it is there.')
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      settleFilesRead(s)
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: {
            answer: { _tag: 'Found', activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }), fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
            receivedAtMillis: PAGE_RECEIVED_AT,
          },
        }),
      )
      s.expect(quick('approved')).toBeAbsent()
      s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
    }),
  )

  it.effect('does not approve again after another panel settles an unanswered approval, waits for activity, and lets Refresh get out', () =>
    Effect.gen(function* () {
      const raced = yield* sceneOf()
      raced.click(button('Approve')).expectNone()
      raced.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      raced.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      raced.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
        ),
      )
      raced.click(button('Discussion')).expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      const oldActivityRead = raced.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')
      expect(oldActivityRead).toBeDefined()
      raced.subscription(
        draftsChanges,
        reviewing(
          ReviewMessage.ChangedKeptDrafts({
            change: { before: { ...noReviewDrafts, unanswered: [approvalWrite()] }, after: noReviewDrafts },
          }),
        ),
      )
      const activityReads = raced.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')
      expect(activityReads).toHaveLength(1)
      expect(activityReads[0]).not.toBe(oldActivityRead)
      raced.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      raced.expect(status).toHaveText('An approval may already be on the forge: refresh the pull request to see whether it is there.')
      expect(raced.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      raced.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'not reachable' }),
        }),
      )
      raced.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      raced.expect(status).toHaveText('An approval may already be on the forge: refresh the pull request to see whether it is there.')
      raced.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      raced.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      raced.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      raced.click(button('Refresh')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      raced.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(raced, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }),
      })
      raced.expect(quick('approved')).toHaveText('You approved')

      const notThere = yield* sceneOf()
      notThere.click(button('Approve')).expectNone()
      notThere.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      notThere.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      notThere.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
        ),
      )
      notThere.subscription(
        draftsChanges,
        reviewing(
          ReviewMessage.ChangedKeptDrafts({
            change: { before: { ...noReviewDrafts, unanswered: [approvalWrite()] }, after: noReviewDrafts },
          }),
        ),
      )
      notThere.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: {
            answer: { _tag: 'Found', activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }), fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
            receivedAtMillis: PAGE_RECEIVED_AT,
          },
        }),
      )
      notThere.expect(quick('approved')).toBeAbsent()
      notThere.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
      notThere.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      notThere.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      notThere.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
    }),
  )

  it.effect('settles a quick approval waiting for the lost re-read when Load more fails after interrupting it', () =>
    Effect.gen(function* () {
      const cut = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, truncated: true, commentsTruncated: true, commentsTotalCount: 1 })
      const s = yield* conversationOf({ activity: cut })
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
        ),
      )
      s.subscription(
        draftsChanges,
        reviewing(
          ReviewMessage.ChangedKeptDrafts({
            change: { before: { ...noReviewDrafts, unanswered: [approvalWrite()] }, after: noReviewDrafts },
          }),
        ),
      )
      s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))

      s.click(button('Load more')).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'rate limited' }),
          depth: 2,
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-pr-conversation-load-more'), HtmlLocator.role('alert'))).toHaveText(
        'More of the discussion could not be read: rate limited',
      )
      const held = s.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')
      expect(held?.command.args).toEqual({ pullRequest: target })
      s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')

      const approvedActivity = makePullRequestActivity({
        headSha: FIXTURE_HEAD_SHA,
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 2,
        reviews: [makeSubmittedReview({ id: 'mine', viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })],
      })
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(approvedActivity),
          depth: 1,
        }),
      )
      s.expect(quick('approved')).toHaveText('You approved')
    }),
  )

  it.effect('shows You approved at once for an unanswered approval answered here, focusing it through a detail answer before a failed activity read', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf({ drafts: { ...noReviewDrafts, unanswered: [approvalWrite()] } })
      s.expect(maybeSent).toExist()
      s.expect(button('It is there')).toExist()
      s.click(button('It is there'))
      s.expect(maybeSent).toBeAbsent()
      s.expect(quick('approved')).toHaveText('You approved')
      s.resolve(...quickFocused)
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      s.expect(quick('approved')).toHaveText('You approved')
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'not reachable' }),
        }),
      )
      s.expect(quick('approved')).toHaveText('You approved')
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
    }),
  )

  it.effect('shows the advisory on an approval that does not count and names the block in words', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf({
        activity: makePullRequestActivity({
          permissions: { comment: true, verdicts: ['comment', 'approve'], requestReviewers: false, approvalCounts: false },
        }),
      })
      s.expect(button('Approve')).toExist()
      s.expect(advisory).toHaveText(APPROVAL_DOES_NOT_COUNT_TEXT)
      expect(quickApprovalBlockText({ _tag: 'CommitUnknown' })).toBe('The commit of this pull request is unknown: refresh it before approving.')
    }),
  )

  it.effect('keeps the Found page and an armed confirmation when a background detail read answers ForgeRequestFailed', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.expect(button('Confirm approve?')).toExist()
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeDetailOutcomePage(forgeFailure) }))
      s.expect(button('Confirm approve?')).toExist()
      s.expect(button('Confirm approve?')).toHaveAttribute('aria-disabled', 'false')
      s.expect(quick('confirm')).toExist()
      s.expect(Locator.text(readAgainText, { exact: true })).toExist()
      expect(s.current.pending.map(entry => entry.command.name)).toEqual([])
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Blocked', message: 'The review is locked.' } }),
        ),
      )
    }),
  )

  it.effect('ends Load new commits when the detail read answers ForgeRequestFailed without a diff, keeps the block and loads on the next press', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeDetailOutcomePage(forgeFailure) }))
      s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      s.expect(status).toHaveText('New commits were pushed: load them before approving.')
      s.expect(Locator.attr('data-pr-quick-approval-load-failure')).toHaveText('The new commits could not be loaded: GitHub could not be read: answered 502')
      s.expect(Locator.text(readAgainText, { exact: true })).toExist()
      s.expect(button('Loading new commits…')).toBeAbsent()
      s.expect(button('Load new commits')).toExist()
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      settleActivityRead(s, makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }))

      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, {
        detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        activity: makePullRequestActivity({ headSha: pushedHead }),
      })
      s.expect(Locator.attr('data-pr-quick-approval-load-failure')).toBeAbsent()
      s.expect(Locator.text(readAgainText, { exact: true })).toBeAbsent()
      s.expect(quick('blocked')).toBeAbsent()
      s.expect(button('Approve')).toExist()
      s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
    }),
  )

  it.effect('keeps the diff and ends Load new commits when detail and files reads answer ForgeRequestFailed with Files changed open, then loads', () =>
    Effect.gen(function* () {
      const s = yield* filesOf()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      s.expect(button('Load new commits')).toExist()
      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeDetailOutcomePage(forgeFailure) }))
      s.expect(Locator.text(readAgainText, { exact: true })).toExist()
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: forgeFailure }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      settleActivityRead(s, makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }))
      s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      s.expect(Locator.attr('data-pr-quick-approval-load-failure')).toHaveText('The new commits could not be loaded: GitHub could not be read: answered 502')
      s.expect(Locator.text(readAgainText, { exact: true })).toExist()
      s.expect(Locator.text('The changed files could not be read again: GitHub could not be read: answered 502', { exact: true })).toExist()
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
      s.expect(button('Load new commits')).toExist()

      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, {
        detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        activity: makePullRequestActivity({ headSha: pushedHead }),
      })
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.expect(Locator.attr('data-pr-quick-approval-load-failure')).toBeAbsent()
      s.expect(Locator.text(readAgainText, { exact: true })).toBeAbsent()
      s.expect(Locator.text('The changed files could not be read again: GitHub could not be read: answered 502', { exact: true })).toBeAbsent()
      s.expect(quick('blocked')).toBeAbsent()
      s.expect(button('Approve')).toExist()
      s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
    }),
  )

  it.effect(
    'keeps the old detail and load offer when the read after a refused Summary approval fails, then shows the loaded sentence and sends on the new commit',
    () =>
      Effect.gen(function* () {
        const s = yield* sceneOf()
        s.click(button('Approve')).expectNone()
        s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
        s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
        s.resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
        )
        s.expect(problem).toHaveText('New commits were pushed since you read this diff.')
        s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
        s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeDetailOutcomePage(forgeFailure) }))
        s.expect(Locator.text(readAgainText, { exact: true })).toExist()
        s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
        s.expect(block('NewCommits')).toExist()
        s.expect(button('Load new commits')).toExist()
        s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
        s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
        settleActivityRead(s, makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }))

        settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 2000))
        settleActivityRead(s, makePullRequestActivity({ headSha: pushedHead }))
        s.expect(problem).toHaveText(refusalLoadedText)
        s.expect(quick('blocked')).toBeAbsent()
        s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
        s.click(button('Approve')).expectNone()
        s.subscription(guardKey(pushedHead), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: pushedHead })))
        s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite(pushedHead) }))
        s.resolve(
          WritePullRequestReview,
          reviewing(
            ReviewMessage.SucceededWriteReview({
              pullRequest: target,
              write: approvalWrite(pushedHead),
              output: { _tag: 'Blocked', message: 'The review is locked.' },
            }),
          ),
        )
      }),
  )

  it.effect(
    'settles a maybe-sent approval when activity shows it after the failure, and when it showed it before the failure, keeping drafts and moving no focus',
    () =>
      Effect.gen(function* () {
        const afterFailure = yield* sceneOf({ drafts: { ...noReviewDrafts, texts: [{ field: { _tag: 'Comment' }, text: 'Keep this note.' }] } })
        afterFailure.click(button('Approve')).expectNone()
        afterFailure.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
        afterFailure.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
        afterFailure.resolve(
          WritePullRequestReview,
          reviewing(
            ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
          ),
        )
        afterFailure.expect(maybeSent).toExist()
        afterFailure.expect(problem).toHaveText('GitHub timed out')
        afterFailure.click(button('Discussion'))
        settleActivityRead(afterFailure, makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }))
        afterFailure.expect(maybeSent).toBeAbsent()
        afterFailure.expect(problem).toBeAbsent()
        afterFailure.expect(quick('approved')).toHaveText('You approved')
        afterFailure.expect(textbox('Comment on the pull request')).toHaveValue('Keep this note.')
        expect(afterFailure.current.pending.some(entry => entry.command.name === 'pr-cockpit/FocusQuickApprovalIfFree')).toBe(false)

        const beforeFailure = yield* sceneOf()
        beforeFailure.click(button('Approve')).expectNone()
        beforeFailure.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
        beforeFailure.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
        beforeFailure.click(button('Discussion'))
        settleActivityRead(beforeFailure, makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }))
        beforeFailure.resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.FailedWriteReview({ pullRequest: target, write: approvalWrite(), message: 'The connection closed' })),
        )
        beforeFailure.expect(maybeSent).toBeAbsent()
        beforeFailure.expect(problem).toBeAbsent()
        beforeFailure.expect(quick('approved')).toHaveText('You approved')
        expect(beforeFailure.current.pending.some(entry => entry.command.name === 'pr-cockpit/FocusQuickApprovalIfFree')).toBe(false)
      }),
  )

  it.effect('removes a settled approval from kept drafts so a reload and another panel no longer ask', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const write = approvalWrite()
      const drafts: ReviewDrafts = {
        comments: [keptComment],
        texts: [{ field: { _tag: 'Comment' }, text: 'Keep this note.' }],
        closedTexts: [],
        unanswered: [write],
      }
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: drafts })
      const s = yield* sceneOf({ drafts })
      s.expect(maybeSent).toExist()
      const beforeKey = keepDrafts(s)
      s.click(button('Discussion'))
      settleActivityRead(s, makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }))
      s.expect(maybeSent).toBeAbsent()
      s.expect(quick('approved')).toHaveText('You approved')
      expect(keepDrafts(s)).not.toBe(beforeKey)
      const kept = yield* keepReviewDrafts(target, { before: drafts, after: { ...drafts, unanswered: [] } })
      s.subscription(keepDrafts(s), reviewing(ReviewMessage.SucceededKeepDrafts(kept)))
      expect((yield* readReviewDrafts(target)).drafts).toEqual({ ...drafts, unanswered: [] })
      const other = yield* sceneOf({ drafts })
      other.expect(maybeSent).toExist()
      other.subscription(draftsChanges, reviewing(ReviewMessage.ChangedKeptDrafts({ change: kept.change })))
      other.expect(maybeSent).toBeAbsent()
      settleDetailReads(other, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }),
      })
      const reloaded = yield* sceneOf({
        drafts: (yield* readReviewDrafts(target)).drafts,
        activity: makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] }),
      })
      reloaded.expect(maybeSent).toBeAbsent()
      reloaded.expect(quick('approved')).toHaveText('You approved')
    }),
  )

  it.effect('gives blocked and sending Approve the disabled look while ready stays usable', () =>
    Effect.gen(function* () {
      const blocked = yield* sceneOf({ activity: makePullRequestActivity({ headSha: pushedHead }) })
      blocked.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      expect(classTokensOf(blocked, quick('blocked'))).toEqual(expect.arrayContaining(handoffButtonStyle.split(' ')))
      const ready = yield* sceneOf()
      ready.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
      ready.click(button('Approve')).expectNone()
      ready.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      ready.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      ready.expect(quick('sending')).toHaveAttribute('aria-disabled', 'true')
      expect(classTokensOf(ready, quick('sending'))).toEqual(expect.arrayContaining(handoffButtonStyle.split(' ')))
      ready.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'Blocked', message: 'The review is locked.' } }),
        ),
      )
    }),
  )

  it.effect(
    'does not show You approved beside an unanswered approval with text, including reload, and clears the question on It is there or It is not there',
    () =>
      Effect.gen(function* () {
        const write = approvalWithText()
        const drafts = draftsWithApproval(write)
        const approvedActivity = makePullRequestActivity({ reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })] })

        const reloaded = yield* sceneOf({ drafts, activity: approvedActivity })
        reloaded.expect(maybeSent).toExist()
        reloaded.expect(quick('approved')).toBeAbsent()
        reloaded.expect(quick('blocked')).toHaveText('Approve')
        reloaded.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
        reloaded.expect(status).toBeAbsent()

        const there = yield* sceneOf({ drafts, activity: approvedActivity })
        there.click(button('It is there'))
        there.expect(maybeSent).toBeAbsent()
        there.expect(quick('approved')).toHaveText('You approved')
        there.resolve(...quickFocused)
        there.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
        there.expect(quick('approved')).toHaveText('You approved')
        settleActivityRead(there, approvedActivity)
        there.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
        there.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))

        const notThere = yield* sceneOf({ drafts, activity: approvedActivity })
        notThere.click(button('It is not there'))
        notThere.expect(maybeSent).toBeAbsent()
        notThere.expect(quick('approved')).toHaveText('You approved')
        notThere.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
        notThere.expect(inDialog('data-pr-submit-review', 'textbox', 'Review summary')).toHaveValue('Ship it.')
        notThere.resolve(
          ReadPullRequestFiles,
          PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'no diff' }) }),
        )

        const commented = yield* sceneOf({
          drafts: draftsWithApproval({ ...approvalWrite(), verdict: 'comment', body: 'A note.' }),
          activity: approvedActivity,
        })
        commented.expect(maybeSent).toExist()
        commented.expect(quick('approved')).toHaveText('You approved')
      }),
  )

  it.effect('clears shownShas when Load new commits without a diff loads with the window closed, leaving Approve', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'no diff' }) }),
      )
      s.click(inDialog('data-pr-submit-review', 'button', 'Cancel')).expectNone()
      s.expect(button('Approve')).toExist()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, {
        detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        activity: makePullRequestActivity({ headSha: pushedHead }),
      })
      s.expect(button('Finish review')).toBeAbsent()
      s.expect(quick('blocked')).toBeAbsent()
      s.expect(button('Approve')).toExist()
      s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
    }),
  )

  it.effect('keeps the loaded commit in shownShas when Load new commits without a diff runs with the window open', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'no diff' }) }),
      )
      s.click(inDialog('data-pr-submit-review', 'button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, {
        detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        activity: makePullRequestActivity({ headSha: pushedHead }),
      })
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(Locator.attr('data-pr-submit-blocked')).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled(false)
    }),
  )

  it.effect('clears a load failure when a background detail read brings another commit without a diff, and keeps it with a diff loaded', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      s.click(button('Approve')).expectNone()
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeDetailOutcomePage(forgeFailure) }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      settleActivityRead(s, makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }))
      s.expect(Locator.attr('data-pr-quick-approval-load-failure')).toHaveText('The new commits could not be loaded: GitHub could not be read: answered 502')
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s, makePullRequestActivity({ headSha: pushedHead }))
      s.expect(Locator.attr('data-pr-quick-approval-load-failure')).toBeAbsent()
      s.click(button('Discussion'))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: thirdHead }), PAGE_RECEIVED_AT + 2000),
        }),
      )
      s.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      s.expect(Locator.attr('data-pr-quick-approval-load-failure')).toBeAbsent()

      const files = yield* filesOf()
      files.click(button('Approve')).expectNone()
      files.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      files.click(button('Confirm approve?')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
      files.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(), output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      files
        .click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      files.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeDetailOutcomePage(forgeFailure) }))
      files.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: forgeFailure }))
      files.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      files.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      settleActivityRead(files, makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }))
      files
        .expect(Locator.attr('data-pr-quick-approval-load-failure'))
        .toHaveText('The new commits could not be loaded: GitHub could not be read: answered 502')
      files.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
      files.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(files, makePullRequestActivity({ headSha: pushedHead }))
      files.expect(quick('blocked')).toHaveAttribute('aria-disabled', 'true')
      files
        .expect(Locator.attr('data-pr-quick-approval-load-failure'))
        .toHaveText('The new commits could not be loaded: GitHub could not be read: answered 502')
    }),
  )

  it.effect('keeps an accepted approval through a truncated activity read, and loses it when the commit moves', () =>
    Effect.gen(function* () {
      const s = yield* filesOf()
      submitWindow(s, 'approve').expectExact(WritePullRequestReview.make({ pullRequest: target, write: reviewWrite('approve') }))
      s.resolve(WritePullRequestReview, accepted(reviewWrite('approve')))
      s.expect(quick('approved')).toHaveText('You approved')
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, truncated: true, reviewsTruncated: true }),
      })
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.expect(quick('approved')).toHaveText('You approved')
      s.expect(button('Approve')).toBeAbsent()
      settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
      settleActivityRead(s, makePullRequestActivity({ headSha: pushedHead, truncated: true, reviewsTruncated: true }))
      s.expect(quick('approved')).toBeAbsent()
      s.expect(button('Approve')).toExist()
    }),
  )

  it.effect('shows You approved when only comments were cut, including after opening the panel again', () =>
    Effect.gen(function* () {
      const reviews = [makeSubmittedReview({ id: 'mine', viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })]
      const activity = makePullRequestActivity({ truncated: true, reviewsTruncated: false, reviews })
      const fresh = yield* sceneOf({ activity })
      fresh.expect(quick('approved')).toHaveText('You approved')
      const reloaded = yield* conversationOf({ activity })
      reloaded.expect(quick('approved')).toHaveText('You approved')
      reloaded.expect(button('Approve')).toBeAbsent()
    }),
  )

  it.effect('keeps or clears an accepted approval right after a deeper read finishes the reviews', () =>
    Effect.gen(function* () {
      const cut = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, truncated: true, reviewsTruncated: true })
      const approved = (s: Effect.Success<ReturnType<typeof conversationOf>>) => {
        s.click(button('Approve')).expectNone()
        s.expect(button('Confirm approve?')).toExist()
        s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
        s.click(button('Confirm approve?'))
          .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite() }))
          .resolve(WritePullRequestReview, accepted(approvalWrite()))
          .resolve(...quickFocused)
        s.expect(quick('approved')).toHaveText('You approved')
        return s
      }

      const withApproval = makePullRequestActivity({
        headSha: FIXTURE_HEAD_SHA,
        reviews: [makeSubmittedReview({ id: 'mine', viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA })],
      })
      const kept = approved(yield* conversationOf({ activity: cut }))
      settleDetailReads(kept, { detail: makeFoundDetailPage(detail), activity: cut })
      kept
        .click(button('Load more'))
        .expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
        .resolve(
          ReadPullRequestActivity,
          PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(withApproval), depth: 2 }),
        )
      kept.expect(quick('approved')).toHaveText('You approved')
      kept.expect(button('Approve')).toBeAbsent()
      kept.resolve(HtmlCommand.Focus, { found: true })

      const cleared = approved(yield* conversationOf({ activity: cut }))
      settleDetailReads(cleared, { detail: makeFoundDetailPage(detail), activity: cut })
      const withoutApproval = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      cleared
        .click(button('Load more'))
        .expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
        .resolve(
          ReadPullRequestActivity,
          PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(withoutApproval), depth: 2 }),
        )
      cleared.expect(quick('approved')).toBeAbsent()
      cleared.expect(button('Approve')).toExist()
    }),
  )

  it.effect('clears an accepted approval when a later read with only comments cut shows it dismissed', () =>
    Effect.gen(function* () {
      const s = yield* filesOf()
      submitWindow(s, 'approve').expectExact(WritePullRequestReview.make({ pullRequest: target, write: reviewWrite('approve') }))
      s.resolve(WritePullRequestReview, accepted(reviewWrite('approve')))
      s.expect(quick('approved')).toHaveText('You approved')
      const dismissed = makePullRequestActivity({
        truncated: true,
        reviewsTruncated: false,
        reviews: [
          makeSubmittedReview({ id: 'one', viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA }),
          makeSubmittedReview({ id: 'two', viewerDidAuthor: true, commitSha: FIXTURE_HEAD_SHA, state: 'dismissed', createdAt: '2026-12-13T12:00:00Z' }),
        ],
      })
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: dismissed })
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.expect(quick('approved')).toBeAbsent()
      s.expect(button('Approve')).toExist()
    }),
  )
})
