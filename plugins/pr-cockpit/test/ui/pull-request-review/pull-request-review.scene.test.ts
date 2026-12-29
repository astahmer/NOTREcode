import '../../support/no-network.ts'
import type { View } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { DateTime, Effect, Schema } from 'effect'
import { vi } from 'vitest'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import type { PullRequestActivity, ReviewThread } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import type { PullRequestReviewWrite } from '../../../src/domain/pull-request-review.ts'
import { PullRequestTarget, pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
  makeReviewThread,
  makeSubmittedReview,
} from '../../support/pull-request-fixtures.ts'
import { fixFindingMessage, fixFindingPrompt } from '../../../src/ui/pull-request-actions/thread-handoff.ts'
import { discussionContext, fixAllFindingsPrompt, openFindingsOf } from '../../../src/ui/pull-request-handoff/handoff-messages.ts'
import {
  FindPullRequestReviewers,
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  ReadReviewThreadComments,
  RefreshPullRequest,
  RunPullRequestAction,
  StartPullRequestThread,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { PullRequestActivityUnreadable } from '../../../src/ui/queries/get-pull-request-activity.ts'
import { PullRequestFilesUnreadable } from '../../../src/ui/queries/get-pull-request-files.ts'
import { PullRequestDetailUnreadable } from '../../../src/ui/queries/get-pull-request-detail.ts'
import type { PullRequestDetailPage } from '../../../src/ui/queries/get-pull-request-detail.ts'
import { PullRequestLinkedThreadsUnreadable } from '../../../src/ui/queries/list-pull-request-linked-threads.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import {
  makeDetailOutcomePage,
  makeFoundActivityPage,
  makeFoundChecksPage,
  makeFoundDetailPage,
  settleActivityRead,
  settleDetailReads,
  settleDraftsRestored,
} from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { reviewFieldKey, ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import type { ReviewDrafts, ReviewField } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { ViewButtonRef } from '../../../src/ui/pull-request-review/closed-text-view.ts'
import { keepReviewDrafts, readReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-storage.ts'
import { findingOf } from '../../../src/ui/pull-request-review/review-finding.ts'
import { initialReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { LineCommentButton } from '../../../src/ui/pull-request-review/line-comment-button.ts'
import {
  FindWritingCompletion,
  InsertWritingCompletion,
  ReadWritingCaret,
  WaitWritingCompletion,
} from '../../../src/ui/pull-request-review/writing-completion-commands.ts'
import { PullRequestImageProps } from '../../../src/ui/components/pull-request-image.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const target = makePullRequestTarget(7)
const line2Field: ReviewField = { _tag: 'Line', anchor: { path: 'src/queue.ts', start: null, end: { side: 'new', line: 2 } }, quote: '' }
const line2Key = reviewFieldKey(line2Field)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'

const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: FIXTURE_HEAD_SHA })
const linkedThread = (id: string, title: string, at: string): LinkedThread => ({ threadId: ThreadId.make(id), title, linkedAt: DateTime.makeUnsafe(at) })
const queueMerges = linkedThread('t1', 'Queue merges', '2026-12-13T09:00:00Z')
const newestThread = linkedThread('t2', 'Rework the queue', '2026-12-13T11:00:00Z')
const olderSameTitle = linkedThread('t3', 'Queue merges', '2026-12-13T08:00:00Z')

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
/** The kit's dialogs count as hidden here: they show themselves as popovers only once the browser mounted them. */
const inDialog = (marker: string, role: 'button' | 'searchbox' | 'textbox', name: string) =>
  Locator.inside(Locator.attr(marker), HtmlLocator.role(role, { name, hidden: true }))
const inPicker = (role: 'button' | 'searchbox', name: string) => inDialog('data-pr-reviewer-picker', role, name)
const inSubmitDialog = (role: 'button' | 'textbox', name: string) => inDialog('data-pr-submit-review', role, name)
const submitForm = Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form'))
const shiftClick = { button: 0, x: 0, y: 0, shift: true, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }
const textbox = (name: string) => HtmlLocator.role('textbox', { name })
const inThread = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-pr-thread', id), locator)
const inRemark = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-pr-remark', id), locator)
const tabOf = (name: string) => HtmlLocator.role('tab', { name })
const inForm = (tag: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-pr-review-form', tag), locator)
const hiddenSubmitTab = (name: string) => Locator.inside(Locator.attr('data-pr-submit-review'), HtmlLocator.role('tab', { name, hidden: true }))

const imagePropsUnder = <Msg, R>(node: View.Node<Msg, R>, marker: string, inside = false): ReadonlyArray<PullRequestImageProps> => {
  if (node._tag === 'Child') {
    return inside && Schema.is(PullRequestImageProps)(node.props) ? [node.props] : []
  }
  if (node._tag !== 'Element') {
    return []
  }
  const now = inside || node.attrs[marker] !== undefined
  return node.children.flatMap(child => imagePropsUnder(child, marker, now))
}

const anchorsUnder = <Msg, R>(node: View.Node<Msg, R>, marker: string, inside = false): ReadonlyArray<View.Element<Msg, R>> => {
  if (node._tag !== 'Element') {
    return []
  }
  const now = inside || node.attrs[marker] !== undefined
  const self = now && node.tag === 'a' ? [node] : []
  return [...self, ...node.children.flatMap(child => anchorsUnder(child, marker, now))]
}

const written = (write: PullRequestReviewWrite) => WritePullRequestReview.make({ pullRequest: target, write })
const searchFor = (query: string) => FindPullRequestReviewers.make({ pullRequest: target, query })
const accepted = (write: PullRequestReviewWrite) => reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
const focused = [HtmlCommand.Focus, { found: true }] as const
const pendingFocusKeyOf = (s: PanelScene): string | undefined => {
  const entry = s.current.pending.find(each => each.command.name === 'HtmlCommand.focus')
  const args = entry?.command.args
  if (typeof args !== 'object' || args === null || !('ref' in args)) {
    return undefined
  }
  const ref = args.ref
  if (typeof ref !== 'object' || ref === null || !('key' in ref)) {
    return undefined
  }
  return typeof ref.key === 'string' ? ref.key : undefined
}

interface PanelSceneReads {
  readonly activity?: PullRequestActivity | undefined
  readonly drafts?: ReviewDrafts | undefined
  readonly setAsideAs?: string | null | undefined
}

const panelSceneOf = (shown: PullRequestDetail, threads: ReadonlyArray<LinkedThread> = [], reads: PanelSceneReads = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(shown), linkedThreads: threads, ...reads })
  })

const panelScene = (threads: ReadonlyArray<LinkedThread> = [], reads: PanelSceneReads = {}) => panelSceneOf(detail, threads, reads)

type PanelScene = Effect.Success<ReturnType<typeof panelScene>>

const sceneBeforeActivityRead = Effect.gen(function* () {
  const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

  s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
  return s
    .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
    .resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
    .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
    .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))
})

const failedActivityWrite = (message = 'NOTREcode is not reachable') =>
  PullRequestDetailPanelMessage.FailedReadPullRequestActivity({ failure: new PullRequestActivityUnreadable({ message }) })

const panelSceneWithFailedActivity = (message = 'NOTREcode is not reachable') =>
  Effect.map(sceneBeforeActivityRead, s => settleDraftsRestored(s.resolve(ReadPullRequestActivity, failedActivityWrite(message))))

const verdictsOf = (s: PanelScene) => {
  const verdict = Locator.attr('data-pr-verdict')
  const said = s.all(Locator.inside(verdict, Locator.tag('article'))).map(node => node.attrs?.['aria-label'])
  return s.all(verdict).map((node, index) => [said[index], node.attrs?.['data-pr-verdict-freshness']])
}

const verdictSentenceClassOf = (s: PanelScene, id: string) => {
  const span = s
    .all(Locator.inside(Locator.attr('data-pr-remark', id), Locator.tag('span')))
    .find(node => Locator.textOf(node).startsWith('approved these changes'))
  return span?.attrs?.['class'] ?? ''
}

const conversationScene = (activity: PullRequestActivity, threads: ReadonlyArray<LinkedThread> = []) =>
  Effect.map(panelScene(threads, { activity }), s => settleActivityRead(s.click(button('Discussion')), activity))

const openReferenceCompletionAtOpening = () =>
  Effect.gen(function* () {
    const s = yield* conversationScene(makePullRequestActivity())

    const box = textbox('Comment on the pull request')
    const request = { id: 1, kind: 'reference', query: 're' } as const
    s.type(box, '#re')
      .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
      .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
      .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
      .resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: 'comment',
            request,
            completion: {
              _tag: 'Reference',
              candidates: [
                { number: 21, title: 'Retry storm', state: 'open' },
                { number: 22, title: 'Retry cap', state: 'closed' },
                { number: 23, title: 'Queue ledger', state: 'merged' },
                { number: 24, title: 'Retry dashboard', state: 'open' },
              ],
              truncated: false,
            },
          }),
        ),
      )
    return { s, box }
  })

const filesReadAt = (headSha: string, files: ReadonlyArray<PullRequestFile>) => {
  const output: PullRequestFilesOutput = { _tag: 'Found', files: { headSha, files, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) }
  return PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output })
}

const ViewedReadArgs = Schema.Struct({ pullRequest: PullRequestTarget, readSeq: Schema.Int, afterWrite: Schema.Int })

const settleViewedReadOnly = (s: PanelScene, headSha = FIXTURE_HEAD_SHA) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (entry === undefined) {
    return s
  }
  const args = Schema.decodeUnknownSync(ViewedReadArgs)(entry.command.args)
  return s.resolve(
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

const settleFilesRead = (s: PanelScene, files: ReadonlyArray<PullRequestFile> = [makePullRequestFile()], headSha = FIXTURE_HEAD_SHA) =>
  settleViewedReadOnly(
    s
      .resolve(ReadPullRequestFiles, filesReadAt(headSha, files))
      .resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} })),
    headSha,
  )

const filesScene = (
  options: {
    readonly activity?: PullRequestActivity
    readonly drafts?: ReviewDrafts
    readonly files?: ReadonlyArray<PullRequestFile>
    readonly threads?: ReadonlyArray<LinkedThread>
    readonly detail?: PullRequestDetail
  } = {},
) =>
  Effect.map(panelSceneOf(options.detail ?? detail, options.threads, { activity: options.activity, drafts: options.drafts }), s =>
    settleFilesRead(settleActivityRead(s.click(button(/^Files changed/u)), options.activity), options.files),
  )

const settleConversationAgain = (s: PanelScene, activity: PullRequestActivity) => settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })

const refreshConversation = (s: PanelScene, options: { readonly threads?: ReadonlyArray<LinkedThread>; readonly activity?: PullRequestActivity } = {}) =>
  settleDetailReads(
    s
      .click(button('Refresh'))
      .expectExact(RefreshPullRequest.make({ pullRequest: target }))
      .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest()),
    { detail: makeFoundDetailPage(detail), linkedThreads: options.threads ?? [], activity: options.activity },
  )

const pushedDetail = { ...detail, headSha: pushedHead }
const pushedActivity = makePullRequestActivity({ headSha: pushedHead })
const pushedFile = makePullRequestFile({ patch: '@@ -1,2 +1,2 @@\n const size = 1\n-const open = false\n+const open = null' })

const approval = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA } as const
const newCommitsNotice = Locator.attr('data-pr-new-commits')
const otherCommitText = (diffHeadSha: string, pageHeadSha: string) =>
  `This pull request changed while you were reading it: the review would be on commit ${diffHeadSha.slice(0, 7)}, not on ${pageHeadSha.slice(0, 7)}. Look at the changes first, or review commit ${diffHeadSha.slice(0, 7)}.`
const olderCommitText = (diffHeadSha: string, pageHeadSha: string) =>
  `The diff loaded here is on commit ${diffHeadSha.slice(0, 7)}, older than ${pageHeadSha.slice(0, 7)}, the newest commit. Load the new commits first.`

const otherNewerCommitText = (diffHeadSha: string) =>
  `The diff loaded here is on commit ${diffHeadSha.slice(0, 7)}, and newer commits were pushed. Load them first.`
const thirdHead = `c0ffee${'0'.repeat(34)}`
const forgeFailure = { _tag: 'ForgeRequestFailed' as const, host: target.host, forgeName: 'GitHub', message: 'answered 502' }
const readAgainText = 'The pull request could not be read again: GitHub could not be read: answered 502'

const keepDrafts = (s: PanelScene) => s.current.subscriptions().find(key => key.startsWith('keep-review-drafts:')) ?? ''

const signalled = (s: PanelScene) =>
  s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))

const detailTimer = `pull-request-detail-timer:${JSON.stringify(pullRequestTargetKey(target))}`
const settleDetailTimer = (s: PanelScene, page: PullRequestDetailPage) =>
  s
    .subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
    .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page }))

const settlePushRead = (s: PanelScene) =>
  settleViewedReadOnly(
    settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }).resolve(
      ReadPullRequestFiles,
      filesReadAt(pushedHead, [pushedFile]),
    ),
    pushedHead,
  )

const loadNewCommits = (s: PanelScene, pressed: Locator.Locator, file: PullRequestFile = pushedFile) => {
  s.click(pressed)
    .expectExact(RefreshPullRequest.make({ pullRequest: target }))
    .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
  return settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [file], pushedHead)
}

const refusalProblemText = 'New commits were pushed since you read this diff.'
const refusalLoadedProblemText = 'This review was not sent: new commits arrived while it was being sent. They are loaded now: read them, then submit again.'

const refusedReviewWindow = (backgroundRead: boolean) =>
  Effect.gen(function* () {
    const s = yield* filesScene()

    s.click(button('Submit review'))
      .change(Locator.attr('value', 'approve'), { checked: true })
      .submit(submitForm)
      .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approval }))
      .resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approval, output: { _tag: 'HeadMoved', headSha: thirdHead } })),
      )
    if (backgroundRead) {
      settleDetailReads(signalled(s), { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) })
    }
    return s
  })

const completeRefusedLoad = (s: PanelScene) => {
  const third = { ...detail, headSha: thirdHead }
  return settleFilesRead(
    settleDetailReads(s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest()), {
      detail: makeFoundDetailPage(third),
      activity: makePullRequestActivity({ headSha: thirdHead }),
    }),
    [makePullRequestFile()],
    thirdHead,
  )
}

const addedLine = { path: 'src/queue.ts', start: null, end: { side: 'new', line: 2 } } as const
const addedLineQuote = quotedLinesAt(parseUnifiedPatch(makePullRequestFile().patch ?? ''), addedLine) ?? ''
const keptOnAddedLine: ReviewDrafts = { ...noReviewDrafts, comments: [{ anchor: addedLine, quote: addedLineQuote, body: 'Why open?' }] }
const keptWithSummary: ReviewDrafts = { ...keptOnAddedLine, texts: [{ field: { _tag: 'Summary' }, text: 'Ship it.' }] }

const reviewBeforeRefusalNamingLoadedCommit = () =>
  Effect.gen(function* () {
    const s = yield* filesScene({ drafts: keptWithSummary })

    const write = {
      _tag: 'SubmitReview',
      verdict: 'comment',
      body: 'Ship it.',
      comments: [{ anchor: addedLine, body: 'Why open?' }],
      expectedHeadSha: FIXTURE_HEAD_SHA,
    } as const
    s.click(button('Submit review (1)'))
      .submit(submitForm)
      .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
    s.click(inSubmitDialog('button', 'Cancel'))
    settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
    settleActivityRead(s, pushedActivity)
    s.expect(newCommitsNotice).toExist()
    s.click(button('Load new commits'))
    s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
    settleFilesRead(
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: pushedActivity }),
      [pushedFile],
      pushedHead,
    )
    return { s, write }
  })

const reviewSentBeforeLoadingNamedCommit = () =>
  Effect.gen(function* () {
    const { s, write } = yield* reviewBeforeRefusalNamingLoadedCommit()

    s.resolve(
      WritePullRequestReview,
      reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: pushedHead } })),
    )
    return { s, write }
  })

const threadPageRead = (cursor: string, ids: ReadonlyArray<string>, nextCommentsCursor: string | null) =>
  reviewing(
    ReviewMessage.SucceededReadThreadComments({
      threadId: 'thread-1',
      cursor,
      output: { _tag: 'Found', page: { comments: ids.map(id => makePullRequestComment({ id })), nextCommentsCursor } },
    }),
  )

const fileCommentCount = Locator.attr('data-diff-comments')

const threadPageAt = (cursor: string) => ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-1', cursor })

const handoffRead = (threads: ReadonlyArray<LinkedThread>) => PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads } })
const readLinkedThreads = ReadPullRequestLinkedThreads.make({ pullRequest: target })
const chooser = Locator.attr('data-pr-handoff-chooser')
const inHandoffChooser = (role: 'button' | 'heading' | 'dialog', name: string | RegExp) =>
  Locator.inside(chooser, HtmlLocator.role(role, { name, hidden: true }))
const startedThread = {
  _tag: 'Started',
  threadId: ThreadId.make('t9'),
  title: '#7 Add the merge queue',
  project: '/work/grace-octo-repo',
  vcs: 'git',
  base: 'origin/merge-queue',
  workspacePath: '/work/grace-octo-repo-threads/thread-t9',
  linkFailure: null,
} as const
const threadHandoff = (thread: { readonly threadId: string; readonly title: string }, prompt: string) =>
  [
    IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: thread.threadId } }),
    IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: thread.threadId, title: thread.title } }),
    IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: thread.threadId } }),
  ] as const
const queueMergesPrompt = fixFindingPrompt(detail, {
  url: makeReviewThread().comments[0]?.url ?? null,
  place: 'src/queue.ts, line 2',
  diffHunk: makeReviewThread().diffHunk,
  comments: makeReviewThread().comments,
  unread: false,
})
const discussionPromptOf = (activity: PullRequestActivity, subjectId: string) => {
  const finding = findingOf(activity, initialReviewState, subjectId)
  if (finding === null) {
    throw new Error(`fixture discussion ${subjectId} is missing`)
  }
  return discussionContext(detail, finding).text
}
const fixPromptOf = (activity: PullRequestActivity, subjectId: string) => {
  const finding = findingOf(activity, initialReviewState, subjectId)
  if (finding === null) {
    throw new Error(`fixture remark ${subjectId} is missing`)
  }
  return fixFindingMessage(detail, finding).text
}
const fixAllPromptOf = (activity: PullRequestActivity) => {
  const open = openFindingsOf(activity, initialReviewState)
  return fixAllFindingsPrompt(detail, open.findings, { missing: open.missing }).text
}
const fixAllButton = Locator.attr('data-pr-fix-all-remarks')
const fixAllArea = Locator.attr('data-pr-fix-all-remarks-area')
const fixAllProblem = Locator.inside(fixAllArea, Locator.attr('data-pr-handoff-problem', 'open-remarks'))
const remarkThread = (id: string, path: string, body: string, overrides: Partial<ReviewThread> = {}) =>
  makeReviewThread({
    id,
    path,
    comments: [makePullRequestComment({ id: `${id}-comment`, body })],
    ...overrides,
  })
const activityWithOpenRemarks = (overrides: Partial<Parameters<typeof makePullRequestActivity>[0]> = {}) =>
  makePullRequestActivity({
    comments: [makePullRequestComment({ id: 'general', body: 'General comment words' })],
    reviews: [makeSubmittedReview({ id: 'summary', body: 'Review summary words' })],
    threads: [
      remarkThread('thread-1', 'src/queue.ts', 'Why open?'),
      remarkThread('thread-2', 'src/drain.ts', 'Why drain?'),
      remarkThread('thread-3', 'src/old.ts', 'Resolved remark', { isResolved: true }),
    ],
    ...overrides,
  })

describe('Pull request panel: conversation', () => {
  it.effect('shows comments, reviews and threads oldest first, with the lines each thread is on', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Discussion'))
        .expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
        .expect(HtmlLocator.role('region', { name: 'Discussion' }))
        .toExist()
        .expect(Locator.attr('data-pr-conversation-loading'))
        .toBeAbsent()
      settleActivityRead(
        s,
        makePullRequestActivity({
          comments: [makePullRequestComment({ createdAt: '2026-12-13T12:00:00Z' })],
          reviews: [makeSubmittedReview({ state: 'changes-requested', body: 'One question.' })],
          threads: [makeReviewThread()],
        }),
      )

      expect(s.all(Locator.attr('data-pr-remark')).map(node => node.attrs?.['data-pr-remark'])).toEqual(['thread-comment-1', 'review-1', 'comment-1'])
      s.expect(Locator.attr('data-pr-verdict', 'changes-requested')).toExist()
      expect(s.all(inThread('thread-1', Locator.attr('data-diff-line'))).map(Locator.textOf)).toEqual([
        '11const size = 1',
        '2−const open = false',
        '2+const open = true',
      ])
      s.expect(HtmlLocator.role('region', { name: 'Thread on src/queue.ts, line 2' })).toExist()
    }),
  )

  it.effect('says which verdicts were given before the latest commits, and draws them apart', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(
        makePullRequestActivity({
          reviews: [
            makeSubmittedReview({ id: 'current', commitSha: FIXTURE_HEAD_SHA }),
            makeSubmittedReview({ id: 'older', state: 'changes-requested', commitSha: pushedHead }),
            makeSubmittedReview({ id: 'gone', commitSha: null }),
            makeSubmittedReview({ id: 'comment', state: 'commented', commitSha: pushedHead }),
            makeSubmittedReview({ id: 'dismissed', state: 'dismissed', commitSha: pushedHead }),
          ],
        }),
      )

      expect(verdictsOf(s)).toEqual([
        ['grace approved these changes', 'current'],
        ['grace requested changes, before the latest commits', 'before-latest-commits'],
        ['grace approved these changes, before the latest commits', 'before-latest-commits'],
        ['grace reviewed', undefined],
        ['grace left a review that was dismissed', undefined],
      ])
      s.expect(inRemark('older', Locator.text('requested changes, before the latest commits'))).toExist()
    }),
  )

  it.effect('marks a verdict of the conversation on screen as older once any answer names a newer commit', () =>
    Effect.gen(function* () {
      const approved = makePullRequestActivity({ reviews: [makeSubmittedReview({ commitSha: FIXTURE_HEAD_SHA })] })
      const s = yield* conversationScene(approved)
      const before = [['grace approved these changes, before the latest commits', 'before-latest-commits']]
      expect(verdictsOf(s)).toEqual([['grace approved these changes', 'current']])

      settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
      expect(verdictsOf(s)).toEqual(before)

      settleActivityRead(s, approved)
      expect(verdictsOf(s)).toEqual(before)
    }),
  )

  it.effect('knows the newer commit a conversation names before the pull request itself is read again', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ headSha: pushedHead, reviews: [makeSubmittedReview({ commitSha: pushedHead })] }))
      expect(verdictsOf(s)).toEqual([['grace approved these changes', 'current']])
    }),
  )

  it.effect('claims nothing of a verdict while the head commit is unknown', () =>
    Effect.gen(function* () {
      const s = yield* panelSceneOf({ ...detail, headSha: '' })
      settleActivityRead(
        s.click(button('Discussion')),
        makePullRequestActivity({ headSha: '', reviews: [makeSubmittedReview({ commitSha: FIXTURE_HEAD_SHA })] }),
      )
      expect(verdictsOf(s)).toEqual([['grace approved these changes', 'unknown-head']])
    }),
  )

  it.effect('says why the conversation could not be read', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Discussion'))
        .resolve(
          ReadPullRequestActivity,
          PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
            failure: new PullRequestActivityUnreadable({ message: 'NOTREcode is not reachable' }),
          }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('The discussion could not be read again: NOTREcode is not reachable')
    }),
  )

  it.effect('shows the conversation loading on its first read', () =>
    Effect.gen(function* () {
      const s = yield* sceneBeforeActivityRead
      s.click(button('Discussion'))
        .expect(HtmlLocator.role('status', { name: 'Loading the discussion' }))
        .toExist()
      settleActivityRead(s)
      settleDraftsRestored(s)
    }),
  )

  it.effect('says why the conversation could not be read on its first read', () =>
    Effect.gen(function* () {
      const s = yield* sceneBeforeActivityRead
      s.click(button('Discussion'))
        .resolve(ReadPullRequestActivity, failedActivityWrite())
        .expect(HtmlLocator.role('alert'))
        .toHaveText('The discussion could not be read: NOTREcode is not reachable')
      settleDraftsRestored(s)
    }),
  )

  it.effect('comments on the pull request, then empties the box and reads the conversation again', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const write = { _tag: 'Comment', body: 'Nice queue.' } as const
      s.expect(button('Comment'))
        .toHaveAttribute('disabled', '')
        .type(box, 'Nice queue.')
        .click(button('Comment'))
        .expectExact(written(write))
        .expect(button('Commenting…'))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(WritePullRequestReview, accepted(write))
      settleConversationAgain(s, makePullRequestActivity({ comments: [makePullRequestComment({ body: 'Nice queue.' })] }))
        .expect(box)
        .toHaveValue('')
        .expect(inRemark('comment-1', Locator.attr('data-pr-remark-body')))
        .toHaveText('Nice queue.')
    }),
  )

  it.effect('keeps what was written when the forge refuses it, and says why', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const write = { _tag: 'Comment', body: 'Nice queue.' } as const
      s.type(box, 'Nice queue.')
        .keydown(box, 'Enter', { meta: true })
        .expectExact(written(write))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Blocked', message: 'The conversation is locked.' } })),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('The conversation is locked.')
        .expect(box)
        .toHaveValue('Nice queue.')
        .expectNone()
    }),
  )

  it.effect('says what was sent without an answer may be on the forge, and sends it again only once the person says it is not', () =>
    Effect.gen(function* () {
      const write = { _tag: 'Comment', body: 'Nice queue.' } as const
      const unanswered: ReviewDrafts = { comments: [], texts: [{ field: { _tag: 'Comment' }, text: 'Nice queue.' }], closedTexts: [], unanswered: [write] }
      const box = textbox('Comment on the pull request')
      const notice = Locator.attr('data-pr-maybe-sent', 'comment')
      const s = settleActivityRead((yield* panelSceneOf(detail, [], { drafts: unanswered })).click(button('Discussion')))
      s.expect(notice)
        .toHaveText(/no answer has come back here: it may already be on the forge, or another window may still be sending it/u)
        .expect(HtmlLocator.role('link', { name: 'Open on the forge' }))
        .toHaveAttribute('href', detail.url)
        .expect(box)
        .toHaveValue('Nice queue.')
        .submit(Locator.attr('data-pr-review-form', 'Comment'))
        .expectNone()
        .click(button('It is not there'))
        .expect(notice)
        .toBeAbsent()
        .submit(Locator.attr('data-pr-review-form', 'Comment'))
        .expectExact(written(write))
        .resolve(WritePullRequestReview, reviewing(ReviewMessage.FailedWriteReview({ pullRequest: target, write, message: 'The connection closed' })))
        .expect(notice)
        .toExist()
        .click(button('It is there'))
      settleConversationAgain(s, makePullRequestActivity()).expect(notice).toBeAbsent().expect(box).toHaveValue('')
    }),
  )

  it.effect('says a reply waits in a review the person has not submitted on the forge, and keeps no draft of it', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const s = yield* conversationScene(activity)
      const reply = { _tag: 'Reply', threadId: 'thread-1', body: 'Because.' } as const
      s.click(button('Reply'))
        .resolve(...focused)
        .type(textbox('Reply to the thread on src/queue.ts, line 2'), 'Because.')
        .submit(Locator.attr('data-pr-review-form', 'Reply'))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: reply, output: { _tag: 'HeldInPendingReview' } })),
        )
      settleConversationAgain(s, activity)
        .expect(Locator.attr('data-pr-held-reply', 'thread-1'))
        .toHaveText(/waits in a review you have not submitted/u)
        .expect(textbox('Reply to the thread on src/queue.ts, line 2'))
        .toBeAbsent()
      expect(keepDrafts(s)).not.toContain('Because.')
    }),
  )

  it.effect('says when the browser refuses to store the drafts, and when unreadable ones were set aside', () =>
    Effect.gen(function* () {
      const s = settleActivityRead((yield* panelSceneOf(detail, [], { setAsideAs: 'drafts:unreadable:1' })).click(button('Discussion')))
      s.expect(Locator.attr('data-pr-drafts-set-aside'))
        .toHaveText(/drafts:unreadable:1/u)
        .expect(Locator.attr('data-pr-drafts-not-kept'))
        .toBeAbsent()
        .type(textbox('Comment on the pull request'), 'Nice')
        .subscription(keepDrafts(s), reviewing(ReviewMessage.FailedKeepDrafts()))
        .expect(Locator.attr('data-pr-drafts-not-kept'))
        .toHaveText(/refused to store your drafts/u)
    }),
  )

  it.effect('shows at once what another panel on the pull request wrote', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const theirs: ReviewDrafts = { ...noReviewDrafts, texts: [{ field: { _tag: 'Comment' }, text: 'From the other panel' }] }
      s.subscription(
        `review-drafts-changes:${JSON.stringify(pullRequestTargetKey(target))}`,
        reviewing(ReviewMessage.ChangedKeptDrafts({ change: { before: noReviewDrafts, after: theirs } })),
      )
        .expect(textbox('Comment on the pull request'))
        .toHaveValue('From the other panel')
    }),
  )

  it.effect('replies to a thread and resolves it, which folds it', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }))
      const box = textbox('Reply to the thread on src/queue.ts, line 2')
      const reply = { _tag: 'Reply', threadId: 'thread-1', body: 'So that it drains.' } as const
      s.click(inThread('thread-1', button('Reply')))
        .resolve(...focused)
        .type(box, reply.body)
        .submit(Locator.attr('data-pr-review-form', 'Reply'))
        .expectExact(written(reply))
        .resolve(WritePullRequestReview, accepted(reply))
      settleConversationAgain(s, makePullRequestActivity({ threads: [makeReviewThread()] }))
        .expect(box)
        .toBeAbsent()

      const resolve = { _tag: 'SetThreadResolved', threadId: 'thread-1', resolved: true } as const
      s.click(button('Resolve')).expectExact(written(resolve)).resolve(WritePullRequestReview, accepted(resolve))
      settleConversationAgain(s, makePullRequestActivity({ threads: [makeReviewThread({ isResolved: true })] }))
        .expect(inThread('thread-1', Locator.attr('aria-expanded')))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(Locator.attr('data-pr-thread-resolved'))
        .toExist()
        .click(inThread('thread-1', Locator.attr('aria-expanded')))
        .expect(button('Reopen'))
        .toExist()
    }),
  )

  it.effect('reads the conversation again once the timer finds the pull request changed, without losing what is being written', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      settleDetailTimer(s.type(box, 'Nice'), makeFoundDetailPage(detail)).expectNone()
      const changed = { ...detail, updatedAt: DateTime.add(detail.updatedAt, { minutes: 1 }) }
      settleDetailTimer(s, makeFoundDetailPage(changed)).expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      settleActivityRead(s, makePullRequestActivity({ comments: [makePullRequestComment()] }))
        .expect(Locator.attr('data-pr-remark', 'comment-1'))
        .toExist()
        .expect(box)
        .toHaveValue('Nice')
    }),
  )

  it.effect('keeps a long thread open as far as it was read when the conversation is read again', () =>
    Effect.gen(function* () {
      const long = makeReviewThread({ nextCommentsCursor: 'c1' })
      const s = yield* conversationScene(makePullRequestActivity({ threads: [long] }))
      const shown = () => s.all(inThread('thread-1', Locator.attr('data-pr-remark'))).map(node => node.attrs?.['data-pr-remark'])
      s.click(button('Load more comments')).resolve(ReadReviewThreadComments, threadPageRead('c1', ['second', 'third'], 'c2'))
      s.click(button('Load more comments')).resolve(ReadReviewThreadComments, threadPageRead('c2', ['fourth'], null))
      expect(shown()).toEqual(['thread-comment-1', 'second', 'third', 'fourth'])

      settleConversationAgain(signalled(s), makePullRequestActivity({ threads: [long] }))
      expect(shown()).toEqual(['thread-comment-1', 'second', 'third', 'fourth'])
      s.expectExact(threadPageAt('c1'))
        .resolve(ReadReviewThreadComments, threadPageRead('c1', ['third', 'fourth'], 'c3'))
        .expectExact(threadPageAt('c3'))
        .resolve(ReadReviewThreadComments, threadPageRead('c3', ['fifth'], null))
        .expectNone()
      expect(shown()).toEqual(['thread-comment-1', 'third', 'fourth', 'fifth'])
    }),
  )

  it.effect('shows the reply written to a thread that is gone, for as long as it is not discarded', () =>
    Effect.gen(function* () {
      const drafts: ReviewDrafts = {
        comments: [],
        texts: [{ field: { _tag: 'Reply', threadId: 'gone' }, text: 'So that it drains.' }],
        closedTexts: [],
        unanswered: [],
      }
      const lost = Locator.attr('data-pr-lost-reply', 'gone')
      const s = settleActivityRead(
        (yield* panelSceneOf(detail, [], { drafts })).click(button('Discussion')),
        makePullRequestActivity({ threads: [makeReviewThread()] }),
      )
      s.expect(lost)
        .toHaveText(/So that it drains\./u)
        .click(Locator.inside(lost, button('Discard')))
        .resolve(HtmlCommand.Focus, { found: false })
      expect(pendingFocusKeyOf(s)).toBe(ViewButtonRef.at('conversation').key)
      s.resolve(...focused)
        .expect(lost)
        .toBeAbsent()
    }),
  )

  it.effect('loads the rest of a long thread', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread({ nextCommentsCursor: 'c1' })] }))
      const page = { comments: [makePullRequestComment({ id: 'later', body: 'It drains hourly.' })], nextCommentsCursor: null }
      s.click(button('Load more comments'))
        .expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-1', cursor: 'c1' }))
        .resolve(
          ReadReviewThreadComments,
          reviewing(ReviewMessage.SucceededReadThreadComments({ threadId: 'thread-1', cursor: 'c1', output: { _tag: 'Found', page } })),
        )
        .expect(inThread('thread-1', Locator.attr('data-pr-remark', 'later')))
        .toExist()
        .expect(button('Load more comments'))
        .toBeAbsent()
    }),
  )

  it.effect('edits the viewer’s own comments only', () =>
    Effect.gen(function* () {
      const mine = makePullRequestComment({ id: 'mine', body: 'Frist', viewerCanEdit: true })
      const s = yield* conversationScene(makePullRequestActivity({ comments: [makePullRequestComment(), mine] }))
      const write = { _tag: 'EditComment', commentId: 'mine', place: 'conversation', body: 'First' } as const
      s.expect(inRemark('comment-1', button('Edit')))
        .toBeAbsent()
        .click(inRemark('mine', button('Edit')))
        .resolve(...focused)
        .expect(textbox('Edit your comment'))
        .toHaveValue('Frist')
        .type(textbox('Edit your comment'), 'First')
        .click(button('Save'))
        .expectExact(written(write))
        .resolve(WritePullRequestReview, accepted(write))
      settleConversationAgain(s, makePullRequestActivity({ comments: [{ ...mine, body: 'First' }] }))
        .expect(textbox('Edit your comment'))
        .toBeAbsent()
    }),
  )

  it.effect('takes a reaction back, and adds one', () =>
    Effect.gen(function* () {
      const reacted = makePullRequestComment({ reactions: [{ content: 'heart', count: 2, viewerHasReacted: true }] })
      const s = yield* conversationScene(makePullRequestActivity({ comments: [reacted] }))
      const takeBack = { _tag: 'SetReaction', subjectId: 'comment-1', content: 'heart', reacted: false } as const
      s.expect(button('Heart, 2'))
        .toHaveAttribute('aria-pressed', 'true')
        .click(button('Heart, 2'))
        .expectExact(written(takeBack))
        .resolve(WritePullRequestReview, accepted(takeBack))
      settleConversationAgain(s, makePullRequestActivity({ comments: [makePullRequestComment()] }))

      const add = { _tag: 'SetReaction', subjectId: null, content: 'rocket', reacted: true } as const
      s.click(Locator.inside(Locator.attr('data-pr-reactions', 'description'), button('React')))
        .click(button('React with rocket'))
        .expectExact(written(add))
        .resolve(WritePullRequestReview, accepted(add))
      settleConversationAgain(s, makePullRequestActivity())
    }),
  )

  it.effect('keeps React before the description picker choices so a second press lands on it', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      s.click(Locator.inside(Locator.attr('data-pr-reactions', 'description'), button('React')))
      const names = s
        .all(Locator.inside(Locator.attr('data-pr-reactions', 'description'), Locator.tag('button')))
        .map(node => node.attrs?.['aria-label'] ?? Locator.textOf(node))
      expect(names[0]).toBe('React')
      expect(names).toContain('React with rocket')
    }),
  )

  it.effect('draws React and its picker outside the folded text of a hidden comment', () =>
    Effect.gen(function* () {
      const hidden = makePullRequestComment({ id: 'hidden', body: 'Hidden remark', isHidden: true })
      const s = yield* conversationScene(makePullRequestActivity({ comments: [hidden] }))
      const details = inRemark('hidden', Locator.tag('details'))
      s.expect(details).toExist()
      s.expect(Locator.inside(details, Locator.attr('data-pr-remark-body'))).toExist()
      s.expect(inRemark('hidden', button('React'))).toExist()
      s.expect(Locator.inside(details, Locator.attr('data-pr-reactions'))).toBeAbsent()
      s.click(inRemark('hidden', button('React')))
      s.expect(Locator.inside(details, Locator.attr('data-pr-reactions'))).toBeAbsent()
      s.expect(button('React with rocket')).toExist()
    }),
  )

  it.effect('takes React away while a comment is being edited', () =>
    Effect.gen(function* () {
      const mine = makePullRequestComment({ id: 'mine', viewerCanEdit: true })
      const s = yield* conversationScene(makePullRequestActivity({ comments: [mine] }))
      s.expect(inRemark('mine', button('React'))).toExist()
      s.click(inRemark('mine', button('Edit')))
        .resolve(...focused)
        .expect(inRemark('mine', textbox('Edit your comment')))
        .toExist()
        .expect(inRemark('mine', button('React')))
        .toBeAbsent()
    }),
  )

  it.effect('shows React once, with and without reactions, fixed in the head row', () =>
    Effect.gen(function* () {
      const plain = yield* conversationScene(makePullRequestActivity({ comments: [makePullRequestComment({ id: 'plain', reactions: [] })] }))
      plain.expect(inRemark('plain', button('React'))).toExist()
      plain.expect(inRemark('plain', Locator.attr('data-pr-reactions'))).toBeAbsent()
      expect(plain.all(inRemark('plain', button('React')))).toHaveLength(1)

      const reacted = yield* conversationScene(
        makePullRequestActivity({
          comments: [makePullRequestComment({ id: 'reacted', reactions: [{ content: 'heart', count: 2, viewerHasReacted: true }] })],
        }),
      )
      reacted.expect(inRemark('reacted', button('React'))).toExist()
      reacted.expect(inRemark('reacted', Locator.attr('data-pr-reactions'))).toExist()
      reacted.expect(Locator.inside(inRemark('reacted', Locator.attr('data-pr-reactions')), button('React'))).toBeAbsent()
      expect(reacted.all(inRemark('reacted', button('React')))).toHaveLength(1)
    }),
  )

  it.effect('draws a review without text as one line, with no body or reactions row', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(
        makePullRequestActivity({
          reviews: [makeSubmittedReview({ id: 'bare', state: 'approved', body: '' })],
        }),
      )
      s.expect(Locator.attr('data-pr-verdict', 'approved')).toExist()
      s.expect(inRemark('bare', Locator.attr('data-pr-remark-body'))).toBeAbsent()
      s.expect(inRemark('bare', Locator.attr('data-pr-reactions'))).toBeAbsent()
      s.expect(inRemark('bare', button('React'))).toBeAbsent()
      s.expect(inRemark('bare', Locator.text('approved these changes'))).toExist()
    }),
  )

  it.effect('draws an unknown-head verdict muted, not coloured like a current one', () =>
    Effect.gen(function* () {
      const current = yield* conversationScene(
        makePullRequestActivity({ reviews: [makeSubmittedReview({ id: 'current', state: 'approved', commitSha: FIXTURE_HEAD_SHA })] }),
      )
      const stale = yield* conversationScene(
        makePullRequestActivity({ reviews: [makeSubmittedReview({ id: 'stale', state: 'approved', commitSha: pushedHead })] }),
      )
      const unknownActivity = makePullRequestActivity({
        headSha: '',
        reviews: [makeSubmittedReview({ id: 'unknown', state: 'approved', commitSha: FIXTURE_HEAD_SHA })],
      })
      const unknown = settleActivityRead(
        (yield* panelSceneOf({ ...detail, headSha: '' }, [], { activity: unknownActivity })).click(button('Discussion')),
        unknownActivity,
      )
      const currentClass = verdictSentenceClassOf(current, 'current')
      const staleClass = verdictSentenceClassOf(stale, 'stale')
      const unknownClass = verdictSentenceClassOf(unknown, 'unknown')
      expect(unknownClass).not.toEqual(currentClass)
      expect(unknownClass).toEqual(staleClass)
    }),
  )

  it.effect('offers nothing to write where the viewer may not', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(
        makePullRequestActivity({
          comments: [makePullRequestComment()],
          threads: [makeReviewThread({ viewerCanReply: false, viewerCanToggleResolved: false })],
          permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false },
        }),
      )
      expect(s.all(Locator.tag('textarea'))).toEqual([])
      for (const name of ['React', 'Reply', 'Resolve', 'Review the changes', 'Fix in thread']) {
        s.expect(button(name)).toBeAbsent()
      }
    }),
  )

  it.effect('puts a prompt about one thread in the linked thread’s message box, sending nothing', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread()
      const s = yield* conversationScene(makePullRequestActivity({ threads: [thread] }), [queueMerges])
      const prompt = fixFindingPrompt(detail, {
        url: thread.comments[0]?.url ?? null,
        place: 'src/queue.ts, line 2',
        diffHunk: thread.diffHunk,
        comments: thread.comments,
        unread: false,
      })
      s.click(button('Fix in thread'))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Queue merges' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't1' } }),
        )
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText('The prompt was added to the message box of “Queue merges”: review it there, then send it.')
        .expectNone()
    }),
  )

  it.effect('says when the prompt leaves later comments of the thread out', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({ nextCommentsCursor: 'c1' })
      const s = yield* conversationScene(makePullRequestActivity({ threads: [thread] }), [queueMerges])
      const quoted = { url: thread.comments[0]?.url ?? null, place: 'src/queue.ts, line 2', diffHunk: thread.diffHunk, comments: thread.comments }
      s.click(button('Fix in thread'))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Queue merges' } }),
          IslandEvents.RunCommand({
            command: 'composer.type',
            input: { text: fixFindingPrompt(detail, { ...quoted, unread: true }), append: true, paragraph: true, thread: 't1' },
          }),
        )
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText(/later comments/u)
    }),
  )

  it.effect('labels the handoff and add discussion buttons for none, one, several, and unreadable linked threads', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const none = yield* conversationScene(activity)
      none
        .expect(inThread('thread-1', button('Fix in new thread')))
        .toHaveAttribute('data-tip', "Starts a thread on this pull request's branch and puts the prompt in its message box, for you to review and send")
        .expect(inThread('thread-1', button('Fix in new thread')))
        .toHaveAttribute('aria-busy', 'false')
        .expect(inThread('thread-1', button('Add to new thread')))
        .toHaveAttribute(
          'data-tip',
          "Starts a thread on this pull request's branch and puts this discussion in its message box as context, for you to ask your question",
        )

      const one = yield* conversationScene(activity, [queueMerges])
      one
        .expect(inThread('thread-1', button('Fix in thread')))
        .toHaveAttribute('data-tip', 'Puts a prompt in the message box of “Queue merges”, for you to review and send')
        .expect(inThread('thread-1', button('Add to thread')))
        .toHaveAttribute('data-tip', 'Puts this discussion in the message box of “Queue merges” as context, for you to ask your question')

      const several = yield* conversationScene(activity, [newestThread, queueMerges])
      several
        .expect(inThread('thread-1', button('Fix in thread')))
        .toHaveAttribute('aria-haspopup', 'dialog')
        .expect(inThread('thread-1', button('Fix in thread')))
        .toHaveAttribute('data-tip', 'Choose which of the 2 linked threads gets the prompt')
        .expect(inThread('thread-1', button('Add to thread')))
        .toHaveAttribute('aria-haspopup', 'dialog')
        .expect(inThread('thread-1', button('Add to thread')))
        .toHaveAttribute('data-tip', 'Choose which of the 2 linked threads gets this discussion')

      const unreadable = yield* HtmlScene.make(PullRequestDetailPanel, {})
      unreadable.resolve(
        ReadPullRequestPanelParams,
        PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }),
      )
      settleDetailReads(unreadable, {
        detail: makeFoundDetailPage(detail),
        linkedThreads: new PullRequestLinkedThreadsUnreadable({ message: 'away' }),
        activity,
      })
      settleActivityRead(unreadable.click(button('Discussion')), activity)
        .expect(inThread('thread-1', button('Fix in thread')))
        .toHaveAttribute('data-tip', 'Reads the linked threads, then puts the prompt in a message box')
        .expect(inThread('thread-1', button('Add to thread')))
        .toHaveAttribute('data-tip', 'Reads the linked threads, then puts this discussion in a message box')
    }),
  )

  it.effect('shows the handoff and add discussion buttons on comments, reviews and discussions in the conversation', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(
        makePullRequestActivity({ comments: [makePullRequestComment()], reviews: [makeSubmittedReview()], threads: [makeReviewThread()] }),
      )
      expect(
        s
          .all(Locator.attr('data-pr-fix-finding'))
          .map(node => node.attrs?.['data-pr-fix-finding'])
          .toSorted((left, right) => (left ?? '').localeCompare(right ?? '')),
      ).toEqual(['comment-1', 'review-1', 'thread-1'])
      expect(
        s
          .all(Locator.attr('data-pr-add-discussion'))
          .map(node => node.attrs?.['data-pr-add-discussion'])
          .toSorted((left, right) => (left ?? '').localeCompare(right ?? '')),
      ).toEqual(['comment-1', 'review-1', 'thread-1'])
    }),
  )

  it.effect('starts a thread when Fix in new thread is pressed and no thread is linked, and adds the prompt without sending', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread()
      const s = yield* conversationScene(makePullRequestActivity({ threads: [thread] }))
      const prompt = fixFindingPrompt(detail, {
        url: thread.comments[0]?.url ?? null,
        place: 'src/queue.ts, line 2',
        diffHunk: thread.diffHunk,
        comments: thread.comments,
        unread: false,
      })
      s.click(button('Fix in new thread'))
        .expectExact(readLinkedThreads)
        .expect(button('Fix in new thread'))
        .toHaveAttribute('aria-busy', 'true')
        .expect(button('Fix in new thread'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(button('Fix in new thread'))
        .toHaveAttribute('disabled', false)
        .expect(button('Start thread'))
        .toHaveAttribute('disabled', '')
        .click(button('Fix in new thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .expect(button('Fix in new thread'))
        .toHaveAttribute('aria-busy', 'true')
        .expect(button('Fix in new thread'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(button('Fix in new thread'))
        .toHaveAttribute('disabled', false)
        .click(button('Fix in new thread'))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't9' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't9', title: '#7 Add the merge queue' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't9' } }),
        )
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText('The prompt was added to the message box of “#7 Add the merge queue”: review it there, then send it.')
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .resolve(ReadPullRequestLinkedThreads, handoffRead([linkedThread('t9', '#7 Add the merge queue', '2026-12-14T09:00:00Z')]))
    }),
  )

  it.effect('uses the one thread a fresh read finds even when the button said Fix in new thread', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }))
      s.click(button('Fix in new thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, queueMergesPrompt))
        .expectNone()
    }),
  )

  it.effect('opens the chooser from Fix in new thread when the fresh read finds several threads', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }))
      s.click(button('Fix in new thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
        .click(inHandoffChooser('button', 'Cancel'))
        .expect(chooser)
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('creates no thread when Fix in thread is pressed and none is linked any more, says so, and starts one on the next press', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread()
      const s = yield* conversationScene(makePullRequestActivity({ threads: [thread] }), [queueMerges])
      const prompt = fixFindingPrompt(detail, {
        url: thread.comments[0]?.url ?? null,
        place: 'src/queue.ts, line 2',
        diffHunk: thread.diffHunk,
        comments: thread.comments,
        unread: false,
      })
      s.click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expect(inThread('thread-1', Locator.attr('data-pr-handoff-problem', 'thread-1')))
        .toHaveText('No thread is linked to this pull request any more. Press again to start one.')
        .expect(inThread('thread-1', button('Fix in new thread')))
        .toExist()
        .expectNone()
      expect(s.current.emitted).toEqual([])

      s.click(inThread('thread-1', button('Fix in new thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't9' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't9', title: '#7 Add the merge queue' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't9' } }),
        )
        .resolve(ReadPullRequestLinkedThreads, handoffRead([linkedThread('t9', '#7 Add the merge queue', '2026-12-14T09:00:00Z')]))
    }),
  )

  it.effect('says beside the button when the linked threads cannot be read, for either label', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const failure = new PullRequestLinkedThreadsUnreadable({ message: 'away' })
      const fromNew = yield* conversationScene(activity)
      fromNew
        .click(button('Fix in new thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure }))
        .expect(inThread('thread-1', Locator.attr('data-pr-handoff-problem', 'thread-1')))
        .toHaveText('The linked threads could not be read: away')
        .expect(inThread('thread-1', button('Fix in thread')))
        .toHaveAttribute('data-tip', 'Reads the linked threads, then puts the prompt in a message box')
        .expectNone()
      expect(fromNew.current.emitted).toEqual([])

      const fromThread = yield* conversationScene(activity, [queueMerges])
      fromThread
        .click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure }))
        .expect(inThread('thread-1', Locator.attr('data-pr-handoff-problem', 'thread-1')))
        .toHaveText('The linked threads could not be read: away')
        .expectNone()
      expect(fromThread.current.emitted).toEqual([])
    }),
  )

  it.effect('opens a chooser for several threads, newest link first, distinguishing equal titles by link time, and Cancel changes nothing', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }), [queueMerges])
      s.click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([olderSameTitle, newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(inHandoffChooser('heading', 'Choose a thread'))
        .toExist()
      expect(s.all(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread'))).map(node => node.attrs?.['data-pr-handoff-thread'])).toEqual([
        't2',
        't1',
        't3',
      ])
      expect(s.all(Locator.inside(chooser, HtmlLocator.role('button', { hidden: true }))).map(node => HtmlLocator.nameOf(s.root, node))).toEqual([
        'Close',
        'Rework the queue, linked 1 hour ago',
        'Queue merges, linked 3 hours ago',
        'Queue merges, linked 4 hours ago',
        'Cancel',
      ])
      expect(s.current.emitted).toEqual([])
      s.click(inHandoffChooser('button', 'Cancel')).expect(chooser).toBeAbsent().expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('closes the chooser on Escape without handing anything over', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }), [queueMerges])
      s.click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .childEmit(Dialog, 'pull-request-handoff-chooser', DialogEvents.RequestedClose({ reason: 'escape-key' }))
        .expect(chooser)
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('closes the chooser when the detail is read again as merged or not found, and keeps it closed when the pull request is open again', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const merged = makePullRequestDetail({
        number: 7,
        title: 'Add the merge queue',
        headSha: FIXTURE_HEAD_SHA,
        state: 'merged',
        mergedAt: '2026-12-10T09:00:00Z',
      })
      const s = yield* conversationScene(activity, [newestThread, queueMerges])
      s.click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
      settleDetailTimer(s, makeFoundDetailPage(merged))
      s.expect(chooser).toBeAbsent()
      settleDetailTimer(s, makeFoundDetailPage(detail))
      s.expect(chooser).toBeAbsent()

      const missing = yield* conversationScene(activity, [newestThread, queueMerges])
      missing
        .click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
      settleDetailTimer(missing, makeDetailOutcomePage({ _tag: 'NotFound', message: 'GitHub shows no pull request github.com/octo-org/octo-repo#7' }))
      missing.expect(chooser).toBeAbsent()
      settleDetailTimer(missing, makeFoundDetailPage(detail)).expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      settleActivityRead(missing, activity)
      missing.expect(chooser).toBeAbsent()
    }),
  )

  it.effect('clears the failed-read message when a later read of the links succeeds', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const activity = makePullRequestActivity({ comments: [comment] })
      const s = yield* conversationScene(activity, [queueMerges])
      const fix = inRemark('comment-1', button('Fix in thread'))
      const problem = inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1'))
      s.click(fix)
        .expectExact(readLinkedThreads)
        .resolve(
          ReadPullRequestLinkedThreads,
          PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure: new PullRequestLinkedThreadsUnreadable({ message: 'away' }) }),
        )
        .expect(problem)
        .toHaveText('The linked threads could not be read: away')
      refreshConversation(s, { threads: [queueMerges], activity })
        .expect(problem)
        .toBeAbsent()
    }),
  )

  it.effect('clears the no-thread-linked message when a later read finds a linked thread', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const activity = makePullRequestActivity({ comments: [comment] })
      const s = yield* conversationScene(activity, [queueMerges])
      const fix = inRemark('comment-1', button('Fix in thread'))
      const problem = inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1'))
      s.click(fix)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expect(problem)
        .toHaveText('No thread is linked to this pull request any more. Press again to start one.')
      refreshConversation(s, { threads: [queueMerges], activity })
        .expect(problem)
        .toBeAbsent()
    }),
  )

  it.effect('keeps a failed-start message when a later read of the links succeeds', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const prompt = fixFindingPrompt(detail, { url: comment.url, place: null, diffHunk: null, comments: [comment], unread: false })
      const message = "NOTREcode could not fetch origin in /work/octo-repo: error: unknown option `no-color'"
      const activity = makePullRequestActivity({ comments: [comment] })
      const s = yield* conversationScene(activity)
      const fix = inRemark('comment-1', button('Fix in new thread'))
      const problem = inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1'))
      s.click(fix)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: { _tag: 'StartFailed', message } }))
        .expect(problem)
        .toHaveText(message)
      refreshConversation(s, { threads: [queueMerges], activity })
        .expect(problem)
        .toHaveText(message)
    }),
  )

  it.effect('names a thread without a title in the chooser as Untitled thread', () =>
    Effect.gen(function* () {
      const untitled = linkedThread('t4', '', '2026-12-13T10:00:00Z')
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }), [queueMerges])
      s.click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges, untitled]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(inHandoffChooser('button', 'Untitled thread, linked 2 hours ago'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-pr-handoff-thread', 't4'), Locator.text('Untitled thread')))
        .toExist()
      expect(s.all(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread'))).map(node => node.attrs?.['data-pr-handoff-thread'])).toEqual(['t4', 't1'])
      s.click(inHandoffChooser('button', 'Cancel')).expect(chooser).toBeAbsent().expectNone()
    }),
  )

  it.effect('names a link with no title as the thread in the status note', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread()
      const untitled = linkedThread('t4', '', '2026-12-13T10:00:00Z')
      const prompt = fixFindingPrompt(detail, {
        url: thread.comments[0]?.url ?? null,
        place: 'src/queue.ts, line 2',
        diffHunk: thread.diffHunk,
        comments: thread.comments,
        unread: false,
      })
      const s = yield* conversationScene(makePullRequestActivity({ threads: [thread] }), [untitled])
      s.click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([untitled]))
        .emitted(...threadHandoff(untitled, prompt))
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText('The prompt was added to the message box of the thread: review it there, then send it.')
    }),
  )

  it.effect('clears the note and the problem when pressed again, so one remark never shows both', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const commentPrompt = fixFindingPrompt(detail, {
        url: comment.url,
        place: null,
        diffHunk: null,
        comments: [comment],
        unread: false,
      })
      const s = yield* conversationScene(makePullRequestActivity({ comments: [comment] }), [queueMerges])
      const fix = inRemark('comment-1', button('Fix in thread'))
      const note = inRemark('comment-1', HtmlLocator.role('status'))
      const problem = inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1'))
      const failure = new PullRequestLinkedThreadsUnreadable({ message: 'away' })
      s.click(fix)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, commentPrompt))
        .expect(note)
        .toHaveText(/^The prompt was added to the message box/u)
        .click(fix)
        .expectExact(readLinkedThreads)
        .expect(note)
        .toBeAbsent()
        .expect(problem)
        .toBeAbsent()
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure }))
        .expect(problem)
        .toHaveText('The linked threads could not be read: away')
        .expect(note)
        .toBeAbsent()
        .click(fix)
        .expectExact(readLinkedThreads)
        .expect(problem)
        .toBeAbsent()
        .expect(note)
        .toBeAbsent()
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, commentPrompt))
        .expect(note)
        .toExist()
        .expect(problem)
        .toBeAbsent()
    }),
  )

  it.effect('hands the prompt to the thread picked in the chooser once the read confirms it, with its new title', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread()
      const s = yield* conversationScene(makePullRequestActivity({ threads: [thread] }), [queueMerges])
      const prompt = fixFindingPrompt(detail, {
        url: thread.comments[0]?.url ?? null,
        place: 'src/queue.ts, line 2',
        diffHunk: thread.diffHunk,
        comments: thread.comments,
        unread: false,
      })
      const renamed = { ...newestThread, title: 'Rework the queue again' }
      s.click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expectExact(readLinkedThreads)
        .expect(button('Fix in thread'))
        .toHaveAttribute('aria-busy', 'true')
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toBeAbsent()
      expect(s.current.emitted).toEqual([])
      s.resolve(ReadPullRequestLinkedThreads, handoffRead([renamed]))
        .emitted(...threadHandoff(renamed, prompt))
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText('The prompt was added to the message box of “Rework the queue again”: review it there, then send it.')
        .expectNone()
    }),
  )

  it.effect('hands over to the chosen thread when others were added after the choice', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const s = yield* conversationScene(makePullRequestActivity({ comments: [comment] }), [queueMerges])
      const prompt = fixFindingPrompt(detail, { url: comment.url, place: null, diffHunk: null, comments: [comment], unread: false })
      s.click(inRemark('comment-1', button('Fix in thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges, olderSameTitle]))
        .emitted(...threadHandoff(newestThread, prompt))
        .expect(inRemark('comment-1', HtmlLocator.role('status')))
        .toHaveText('The prompt was added to the message box of “Rework the queue”: review it there, then send it.')
        .expect(chooser)
        .toBeAbsent()
        .expectNone()
    }),
  )

  it.effect('says under the remark when the chosen thread is no longer linked, with several, one or none left, and lets a second press work', () =>
    Effect.gen(function* () {
      const gone = '“Rework the queue” is no longer linked to this pull request, so nothing was added. Press the button again.'
      const cases = [
        {
          left: [queueMerges, olderSameTitle],
          label: 'Fix in thread',
          tip: 'Choose which of the 2 linked threads gets the prompt',
          popup: true,
        },
        {
          left: [queueMerges],
          label: 'Fix in thread',
          tip: 'Puts a prompt in the message box of “Queue merges”, for you to review and send',
          popup: false,
        },
        {
          left: [],
          label: 'Fix in new thread',
          tip: "Starts a thread on this pull request's branch and puts the prompt in its message box, for you to review and send",
          popup: false,
        },
      ] as const
      for (const each of cases) {
        const comment = makePullRequestComment()
        const s = yield* conversationScene(makePullRequestActivity({ comments: [comment] }), [queueMerges])
        const fix = inRemark('comment-1', button('Fix in thread'))
        s.click(fix)
          .expectExact(readLinkedThreads)
          .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
          .expectMount(MoveFocusWithArrows({}))
          .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
          .expect(chooser)
          .toBeAbsent()
          .expectExact(readLinkedThreads)
          .resolve(ReadPullRequestLinkedThreads, handoffRead(each.left))
          .expect(inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1')))
          .toHaveText(gone)
          .expectNone()
        expect(s.current.emitted).toEqual([])
        const next = inRemark('comment-1', button(each.label))
        s.expect(next).toHaveAttribute('data-tip', each.tip)
        if (each.popup) {
          s.expect(next).toHaveAttribute('aria-haspopup', 'dialog')
        } else {
          s.expect(next).toHaveAttribute('aria-haspopup', false)
        }
        s.click(next)
          .expectExact(readLinkedThreads)
          .expect(inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1')))
          .toBeAbsent()
          .resolve(
            ReadPullRequestLinkedThreads,
            PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure: new PullRequestLinkedThreadsUnreadable({ message: 'stop' }) }),
          )
      }
    }),
  )

  it.effect('says the chosen thread with no title is no longer linked', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const untitled = linkedThread('t4', '', '2026-12-13T10:00:00Z')
      const s = yield* conversationScene(makePullRequestActivity({ comments: [comment] }), [queueMerges])
      s.click(inRemark('comment-1', button('Fix in thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges, untitled]))
        .expectMount(MoveFocusWithArrows({}))
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't4')))
        .expect(chooser)
        .toBeAbsent()
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1')))
        .toHaveText('The chosen thread is no longer linked to this pull request, so nothing was added. Press the button again.')
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('says the links could not be read after the choice, opening and typing nothing', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const s = yield* conversationScene(makePullRequestActivity({ comments: [comment] }), [queueMerges])
      s.click(inRemark('comment-1', button('Fix in thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expectExact(readLinkedThreads)
        .resolve(
          ReadPullRequestLinkedThreads,
          PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure: new PullRequestLinkedThreadsUnreadable({ message: 'away' }) }),
        )
        .expect(inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1')))
        .toHaveText('The linked threads could not be read: away')
        .expect(inRemark('comment-1', button('Fix in thread')))
        .toHaveAttribute('data-tip', 'Reads the linked threads, then puts the prompt in a message box')
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect(
    'hands nothing over when the linked-threads answer arrives behind the submit dialog, for none, one, several or a chosen thread, then works on the next press',
    () =>
      Effect.gen(function* () {
        const thread = makeReviewThread()
        const activity = makePullRequestActivity({ threads: [thread] })
        const prompt = fixFindingPrompt(detail, {
          url: thread.comments[0]?.url ?? null,
          place: 'src/queue.ts, line 2',
          diffHunk: thread.diffHunk,
          comments: thread.comments,
          unread: false,
        })
        const message = 'Nothing was added, because another dialog was open. Press the button again.'
        const cases = [
          { kind: 'none', threads: [], answer: [], label: 'Fix in new thread' },
          { kind: 'one', threads: [queueMerges], answer: [queueMerges], label: 'Fix in thread' },
          { kind: 'several', threads: [newestThread, queueMerges], answer: [newestThread, queueMerges], label: 'Fix in thread' },
          { kind: 'chosen', threads: [queueMerges], answer: [newestThread, queueMerges], label: 'Fix in thread' },
        ] as const
        for (const each of cases) {
          const s = yield* conversationScene(activity, each.threads)
          const fix = inThread('thread-1', button(each.label))
          const problem = inThread('thread-1', Locator.attr('data-pr-handoff-problem', 'thread-1'))
          if (each.kind === 'chosen') {
            s.click(fix)
              .expectExact(readLinkedThreads)
              .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
              .expectMount(MoveFocusWithArrows({}))
              .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
              .expect(chooser)
              .toBeAbsent()
              .expectExact(readLinkedThreads)
          } else {
            s.click(fix).expectExact(readLinkedThreads)
          }
          s.click(button('Submit review')).expectHas(ReadPullRequestFiles.make({ pullRequest: target }))
          settleFilesRead(s)
          s.type(inSubmitDialog('textbox', 'Review summary'), 'Keep this text.')
          s.resolve(ReadPullRequestLinkedThreads, handoffRead(each.answer))
          s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Keep this text.')
          s.expect(problem).toHaveText(message)
          s.expect(chooser).toBeAbsent()
          s.expectNone()
          expect(s.current.emitted).toEqual([])
          s.click(inSubmitDialog('button', 'Cancel'))
          s.expect(Locator.attr('data-pr-submit-review')).toBeAbsent()
          s.click(fix).expectExact(readLinkedThreads).expect(problem).toBeAbsent()
          if (each.kind === 'none') {
            s.resolve(ReadPullRequestLinkedThreads, handoffRead([]))
              .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
              .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
              .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
              .emitted(
                IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't9' } }),
                IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't9', title: '#7 Add the merge queue' } }),
                IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't9' } }),
              )
            s.resolve(ReadPullRequestLinkedThreads, handoffRead([linkedThread('t9', '#7 Add the merge queue', '2026-12-14T09:00:00Z')]))
          } else if (each.kind === 'one') {
            s.resolve(ReadPullRequestLinkedThreads, handoffRead(each.answer))
              .emitted(...threadHandoff(queueMerges, prompt))
              .expect(inThread('thread-1', HtmlLocator.role('status')))
              .toHaveText('The prompt was added to the message box of “Queue merges”: review it there, then send it.')
              .expectNone()
          } else if (each.kind === 'several') {
            s.resolve(ReadPullRequestLinkedThreads, handoffRead(each.answer))
              .expectMount(MoveFocusWithArrows({}))
              .expect(chooser)
              .toExist()
              .click(inHandoffChooser('button', 'Cancel'))
              .expect(chooser)
              .toBeAbsent()
              .expectNone()
          } else {
            s.resolve(ReadPullRequestLinkedThreads, handoffRead(each.answer))
              .expectMount(MoveFocusWithArrows({}))
              .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
              .expect(chooser)
              .toBeAbsent()
              .expectExact(readLinkedThreads)
              .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
              .emitted(...threadHandoff(newestThread, prompt))
              .expectNone()
          }
        }
      }),
  )

  it.effect('hands nothing over when the linked-threads answer arrives behind the merge dialog, then works on the next press', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread()
      const activity = makePullRequestActivity({ threads: [thread] })
      const prompt = fixFindingPrompt(detail, {
        url: thread.comments[0]?.url ?? null,
        place: 'src/queue.ts, line 2',
        diffHunk: thread.diffHunk,
        comments: thread.comments,
        unread: false,
      })
      const message = 'Nothing was added, because another dialog was open. Press the button again.'
      const s = yield* conversationScene(activity, [queueMerges])
      const fix = inThread('thread-1', button('Fix in thread'))
      const problem = inThread('thread-1', Locator.attr('data-pr-handoff-problem', 'thread-1'))
      const dialog = Locator.attr('data-pr-merge-dialog')
      s.click(fix).expectExact(readLinkedThreads)
      s.click(button('Merge')).expect(dialog).toExist()
      s.resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(problem)
        .toHaveText(message)
        .expect(dialog)
        .toExist()
        .expect(chooser)
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
      s.click(Locator.attr('data-pr-merge-cancel')).expect(dialog).toBeAbsent().expectNone()
      s.click(fix)
        .expectExact(readLinkedThreads)
        .expect(problem)
        .toBeAbsent()
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, prompt))
        .expect(problem)
        .toBeAbsent()
        .expectNone()
    }),
  )

  it.effect('says why a new thread did not start beside the button, opens nothing, and lets a second press try again', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }))
      const message = 'No NOTREcode project has this branch as its origin.'
      s.click(button('Fix in new thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread)
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: { _tag: 'NoCheckout', message } }))
        .expect(inThread('thread-1', Locator.attr('data-pr-handoff-problem', 'thread-1')))
        .toHaveText(message)
        .expect(inThread('thread-1', button('Fix in new thread')))
        .toHaveAttribute('aria-busy', 'false')
        .expectNone()
      expect(s.current.emitted).toEqual([])

      s.click(inThread('thread-1', button('Fix in new thread')))
        .expectExact(readLinkedThreads)
        .resolve(
          ReadPullRequestLinkedThreads,
          PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure: new PullRequestLinkedThreadsUnreadable({ message: 'away' }) }),
        )
    }),
  )

  it.effect('says why a new thread failed beside the button, opens nothing, and lets a second press try again', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }))
      s.click(button('Fix in new thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread)
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.FailedStartPullRequestThread({ message: 'Lost the connection to NOTREcode' }))
        .expect(inThread('thread-1', Locator.attr('data-pr-handoff-problem', 'thread-1')))
        .toHaveText('Lost the connection to NOTREcode')
        .expect(inThread('thread-1', button('Fix in new thread')))
        .toHaveAttribute('aria-busy', 'false')
        .expectNone()
      expect(s.current.emitted).toEqual([])

      s.click(inThread('thread-1', button('Fix in new thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread)
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.FailedStartPullRequestThread({ message: 'stop' }))
    }),
  )

  it.effect('still adds the prompt to a new thread it could not link, and says it is not linked', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const s = yield* conversationScene(makePullRequestActivity({ comments: [comment] }))
      const prompt = fixFindingPrompt(detail, { url: comment.url, place: null, diffHunk: null, comments: [comment], unread: false })
      const linkFailure = 'GitHub could not be read: timeout'
      s.click(inRemark('comment-1', button('Fix in new thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: { ...startedThread, linkFailure } }))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't9' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't9', title: '#7 Add the merge queue' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't9' } }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText(`Start thread: The thread started, but is not linked to this pull request: ${linkFailure}`)
        .expect(inRemark('comment-1', HtmlLocator.role('status')))
        .toHaveText('The prompt was added to the message box of “#7 Add the merge queue”: review it there, then send it.')
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
    }),
  )

  it.effect('says under the remark why a fetch was refused, keeps its text, and starts a thread on a second press', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const message = "NOTREcode could not fetch origin in /work/octo-repo: error: unknown option `no-color'"
      const prompt = fixFindingPrompt(detail, { url: comment.url, place: null, diffHunk: null, comments: [comment], unread: false })
      const s = yield* conversationScene(makePullRequestActivity({ comments: [comment] }))
      const fix = inRemark('comment-1', button('Fix in new thread'))
      const problem = inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1'))
      const remarkBody = inRemark('comment-1', Locator.attr('data-pr-remark-body'))
      s.click(fix)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: { _tag: 'StartFailed', message } }))
        .expect(problem)
        .toHaveText(message)
        .expect(remarkBody)
        .toHaveText(comment.body)
        .expectNone()
      expect(s.current.emitted).toEqual([])

      s.click(fix)
        .expectExact(readLinkedThreads)
        .expect(problem)
        .toBeAbsent()
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't9' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't9', title: '#7 Add the merge queue' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't9' } }),
        )
        .expect(problem)
        .toBeAbsent()
        .expect(remarkBody)
        .toHaveText(comment.body)
        .expect(inRemark('comment-1', HtmlLocator.role('status')))
        .toHaveText('The prompt was added to the message box of “#7 Add the merge queue”: review it there, then send it.')
        .resolve(ReadPullRequestLinkedThreads, handoffRead([linkedThread('t9', '#7 Add the merge queue', '2026-12-14T09:00:00Z')]))
    }),
  )

  it.effect('adds a comment’s discussion to a new thread, with the context in its message box and the note beside the comment', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [makePullRequestComment()] })
      const prompt = discussionPromptOf(activity, 'comment-1')
      const s = yield* conversationScene(activity)
      s.click(inRemark('comment-1', button('Add to new thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .emitted(...threadHandoff({ threadId: 't9', title: '#7 Add the merge queue' }, prompt))
        .expect(inRemark('comment-1', HtmlLocator.role('status')))
        .toHaveText('The discussion was added to the message box of “#7 Add the merge queue”: write your question there, then send it.')
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .resolve(ReadPullRequestLinkedThreads, handoffRead([linkedThread('t9', '#7 Add the merge queue', '2026-12-13T09:00:00Z')]))
    }),
  )

  it.effect('adds a thread’s discussion to the one linked thread, naming it in the note and saying when later comments are left out', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({ nextCommentsCursor: 'c1' })
      const activity = makePullRequestActivity({ threads: [thread] })
      const prompt = discussionPromptOf(activity, 'thread-1')
      const s = yield* conversationScene(activity, [queueMerges])
      s.click(inThread('thread-1', button('Add to thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, prompt))
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText(
          'The discussion was added to the message box of “Queue merges”: write your question there, then send it. It says that later comments of this thread are not in it.',
        )
        .expectNone()
    }),
  )

  it.effect('says in the note when a fix handoff was too long to hold everything', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({ comments: [makePullRequestComment({ id: 'thread-comment-1', body: '😀'.repeat(40_000) })] })
      const activity = makePullRequestActivity({ threads: [thread] })
      const prompt = fixPromptOf(activity, 'thread-1')
      const s = yield* conversationScene(activity, [queueMerges])
      s.click(inThread('thread-1', button('Fix in thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, prompt))
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText(
          'The prompt was added to the message box of “Queue merges”: review it there, then send it. It was too long to hold everything: it says what is missing.',
        )
        .expectNone()
    }),
  )

  it.effect('says in the note when a discussion handoff was too long to hold everything', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({ comments: [makePullRequestComment({ id: 'thread-comment-1', body: '😀'.repeat(40_000) })] })
      const activity = makePullRequestActivity({ threads: [thread] })
      const prompt = discussionPromptOf(activity, 'thread-1')
      const s = yield* conversationScene(activity, [queueMerges])
      s.click(inThread('thread-1', button('Add to thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, prompt))
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText(
          'The discussion was added to the message box of “Queue merges”: write your question there, then send it. It was too long to hold everything: it says what is missing.',
        )
        .expectNone()
    }),
  )

  it.effect('says under the discussion button that nothing was added when the answer arrives behind another dialog', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const s = yield* conversationScene(activity, [queueMerges])
      const add = inThread('thread-1', button('Add to thread'))
      const problem = inThread('thread-1', Locator.attr('data-pr-handoff-problem', 'thread-1'))
      const dialog = Locator.attr('data-pr-merge-dialog')
      s.click(add).expectExact(readLinkedThreads)
      s.click(button('Merge')).expect(dialog).toExist()
      s.resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(problem)
        .toHaveText('Nothing was added, because another dialog was open. Press the button again.')
        .expect(dialog)
        .toExist()
        .expect(chooser)
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('chooses which of several linked threads gets a discussion and adds it to the picked thread’s message box', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const prompt = discussionPromptOf(activity, 'thread-1')
      const s = yield* conversationScene(activity, [newestThread, queueMerges])
      s.expect(inThread('thread-1', button('Add to thread')))
        .toHaveAttribute('aria-haspopup', 'dialog')
        .click(inThread('thread-1', button('Add to thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .emitted(...threadHandoff(newestThread, prompt))
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText('The discussion was added to the message box of “Rework the queue”: write your question there, then send it.')
        .expectNone()
    }),
  )

  it.effect('shows that the chosen thread is gone beside the discussion and opens or types nothing', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const s = yield* conversationScene(activity, [newestThread, queueMerges])
      s.click(inThread('thread-1', button('Add to thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(inThread('thread-1', Locator.attr('data-pr-handoff-problem', 'thread-1')))
        .toHaveText('“Rework the queue” is no longer linked to this pull request, so nothing was added. Press the button again.')
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('creates no thread when Add to thread is pressed and none is linked any more, says so beside the comment, and starts one on the next press', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [makePullRequestComment()] })
      const prompt = discussionPromptOf(activity, 'comment-1')
      const s = yield* conversationScene(activity, [queueMerges])
      s.click(inRemark('comment-1', button('Add to thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expect(inRemark('comment-1', Locator.attr('data-pr-handoff-problem', 'comment-1')))
        .toHaveText('No thread is linked to this pull request any more. Press again to start one.')
        .expect(inRemark('comment-1', button('Add to new thread')))
        .toExist()
        .expectNone()
      expect(s.current.emitted).toEqual([])

      s.click(inRemark('comment-1', button('Add to new thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .emitted(...threadHandoff({ threadId: 't9', title: '#7 Add the merge queue' }, prompt))
        .resolve(ReadPullRequestLinkedThreads, handoffRead([linkedThread('t9', '#7 Add the merge queue', '2026-12-13T09:00:00Z')]))
    }),
  )

  it.effect('ignores a press on one handoff button while the other runs, in either order', () =>
    Effect.gen(function* () {
      const comment = makePullRequestComment()
      const activity = makePullRequestActivity({ comments: [comment] })
      const fixPrompt = fixFindingPrompt(detail, { url: comment.url, place: null, diffHunk: null, comments: [comment], unread: false })
      const discussionPrompt = discussionPromptOf(activity, 'comment-1')
      const fixing = yield* conversationScene(activity, [queueMerges])
      fixing
        .click(inRemark('comment-1', button('Fix in thread')))
        .expectExact(readLinkedThreads)
        .expect(inRemark('comment-1', button('Add to thread')))
        .toHaveAttribute('aria-disabled', 'true')
        .click(inRemark('comment-1', button('Add to thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, fixPrompt))

      const adding = yield* conversationScene(activity, [queueMerges])
      adding
        .click(inRemark('comment-1', button('Add to thread')))
        .expectExact(readLinkedThreads)
        .expect(inRemark('comment-1', button('Fix in thread')))
        .toHaveAttribute('aria-disabled', 'true')
        .click(inRemark('comment-1', button('Fix in thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, discussionPrompt))
    }),
  )

  it.effect('shows the add discussion button on resolved discussions and hides it on an empty comment', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'empty', body: '   ' }), makePullRequestComment({ id: 'comment-1' })],
        threads: [makeReviewThread({ isResolved: true })],
      })
      const s = yield* conversationScene(activity, [queueMerges])
      s.expect(inRemark('empty', Locator.attr('data-pr-add-discussion')))
        .toBeAbsent()
        .expect(inRemark('comment-1', button('Add to thread')))
        .toExist()
        .expect(inThread('thread-1', button('Add to thread')))
        .toBeAbsent()
        .click(inThread('thread-1', Locator.attr('aria-expanded')))
        .expect(inThread('thread-1', button('Add to thread')))
        .toExist()
        .expect(inThread('thread-1', Locator.attr('data-pr-add-discussion', 'thread-1')))
        .toExist()
    }),
  )

  it.effect('finds a reviewer and requests their review from the Summary line', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      const grace = { login: 'grace', kind: 'person', name: 'Grace', avatarUrl: null, isRequested: false } as const
      const found = (isRequested: boolean) =>
        reviewing(ReviewMessage.SucceededFindReviewers({ output: { _tag: 'Found', reviewers: { candidates: [{ ...grace, isRequested }], truncated: false } } }))
      s.click(button('Choose reviewers'))
        .expectExact(searchFor(''))
        .resolve(FindPullRequestReviewers, found(false))
        .type(inPicker('searchbox', 'Search people and teams'), 'gra')
        .expectExact(searchFor('gra'))
        .resolve(FindPullRequestReviewers, found(false))

      const write = { _tag: 'SetReviewerRequested', reviewer: { login: 'grace', kind: 'person' }, requested: true } as const
      s.click(inPicker('button', 'Request a review from grace')).expectExact(written(write)).resolve(WritePullRequestReview, accepted(write))
      settleConversationAgain(s, makePullRequestActivity())
        .resolve(FindPullRequestReviewers, found(true))
        .expect(inPicker('button', 'Remove the review request to grace'))
        .toExist()
    }),
  )
})

describe('Pull request panel: fix all open remarks', () => {
  it.effect(
    'shows Fix all open remarks above the conversation and the diff, counts only unresolved threads, and hides it on the summary, before the conversation is read and with no open remark',
    () =>
      Effect.gen(function* () {
        const activity = activityWithOpenRemarks()
        const summary = yield* panelScene()
        summary.expect(fixAllButton).toBeAbsent()

        const loading = yield* panelScene()
        const loadingConversation = loading.click(button('Discussion'))
        loadingConversation.expect(fixAllButton).toBeAbsent()
        const conversation = settleActivityRead(loadingConversation, activity)
        conversation
          .expect(fixAllButton)
          .toHaveText('Fix 2 open remarks in new thread')
          .expect(fixAllButton)
          .toHaveAttribute(
            'data-tip',
            "Starts a thread on this pull request's branch and puts the 2 open remarks in its message box, for you to review and send",
          )

        const diff = yield* filesScene({ activity })
        diff.expect(fixAllButton).toHaveText('Fix 2 open remarks in new thread')

        const resolved = yield* conversationScene(
          makePullRequestActivity({
            comments: [makePullRequestComment({ id: 'general', body: 'General comment words' })],
            reviews: [makeSubmittedReview({ id: 'summary', body: 'Review summary words' })],
            threads: [remarkThread('thread-3', 'src/old.ts', 'Resolved remark', { isResolved: true })],
          }),
        )
        resolved.expect(fixAllButton).toBeAbsent()
        resolved.expect(fixAllArea).toBeAbsent()
      }),
  )

  it.effect('shows the no-open-remark problem under the area when the last thread is resolved before the linked threads answer with one linked thread', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const resolvedActivity = makePullRequestActivity({ threads: [{ ...openThread, isResolved: true }] })
      const s = yield* conversationScene(openActivity, [queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(resolvedActivity) }))
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(fixAllButton)
        .toBeAbsent()
        .expect(fixAllProblem)
        .toHaveText('No open remark is left on this pull request.')
        .expect(fixAllProblem)
        .toHaveAttribute('role', 'alert')
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('shows the no-open-remark problem when the last thread is resolved while the chooser for several linked threads is open', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const resolvedActivity = makePullRequestActivity({ threads: [{ ...openThread, isResolved: true }] })
      const s = yield* conversationScene(openActivity, [newestThread, queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
        .expect(fixAllButton)
        .toExist()
        .subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(resolvedActivity) }))
        .expect(chooser)
        .toExist()
        .expect(fixAllArea)
        .toBeAbsent()
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expect(fixAllButton)
        .toBeAbsent()
        .expect(fixAllProblem)
        .toHaveText('No open remark is left on this pull request.')
        .expect(fixAllProblem)
        .toHaveAttribute('role', 'alert')
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('shows the no-open-remark problem when the last thread is resolved after a choice and before the links read answers', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const resolvedActivity = makePullRequestActivity({ threads: [{ ...openThread, isResolved: true }] })
      const s = yield* conversationScene(openActivity, [newestThread, queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expectExact(readLinkedThreads)
        .subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(resolvedActivity) }))
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expect(fixAllButton)
        .toBeAbsent()
        .expect(fixAllProblem)
        .toHaveText('No open remark is left on this pull request.')
        .expect(fixAllProblem)
        .toHaveAttribute('role', 'alert')
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('shows under Fix all remarks that the chosen thread is gone and opens or types nothing', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const s = yield* conversationScene(openActivity, [newestThread, queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(fixAllButton)
        .toExist()
        .expect(fixAllProblem)
        .toHaveText('“Rework the queue” is no longer linked to this pull request, so nothing was added. Press the button again.')
        .expect(fixAllProblem)
        .toHaveAttribute('role', 'alert')
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('hides the area after a successful hand-over once the last thread is resolved', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const resolvedActivity = makePullRequestActivity({ threads: [{ ...openThread, isResolved: true }] })
      const prompt = fixAllPromptOf(openActivity)
      const s = yield* conversationScene(openActivity, [queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, prompt))
        .expect(fixAllArea)
        .toExist()
        .subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(resolvedActivity) }))
        .expect(fixAllArea)
        .toBeAbsent()
        .expectNone()
    }),
  )

  it.effect('hides the no-open-remark message and brings the button back when a new activity read shows an open remark', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const resolvedActivity = makePullRequestActivity({ threads: [{ ...openThread, isResolved: true }] })
      const s = yield* conversationScene(openActivity, [queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(resolvedActivity) }))
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(fixAllProblem)
        .toHaveText('No open remark is left on this pull request.')
        .expect(fixAllButton)
        .toBeAbsent()
        .subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(openActivity) }))
        .expect(fixAllButton)
        .toExist()
        .expect(fixAllProblem)
        .toBeAbsent()
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('alert')))
        .toBeAbsent()
        .expectNone()
    }),
  )

  it.effect('hides the no-open-remark message and brings the button back when the remark is reopened on the page', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const resolvedActivity = makePullRequestActivity({ threads: [{ ...openThread, isResolved: true }] })
      const reopen = { _tag: 'SetThreadResolved', threadId: 'thread-1', resolved: false } as const
      const s = yield* conversationScene(openActivity, [queueMerges])
      const afterAnswer = s
        .click(fixAllButton)
        .expectExact(readLinkedThreads)
        .subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(resolvedActivity) }))
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(fixAllProblem)
        .toHaveText('No open remark is left on this pull request.')
        .expect(fixAllButton)
        .toBeAbsent()
      afterAnswer
        .click(inThread('thread-1', Locator.attr('aria-expanded')))
        .expect(inThread('thread-1', button('Reopen')))
        .toExist()
        .click(inThread('thread-1', button('Reopen')))
        .expectExact(written(reopen))
        .resolve(WritePullRequestReview, accepted(reopen))
      settleConversationAgain(afterAnswer, openActivity)
        .expect(fixAllButton)
        .toExist()
        .expect(fixAllProblem)
        .toBeAbsent()
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('alert')))
        .toBeAbsent()
        .expectNone()
    }),
  )

  it.effect('keeps another problem under Fix all remarks while an open remark is on the page', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [remarkThread('thread-1', 'src/queue.ts', 'Why open?')] })
      const failure = new PullRequestLinkedThreadsUnreadable({ message: 'away' })
      const s = yield* conversationScene(activity, [queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ failure }))
        .expect(fixAllButton)
        .toExist()
        .expect(fixAllProblem)
        .toHaveText('The linked threads could not be read: away')
        .expect(fixAllProblem)
        .toHaveAttribute('role', 'alert')
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('says under Fix all remarks that nothing was added when the answer arrives behind another dialog', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [remarkThread('thread-1', 'src/queue.ts', 'Why open?')] })
      const s = yield* conversationScene(activity, [queueMerges])
      const dialog = Locator.attr('data-pr-merge-dialog')
      s.click(fixAllButton).expectExact(readLinkedThreads)
      s.click(button('Merge')).expect(dialog).toExist()
      s.resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(fixAllButton)
        .toExist()
        .expect(fixAllProblem)
        .toHaveText('Nothing was added, because another dialog was open. Press the button again.')
        .expect(fixAllProblem)
        .toHaveAttribute('role', 'alert')
        .expect(dialog)
        .toExist()
        .expect(chooser)
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('hides the whole area when the last remark is resolved after another dialog blocked the handover and closed', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const resolvedActivity = makePullRequestActivity({ threads: [{ ...openThread, isResolved: true }] })
      const s = yield* conversationScene(openActivity, [queueMerges])
      const dialog = Locator.attr('data-pr-merge-dialog')
      s.click(fixAllButton).expectExact(readLinkedThreads)
      s.click(button('Merge')).expect(dialog).toExist()
      s.resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(fixAllProblem)
        .toHaveText('Nothing was added, because another dialog was open. Press the button again.')
        .expect(fixAllArea)
        .toExist()
        .expect(fixAllButton)
        .toExist()
        .expect(dialog)
        .toExist()
      s.click(Locator.attr('data-pr-merge-cancel')).expect(dialog).toBeAbsent().expectNone()
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(resolvedActivity) }))
        .expect(fixAllArea)
        .toBeAbsent()
        .expect(fixAllProblem)
        .toBeAbsent()
        .expect(fixAllButton)
        .toBeAbsent()
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('alert')))
        .toBeAbsent()
        .expectNone()
    }),
  )

  it.effect('says in the note when fixing all open remarks was too long to hold everything', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({
        threads: [
          makeReviewThread({
            comments: [makePullRequestComment({ id: 'thread-comment-1', body: '😀'.repeat(40_000) })],
          }),
        ],
      })
      const prompt = fixAllPromptOf(activity)
      const s = yield* conversationScene(activity, [queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, prompt))
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toHaveText(
          'The open remarks were added to the message box of “Queue merges”: review them there, then send. It was too long to hold everything: it says what is missing.',
        )
        .expectNone()
    }),
  )

  it.effect('says no open remark is left among those read when a read still leaves remarks missing before the linked threads answer', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const missingActivity = makePullRequestActivity({ threadsTruncated: true, threads: [] })
      const s = yield* conversationScene(openActivity, [queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(missingActivity) }))
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .expect(fixAllButton)
        .toBeAbsent()
        .expect(fixAllProblem)
        .toHaveText('No open remark is left among those read from the forge. Some were not read: look for them on the pull request’s page.')
        .expect(fixAllProblem)
        .toHaveAttribute('role', 'alert')
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('says no open remark is left among those read when a thread chosen in the dialog is the last and an unread discussion has nothing to quote', () =>
    Effect.gen(function* () {
      const openThread = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const openActivity = makePullRequestActivity({ threads: [openThread] })
      const hiddenOnlyUnread = makePullRequestActivity({
        threads: [
          makeReviewThread({
            id: 'hidden-only',
            path: 'src/hidden.ts',
            comments: [makePullRequestComment({ id: 'hidden-only-comment', body: 'Hidden remark', isHidden: true })],
            nextCommentsCursor: 'more',
          }),
        ],
      })
      const s = yield* conversationScene(openActivity, [newestThread, queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
        .subscription('refetch-signals', PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(hiddenOnlyUnread) }))
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expect(fixAllButton)
        .toBeAbsent()
        .expect(fixAllProblem)
        .toHaveText('No open remark is left among those read from the forge. Some were not read: look for them on the pull request’s page.')
        .expect(fixAllProblem)
        .toHaveAttribute('role', 'alert')
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toBeAbsent()
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('adds every open remark to a new thread’s message box from the conversation, opens the thread and names it in the note', () =>
    Effect.gen(function* () {
      const activity = activityWithOpenRemarks()
      const prompt = fixAllPromptOf(activity)
      const s = yield* conversationScene(activity)
      s.expect(fixAllButton)
        .toHaveText('Fix 2 open remarks in new thread')
        .click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expectExact(StartPullRequestThread.make({ pullRequest: target, prompt }))
        .resolve(StartPullRequestThread, PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ output: startedThread }))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .emitted(...threadHandoff({ threadId: 't9', title: '#7 Add the merge queue' }, prompt))
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toHaveText('2 open remarks were added to the message box of “#7 Add the merge queue”: review them there, then send.')
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .resolve(ReadPullRequestLinkedThreads, handoffRead([linkedThread('t9', '#7 Add the merge queue', '2026-12-13T09:00:00Z')]))
        .expect(fixAllButton)
        .toHaveText('Fix 2 open remarks in thread')
    }),
  )

  it.effect('adds the open remarks to the one linked thread from the diff, with the singular count and the exact prompt', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({
        threads: [remarkThread('thread-1', 'src/queue.ts', 'Why open?'), remarkThread('thread-3', 'src/old.ts', 'Resolved remark', { isResolved: true })],
      })
      const prompt = fixAllPromptOf(activity)
      const s = yield* filesScene({ activity, threads: [queueMerges] })
      s.expect(fixAllButton)
        .toHaveText('Fix 1 open remark in thread')
        .expect(fixAllButton)
        .toHaveAttribute('data-tip', 'Puts the 1 open remark in the message box of “Queue merges”, for you to review and send')
        .click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, prompt))
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toHaveText('1 open remark was added to the message box of “Queue merges”: review it there, then send.')
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expectNone()
    }),
  )

  it.effect('hides quick approval and cancels its waiting confirmation behind the handoff chooser and merge dialog, sending nothing', () =>
    Effect.gen(function* () {
      const chooserScene = yield* conversationScene(activityWithOpenRemarks(), [newestThread, queueMerges])
      chooserScene.click(button('Approve')).expectNone()
      chooserScene.expect(button('Confirm approve?')).toExist()
      chooserScene
        .click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
        .expectNone()
      chooserScene.expect(button('Confirm approve?')).toBeAbsent()
      chooserScene.expect(button('Approve')).toBeAbsent()
      chooserScene.expect(Locator.attr('data-pr-quick-approval')).toBeAbsent()
      chooserScene.click(inHandoffChooser('button', 'Cancel')).expect(chooser).toBeAbsent().expectNone()
      chooserScene.expect(button('Confirm approve?')).toBeAbsent()
      chooserScene.expect(button('Approve')).toExist()

      const mergeScene = yield* conversationScene(makePullRequestActivity(), [queueMerges])
      const dialog = Locator.attr('data-pr-merge-dialog')
      mergeScene.click(button('Approve')).expectNone()
      mergeScene.expect(button('Confirm approve?')).toExist()
      mergeScene.click(button('Merge')).expect(dialog).toExist().expectNone()
      mergeScene.expect(button('Confirm approve?')).toBeAbsent()
      mergeScene.expect(button('Approve')).toBeAbsent()
      mergeScene.expect(Locator.attr('data-pr-quick-approval')).toBeAbsent()
      mergeScene.click(Locator.attr('data-pr-merge-cancel')).expect(dialog).toBeAbsent().expectNone()
      mergeScene.expect(button('Confirm approve?')).toBeAbsent()
      mergeScene.expect(button('Approve')).toExist()
    }),
  )

  it.effect('opens a chooser for several linked threads when fixing all open remarks and adds the prompt to the picked thread', () =>
    Effect.gen(function* () {
      const activity = activityWithOpenRemarks()
      const prompt = fixAllPromptOf(activity)
      const s = yield* conversationScene(activity, [newestThread, queueMerges])
      s.expect(fixAllButton)
        .toHaveText('Fix 2 open remarks in thread')
        .expect(fixAllButton)
        .toHaveAttribute('aria-haspopup', 'dialog')
        .expect(fixAllButton)
        .toHaveAttribute('data-tip', 'Choose which of the 2 linked threads gets the 2 open remarks')
        .click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
        .click(Locator.inside(chooser, Locator.attr('data-pr-handoff-thread', 't2')))
        .expect(chooser)
        .toBeAbsent()
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .emitted(...threadHandoff(newestThread, prompt))
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toHaveText('2 open remarks were added to the message box of “Rework the queue”: review them there, then send.')
        .expectNone()
    }),
  )

  it.effect('creates no thread when Fix all remarks in thread is pressed and none is linked any more, and says so under the button', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [remarkThread('thread-1', 'src/queue.ts', 'Why open?')] })
      const s = yield* conversationScene(activity, [queueMerges])
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([]))
        .expect(fixAllProblem)
        .toHaveText('No thread is linked to this pull request any more. Press again to start one.')
        .expect(fixAllButton)
        .toHaveText('Fix 1 open remark in new thread')
        .expectNone()
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('ignores a press on either Fix all remarks or a review handoff while the other runs', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const allPrompt = fixAllPromptOf(activity)
      const allFirst = yield* conversationScene(activity, [queueMerges])
      allFirst
        .click(fixAllButton)
        .expectExact(readLinkedThreads)
        .expect(inThread('thread-1', button('Fix in thread')))
        .toHaveAttribute('aria-disabled', 'true')
        .click(inThread('thread-1', button('Fix in thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, allPrompt))

      const findingFirst = yield* conversationScene(activity, [queueMerges])
      findingFirst
        .click(inThread('thread-1', button('Fix in thread')))
        .expectExact(readLinkedThreads)
        .expect(fixAllButton)
        .toHaveAttribute('aria-disabled', 'true')
        .click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, queueMergesPrompt))
    }),
  )

  it.effect('says in the tip, prompt and note when remarks were not read from the forge, and says in the note when one finding is unread', () =>
    Effect.gen(function* () {
      const missingActivity = makePullRequestActivity({
        threadsTruncated: true,
        threads: [remarkThread('thread-1', 'src/queue.ts', 'Why open?')],
      })
      const missing = yield* conversationScene(missingActivity, [queueMerges])
      missing
        .expect(fixAllButton)
        .toHaveAttribute(
          'data-tip',
          'Puts the 1 open remark in the message box of “Queue merges”, for you to review and send. Some remarks were not read from the forge; the message says so.',
        )
        .click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, fixAllPromptOf(missingActivity)))
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toHaveText('1 open remark was added to the message box of “Queue merges”: review it there, then send. It says what was not read from the forge.')
        .expectNone()

      const unreadActivity = makePullRequestActivity({
        threads: [remarkThread('thread-1', 'src/queue.ts', 'Why open?', { nextCommentsCursor: 'c1' })],
      })
      const unread = yield* conversationScene(unreadActivity, [queueMerges])
      unread
        .expect(fixAllButton)
        .toHaveAttribute('data-tip', 'Puts the 1 open remark in the message box of “Queue merges”, for you to review and send')
        .click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, fixAllPromptOf(unreadActivity)))
        .expect(Locator.inside(fixAllArea, HtmlLocator.role('status')))
        .toHaveText('1 open remark was added to the message box of “Queue merges”: review it there, then send. It says what was not read from the forge.')
        .expectNone()
    }),
  )
})

describe('Pull request panel: review of the diff', () => {
  it.effect('shows each thread under its line, and an outdated one apart', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({
        activity: makePullRequestActivity({ threads: [makeReviewThread(), makeReviewThread({ id: 'gone', line: null, isOutdated: true })] }),
      })
      s.expect(Locator.inside(Locator.attr('data-diff-under-line'), Locator.attr('data-pr-thread', 'thread-1')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-diff-leftovers'), Locator.attr('data-pr-thread', 'gone')))
        .toExist()
        .expect(Locator.attr('data-diff-comments'))
        .toHaveText('2 comments')
    }),
  )

  it.effect('lets a thread in the diff hand over to its linked thread, adding the prompt to its message box', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({
        activity: makePullRequestActivity({ threads: [makeReviewThread()] }),
        threads: [queueMerges],
      })
      s.expect(inThread('thread-1', button('Fix in thread')))
        .toExist()
        .click(inThread('thread-1', button('Fix in thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, queueMergesPrompt))
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText('The prompt was added to the message box of “Queue merges”: review it there, then send it.')
        .expectNone()
    }),
  )

  it.effect('lets a thread in the diff add its discussion to its linked thread, adding the context to its message box', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const prompt = discussionPromptOf(activity, 'thread-1')
      const s = yield* filesScene({ activity, threads: [queueMerges] })
      s.expect(inThread('thread-1', button('Add to thread')))
        .toExist()
        .click(inThread('thread-1', button('Add to thread')))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, prompt))
        .expect(inThread('thread-1', HtmlLocator.role('status')))
        .toHaveText('The discussion was added to the message box of “Queue merges”: write your question there, then send it.')
        .expectNone()
    }),
  )

  it.effect('hides the handoff button on a merged or closed pull request in the conversation and the diff', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const ended = [
        makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: FIXTURE_HEAD_SHA, state: 'merged', mergedAt: '2026-12-10T09:00:00Z' }),
        makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: FIXTURE_HEAD_SHA, state: 'closed', closedAt: '2026-12-10T09:00:00Z' }),
      ]
      for (const detail of ended) {
        const panel = yield* panelSceneOf(detail, [queueMerges])
        const conversation = settleActivityRead(panel.click(button('Discussion')), activity)
        conversation.expect(Locator.attr('data-pr-fix-finding')).toBeAbsent()
        conversation.expect(Locator.attr('data-pr-add-discussion')).toBeAbsent()
        conversation.expect(fixAllButton).toBeAbsent()
        const diff = yield* filesScene({ detail, activity, threads: [queueMerges] })
        diff.expect(Locator.attr('data-pr-fix-finding')).toBeAbsent()
        diff.expect(Locator.attr('data-pr-add-discussion')).toBeAbsent()
        diff.expect(fixAllButton).toBeAbsent()
      }
    }),
  )

  it.effect('counts every comment of a file beside its name, the ones not sent yet included', () =>
    Effect.gen(function* () {
      const threads = [
        makeReviewThread({ comments: ['one', 'two'].map(id => makePullRequestComment({ id })) }),
        makeReviewThread({ id: 'thread-2', line: 1 }),
        makeReviewThread({ id: 'elsewhere', path: 'src/other.ts' }),
      ]
      const s = yield* filesScene({ activity: makePullRequestActivity({ threads }), drafts: keptOnAddedLine })
      s.expect(fileCommentCount).toHaveText('4 comments')

      const single = yield* filesScene({ drafts: keptOnAddedLine })
      single.expect(fileCommentCount).toHaveText('1 comment')
    }),
  )

  it.effect('says a file has more comments than counted until the rest of its threads is read', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread({ nextCommentsCursor: 'c1' })] })
      const s = yield* filesScene({ activity })
      s.expect(fileCommentCount).toHaveText('1+ comments')
      s.click(button('Load more comments')).resolve(ReadReviewThreadComments, threadPageRead('c1', ['second', 'third'], 'c2'))
      s.expect(fileCommentCount).toHaveText('3+ comments')
      s.click(button('Load more comments')).resolve(ReadReviewThreadComments, threadPageRead('c2', ['fourth'], null))
      s.expect(fileCommentCount).toHaveText('4 comments')

      const cut = yield* filesScene({ activity: makePullRequestActivity({ threads: [makeReviewThread()], threadsTruncated: true }) })
      cut.expect(fileCommentCount).toHaveText('1+ comments')

      const commentsCut = yield* filesScene({
        activity: makePullRequestActivity({ threads: [makeReviewThread()], truncated: true, threadsTruncated: false }),
      })
      commentsCut.expect(fileCommentCount).toHaveText('1 comment')
    }),
  )

  it.effect('keeps a comment written on lines until the review is submitted with it', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      s.click(button('Comment on removed line 2'))
        .resolve(...focused)
        .type(textbox('Comment on removed line 2'), 'Why open?')
        .fire(button('Comment on line 2'), 'click', shiftClick)
        .resolve(...focused)
        .expect(textbox('Comment on lines removed 2 to 2'))
        .toHaveValue('Why open?')
        .expect(Locator.attr('data-pr-review-form', 'Line'))
        .toExist()
        .expect(Locator.attr('data-pr-review-label'))
        .toHaveText('Lines removed 2 to 2')
        .click(button('Add to review'))
        .expectNone()
        .expect(Locator.attr('data-pr-kept-comment', 'placed'))
        .toExist()
        .expect(Locator.attr('data-pr-review-bar'))
        .toHaveAttribute('data-pr-review-bar', '1')

      const write = {
        _tag: 'SubmitReview',
        verdict: 'request-changes',
        body: 'One question.',
        comments: [{ anchor: { path: 'src/queue.ts', start: { side: 'old', line: 2 }, end: { side: 'new', line: 2 } }, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      s.click(Locator.inside(Locator.attr('data-pr-review-actions'), button('Submit review (1)')))
        .change(Locator.attr('value', 'request-changes'), { checked: true })
        .type(inSubmitDialog('textbox', 'Review summary'), 'One question.')
        .submit(submitForm)
        .expectExact(written(write))
        .resolve(WritePullRequestReview, accepted(write))
      settleFilesRead(settleConversationAgain(s, makePullRequestActivity()))
        .expect(Locator.attr('data-pr-submit-review'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-kept-comment'))
        .toBeAbsent()
    }),
  )

  it.effect('refuses a review of commits that are no longer the head, and loads the new ones without losing the drafts', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptOnAddedLine })
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: '',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(written(write))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: pushedHead } })),
        )
        .expect(Locator.attr('data-pr-review-problem'))
        .toHaveText('New commits were pushed since you read this diff.')

      loadNewCommits(s, inSubmitDialog('button', 'Load new commits'))
        .expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment')))
        .toHaveAttribute('data-pr-kept-comment', 'changed')
        .submit(submitForm)
        .expectExact(written({ ...write, expectedHeadSha: pushedHead }))
        .resolve(WritePullRequestReview, reviewing(ReviewMessage.FailedWriteReview({ pullRequest: target, write, message: 'NOTREcode is not reachable' })))
    }),
  )

  it.effect('keeps the review on the diff on screen when everything is read again after a push, until Load new commits is pressed', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptOnAddedLine })
      s.click(button('Submit review (1)')).expect(newCommitsNotice).toBeAbsent()
      settlePushRead(signalled(s))
        .expect(Locator.attr('data-diff-line', 'added'))
        .toHaveText(/open = true$/u)
        .expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice))
        .toHaveText(/New commits were pushed/u)
        .change(Locator.attr('value', 'approve'), { checked: true })
      const write = { ...approval, comments: [{ anchor: addedLine, body: 'Why open?' }] }
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.submit(submitForm).expectNone()
      settlePushRead(signalled(s))
        .expect(Locator.attr('data-diff-line', 'added'))
        .toHaveText(/open = true$/u)

      loadNewCommits(s, inSubmitDialog('button', 'Load new commits'))
        .expect(Locator.attr('data-diff-line', 'added'))
        .toHaveText(/open = null$/u)
        .expect(newCommitsNotice)
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment')))
        .toHaveAttribute('data-pr-kept-comment', 'changed')
        .submit(submitForm)
        .expectExact(written({ ...write, expectedHeadSha: pushedHead }))
        .resolve(WritePullRequestReview, accepted({ ...write, expectedHeadSha: pushedHead }))
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
    }),
  )

  it.effect('blocks the review at the commit on screen while newer commits are waiting, whatever the reads in between answered', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      settleDetailTimer(s, makeDetailOutcomePage({ _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' }))
      settleActivityRead(settleDetailTimer(s, makeFoundDetailPage(pushedDetail)), pushedActivity)
        .expect(newCommitsNotice)
        .toExist()
        .click(button('Submit review'))
        .change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.submit(submitForm).expectNone()
    }),
  )

  it.effect('keeps the diff and its commit when the diff cannot be read again', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      settleDetailReads(signalled(s), { detail: makeFoundDetailPage(detail) })
        .resolve(
          ReadPullRequestFiles,
          PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
            output: { _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' },
          }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('The changed files could not be read again: GitHub could not be read: answered 502')
        .expect(Locator.attr('data-diff-line', 'added'))
        .toHaveText(/open = true$/u)
      settleViewedReadOnly(s)
      s.click(button('Submit review'))
        .change(Locator.attr('value', 'approve'), { checked: true })
        .submit(submitForm)
        .expectExact(written(approval))
        .resolve(WritePullRequestReview, accepted(approval))
      settleFilesRead(settleConversationAgain(s, makePullRequestActivity()))
    }),
  )

  it.effect('marks a comment whose range or neighbouring lines changed, though its last line reads the same', () =>
    Effect.gen(function* () {
      const before = '@@ -1,2 +1,4 @@\n const size = 1\n+if (open) {\n+  drain()\n+}'
      const s = yield* filesScene({ files: [makePullRequestFile({ patch: before })] })
      s.click(button('Comment on line 4'))
        .resolve(...focused)
        .type(textbox('Comment on line 4'), 'Why?')
        .click(button('Add to review'))
      s.expect(Locator.attr('data-pr-kept-comment')).toHaveAttribute('data-pr-kept-comment', 'placed')
      settleActivityRead(settleDetailTimer(s, makeFoundDetailPage(pushedDetail)), pushedActivity)
      loadNewCommits(s, button('Load new commits'), makePullRequestFile({ patch: before.replace('drain()', 'drop()') }))
        .expect(Locator.attr('data-pr-kept-comment'))
        .toHaveAttribute('data-pr-kept-comment', 'changed')
    }),
  )

  it.effect('sends no review while a kept comment has a change not taken in, and leads to it', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptOnAddedLine })
      const submit = inSubmitDialog('button', 'Submit review')
      const box = textbox('Comment on line 2')
      s.click(button('Edit')).resolve(...focused)
      s.click(button('Submit review (1)')).expect(submit).toBeDisabled(false)
      s.click(inSubmitDialog('button', 'Cancel')).type(box, 'Why open by default?').click(button('Collapse all')).click(button('Submit review (1)'))
      s.expect(submit)
        .toBeDisabled()
        .expect(Locator.attr('data-pr-submit-blocked'))
        .toHaveText(/^You changed your comment on src\/queue\.ts, line 2/u)
        .submit(submitForm)
        .expectNone()
        .click(inSubmitDialog('button', 'Go to the comment'))
        .resolve(...focused)
        .expect(Locator.attr('data-pr-submit-review'))
        .toBeAbsent()
        .expect(box)
        .toHaveValue('Why open by default?')
        .click(button('Update comment'))
        .click(button('Submit review (1)'))
        .expect(submit)
        .toBeDisabled(false)
    }),
  )

  it.effect('draws the verdict tiles over native radio inputs', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      s.click(button('Submit review'))
      const radios = Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('input'))
      expect(s.all(radios).map(node => [node.attrs?.['type'], node.attrs?.['name'], node.attrs?.['value']])).toEqual([
        ['radio', 'pull-request-review-verdict', 'comment'],
        ['radio', 'pull-request-review-verdict', 'approve'],
        ['radio', 'pull-request-review-verdict', 'request-changes'],
      ])
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.text('Verdict'))).toExist()
    }),
  )

  it.effect('says beside Submit review what keeps it from being sent', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.click(button('Submit review'))
        .expect(blocked)
        .toHaveText(/^Write a summary, or comment on a line/u)
        .change(Locator.attr('value', 'request-changes'), { checked: true })
        .expect(blocked)
        .toHaveText(/^Write a summary that says what must change/u)
        .change(Locator.attr('value', 'approve'), { checked: true })
        .expect(blocked)
        .toBeAbsent()

      const unread = yield* panelScene()
      settleActivityRead(unread.click(button(/^Files changed/u)))
      settleViewedReadOnly(unread)
      unread
        .click(button('Submit review'))
        .change(Locator.attr('value', 'approve'), { checked: true })
        .expect(blocked)
        .toHaveText(/^The diff is still being read/u)
        .resolve(
          ReadPullRequestFiles,
          PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'NOTREcode is not reachable' }) }),
        )
        .expect(blocked)
        .toHaveText(/^The diff could not be read/u)
    }),
  )

  it.effect('announces what blocks sending in a live region that stays through changing reasons', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      const live = Locator.attr('id', 'pull-request-submit-blocked')
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.click(button('Submit review'))
        .expect(live)
        .toHaveAttribute('role', 'status')
        .expect(blocked)
        .toHaveText(/^Write a summary, or comment on a line/u)
      s.change(Locator.attr('value', 'request-changes'), { checked: true })
        .expect(live)
        .toHaveAttribute('role', 'status')
        .expect(blocked)
        .toHaveText(/^Write a summary that says what must change/u)
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(blocked).toBeAbsent()
      s.expect(live).toHaveAttribute('role', 'status')
      s.expect(live).toHaveAttribute('data-pr-submit-commit')
      s.expect(live).toHaveText(/^This review goes to commit /u)
    }),
  )

  it.effect('blocks a review holding a comment on lines the diff no longer shows, until it is removed', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptOnAddedLine, files: [makePullRequestFile({ path: 'src/other.ts' })] })
      const submit = inSubmitDialog('button', 'Submit review')
      s.expect(HtmlLocator.role('region', { name: 'Your comments on files no longer in this diff' }))
        .toExist()
        .click(Locator.inside(Locator.attr('data-pr-review-actions'), button('Submit review (1)')))
        .change(Locator.attr('value', 'approve'), { checked: true })
        .expect(submit)
        .toBeDisabled()
        .click(inSubmitDialog('button', 'Remove the comment on src/queue.ts, line 2'))
        .expect(submit)
        .toBeDisabled(false)
    }),
  )

  it.effect('gives the author of the pull request no verdict but a comment, and says when an approval does not count', () =>
    Effect.gen(function* () {
      const permissions = { comment: true, requestReviewers: true, approvalCounts: false }
      const own = yield* filesScene({ activity: makePullRequestActivity({ permissions: { ...permissions, verdicts: ['comment'] } }) })
      own.click(button('Submit review'))
      expect(own.all(Locator.attr('name', 'pull-request-review-verdict')).map(node => node.attrs?.['value'])).toEqual(['comment'])

      const outside = yield* filesScene({ activity: makePullRequestActivity({ permissions: { ...permissions, verdicts: ['comment', 'approve'] } }) })
      outside
        .click(button('Submit review'))
        .change(Locator.attr('value', 'approve'), { checked: true })
        .expect(Locator.attr('data-pr-approval-advisory'))
        .toExist()
    }),
  )
})

describe('Pull request panel: review actions', () => {
  const actions = Locator.attr('data-pr-review-actions')
  const threeKept: ReviewDrafts = {
    comments: [
      { anchor: addedLine, quote: addedLineQuote, body: 'Why open?' },
      { anchor: { path: 'src/other.ts', start: null, end: { side: 'new', line: 1 } }, quote: '', body: 'What is this?' },
      { anchor: { path: 'src/third.ts', start: null, end: { side: 'new', line: 1 } }, quote: '', body: 'And this?' },
    ],
    texts: [],
    closedTexts: [],
    unanswered: [],
  }
  const noVerdicts = makePullRequestActivity({
    permissions: { comment: true, verdicts: [], requestReviewers: true, approvalCounts: true },
  })
  const blocked = Locator.attr('data-pr-submit-blocked')
  const failureMarker = Locator.attr('data-pr-review-actions-failed')

  it.effect('shows the review rights failure in Summary, and brings Submit review back after Refresh', () =>
    Effect.gen(function* () {
      const s = yield* panelSceneWithFailedActivity()
      s.expect(failureMarker).toHaveText('Your review rights could not be read: NOTREcode is not reachable').expect(blocked).toBeAbsent()
      s.expect(button('Submit review')).toBeAbsent()
      s.click(button('Refresh'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail) })
      s.expect(failureMarker).toBeAbsent()
      s.expect(actions).toHaveAttribute('data-pr-review-actions', '0')
      s.expect(button('Submit review')).toExist()
    }),
  )

  it.effect('shows the review rights failure only in Summary, and reads activity again after leaving and choosing Summary', () =>
    Effect.gen(function* () {
      const message = 'NOTREcode is not reachable'
      const s = yield* panelSceneWithFailedActivity(message)
      const failure = failedActivityWrite(message)
      s.expect(failureMarker).toHaveText(`Your review rights could not be read: ${message}`)
      s.click(button('Discussion'))
      s.expect(failureMarker).toBeAbsent()
      s.resolve(ReadPullRequestActivity, failure)
      s.expect(failureMarker).toBeAbsent()
      s.click(button(/^Files changed/u))
      s.expect(failureMarker).toBeAbsent()
      s.resolve(ReadPullRequestActivity, failure)
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message }) }))
      settleViewedReadOnly(s)
      s.click(button('Summary')).expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      settleActivityRead(s)
      s.expect(failureMarker).toBeAbsent()
      s.expect(actions).toHaveAttribute('data-pr-review-actions', '0')
      s.expect(button('Submit review')).toExist()
    }),
  )

  it.effect('blocks a review when the diff read for the window is on a commit the page did not show, until Review ..., and never sends meanwhile', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.submit(submitForm).expectNone()
      s.click(inSubmitDialog('button', `Review ${pushedHead.slice(0, 7)}`))
      s.expect(blocked).toBeAbsent()
      const write = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: pushedHead } as const
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity })
    }),
  )

  it.effect('keeps the summary and verdict when See the changes opens Files changed from an OtherCommit block', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.change(Locator.attr('value', 'approve'), { checked: true }).type(inSubmitDialog('textbox', 'Review summary'), 'Ship it.')
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.click(inSubmitDialog('button', 'See the changes')).expect(Locator.attr('data-pr-submit-review')).toBeAbsent()
      settleViewedReadOnly(s, pushedHead)
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
      s.click(button('Submit review'))
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.expect(Locator.attr('value', 'approve')).toBeChecked()
      s.expect(blocked).toBeAbsent()
    }),
  )

  it.effect('does not block from Files changed on a loaded diff, nor when the diff is at the remembered commit', () =>
    Effect.gen(function* () {
      const files = yield* filesScene()
      files.click(button('Submit review')).change(Locator.attr('value', 'approve'), { checked: true })
      files.expect(blocked).toBeAbsent()

      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s)
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(blocked).toBeAbsent()

      const fromFiles = yield* filesScene()
      fromFiles.click(button('Summary')).expectNone()
      fromFiles.click(button('Submit review')).change(Locator.attr('value', 'approve'), { checked: true })
      fromFiles.expect(blocked).toBeAbsent()
    }),
  )

  it.effect('keeps OtherCommit after Cancel and reopening Summary when the detail read fails', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.FailedReadPullRequestDetail({
          failure: new PullRequestDetailUnreadable({ message: 'the connection dropped' }),
        }),
      )
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.click(inSubmitDialog('button', 'Cancel'))
      s.click(button('Submit review'))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.submit(submitForm).expectNone()
    }),
  )

  it.effect('keeps OtherCommit when the window closes before the diff at another commit arrives', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      s.click(inSubmitDialog('button', 'Cancel'))
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.FailedReadPullRequestDetail({
          failure: new PullRequestDetailUnreadable({ message: 'the connection dropped' }),
        }),
      )
      s.click(button('Submit review'))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.submit(submitForm).expectNone()
    }),
  )

  it.effect('settles on the commit a load brings when another commit arrives after an announced one', () =>
    Effect.gen(function* () {
      const s = yield* panelScene([], { drafts: keptWithSummary })
      s.click(button('Submit review (1)')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s)
      settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toExist()
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      const third = { ...detail, headSha: thirdHead }
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(third, PAGE_RECEIVED_AT + 2000), activity: pushedActivity }), [pushedFile], thirdHead)
      s.expect(blocked).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${thirdHead.slice(0, 7)}.`)
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled(false)
    }),
  )

  it.effect('keeps the button, count, verdicts and summary when re-reading activity fails over a Found page', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      s.click(button('Submit review (1)'))
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
      const failedPage = {
        answer: { _tag: 'ForgeRequestFailed' as const, host: target.host, forgeName: 'GitHub', message: 'answered 502' },
        receivedAtMillis: PAGE_RECEIVED_AT,
      }
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: failedPage }))
      s.expect(actions).toHaveAttribute('data-pr-review-actions', '1')
      s.expect(button('Submit review (1)')).toExist()
      expect(
        s.all(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('name', 'pull-request-review-verdict'))).map(node => node.attrs?.['value']),
      ).toEqual(['comment', 'approve', 'request-changes'])
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment'))).toExist()
      s.resolve(ReadPullRequestFiles, filesReadAt(pushedHead, [makePullRequestFile()]))
      s.click(inSubmitDialog('button', 'Cancel'))
      s.click(button('Discussion'))
      s.expect(Locator.inside(Locator.attr('aria-label', 'Discussion'), HtmlLocator.role('alert'))).toHaveText(
        'The discussion could not be read again: GitHub could not be read: answered 502',
      )
      settleActivityRead(s)
    }),
  )

  it.effect('says on the page when a closed window submission was pushed or refused, and clears it when accepted', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
      s.click(inSubmitDialog('button', 'Cancel'))
      s.expect(button('Submitting…')).toHaveAttribute('aria-busy', 'true')
      s.click(button('Submitting…'))
      s.expect(Locator.attr('data-pr-submit-review')).toExist()
      s.click(inSubmitDialog('button', 'Cancel'))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      s.expect(problem).toHaveText('New commits were pushed since you read this diff.')
      s.click(button('Summary')).expectNone()
      s.expect(problem).toHaveText('New commits were pushed since you read this diff.')
      s.click(button('Discussion'))
      settleActivityRead(s)
      s.expect(problem).toHaveText('New commits were pushed since you read this diff.')
      s.click(button(/^Files changed/u))
      settleFilesRead(settleActivityRead(s))
      s.expect(problem).toHaveText('New commits were pushed since you read this diff.')
      s.click(button('Submit review (1)'))
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      expect(s.all(problem)).toHaveLength(1)
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      s.submit(submitForm).expectNone()
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
      s.expect(blocked).toBeAbsent()
      s.expect(problem).toBeAbsent()
      const writeAtPushed = { ...write, expectedHeadSha: pushedHead }
      s.click(inSubmitDialog('button', 'Submit review')).expectExact(WritePullRequestReview.make({ pullRequest: target, write: writeAtPushed }))
      s.click(inSubmitDialog('button', 'Cancel'))
      s.expect(button('Submitting…')).toHaveAttribute('aria-busy', 'true')
      s.expect(problem).toBeAbsent()
      s.resolve(
        WritePullRequestReview,
        reviewing(
          ReviewMessage.SucceededWriteReview({ pullRequest: target, write: writeAtPushed, output: { _tag: 'Blocked', message: 'The review is locked.' } }),
        ),
      )
      s.expect(problem).toHaveText('The review is locked.')
      s.click(button('Summary')).expectNone()
      s.expect(problem).toHaveText('The review is locked.')
      s.click(button('Discussion'))
      settleActivityRead(s, pushedActivity)
      s.expect(problem).toHaveText('The review is locked.')
      s.click(button('Submit review (1)'))
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.click(inSubmitDialog('button', 'Submit review'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: writeAtPushed }))
        .resolve(WritePullRequestReview, accepted(writeAtPushed))
      s.expect(Locator.attr('data-pr-submit-review')).toBeAbsent()
      s.expect(problem).toBeAbsent()
      s.expect(actions).toHaveAttribute('data-pr-review-actions', '0')
      s.expect(button('Submit review')).toExist()
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail) })
    }),
  )

  it.effect('shows both draft storage warnings once per tab and inside the submit window', () =>
    Effect.gen(function* () {
      const notStored = Locator.attr('data-pr-drafts-not-kept')
      const setAside = Locator.attr('data-pr-drafts-set-aside')
      const s = yield* panelScene([], { setAsideAs: 'drafts:unreadable:1' })
      s.expect(setAside).toHaveText(/drafts:unreadable:1/u)
      s.subscription(keepDrafts(s), reviewing(ReviewMessage.FailedKeepDrafts()))
      expect(s.all(setAside)).toHaveLength(1)
      expect(s.all(notStored)).toHaveLength(1)
      s.click(button('Discussion'))
      settleActivityRead(s)
      expect(s.all(setAside)).toHaveLength(1)
      expect(s.all(notStored)).toHaveLength(1)
      s.click(button(/^Files changed/u))
      settleFilesRead(settleActivityRead(s))
      expect(s.all(setAside)).toHaveLength(1)
      expect(s.all(notStored)).toHaveLength(1)
      s.click(button('Submit review'))
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), setAside)).toExist()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), notStored)).toExist()
    }),
  )

  it.effect('draws Submit review with the count of kept comments once in every tab, and only with a verdict to give', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: threeKept })
      const expectThree = () => {
        s.expect(actions).toHaveAttribute('data-pr-review-actions', '3')
        expect(s.all(actions)).toHaveLength(1)
        expect(s.all(Locator.inside(actions, button('Submit review (3)')))).toHaveLength(1)
        expect(s.all(button(/^Submit review/u))).toHaveLength(1)
      }
      expectThree()
      s.click(button('Discussion'))
      settleActivityRead(s)
      expectThree()
      s.click(button('Summary')).expectNone()
      expectThree()

      const empty = yield* panelScene()
      empty.expect(actions).toHaveAttribute('data-pr-review-actions', '0')
      empty.expect(Locator.inside(actions, button('Submit review'))).toExist()

      const none = yield* filesScene({ activity: noVerdicts })
      none.expect(actions).toBeAbsent()
      none.expect(button(/^Submit review/u)).toBeAbsent()
      none.click(button('Discussion'))
      settleActivityRead(none, noVerdicts)
      none.expect(actions).toBeAbsent()
      none.click(button('Summary')).expectNone()
      none.expect(actions).toBeAbsent()
    }),
  )

  it.effect('reads the diff when Submit review opens from Summary with none loaded, blocks with DiffReading, then sends to the commit of that diff', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review'))
        .expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
        .expect(Locator.attr('data-pr-submit-blocked'))
        .toHaveAttribute('data-pr-submit-blocked', 'DiffReading')
      settleFilesRead(s)
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveAttribute('data-pr-submit-blocked', 'SummaryMissing')
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(Locator.attr('data-pr-submit-blocked')).toBeAbsent()
      const write = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA } as const
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail) })
      s.expect(Locator.attr('data-pr-submit-review')).toBeAbsent()
    }),
  )

  it.effect('blocks an older diff opened in Conversation with only Load new commits, then sends to the new commit after loading', () =>
    Effect.gen(function* () {
      const newer = { ...detail, headSha: pushedHead }
      const newerActivity = makePullRequestActivity({ headSha: pushedHead })
      const s = yield* panelSceneOf(newer, [], { activity: newerActivity })
      settleActivityRead(s.click(button('Discussion')), newerActivity)
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(newer) }))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.expect(inSubmitDialog('button', `Review ${FIXTURE_HEAD_SHA.slice(0, 7)}`)).toBeAbsent()
      s.expect(inSubmitDialog('button', 'See the changes')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toExist()
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.submit(submitForm).expectNone()
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(newer), activity: newerActivity }), [pushedFile], pushedHead)
      s.expect(blocked).toBeAbsent()
      const write = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: pushedHead } as const
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleDetailReads(s, { detail: makeFoundDetailPage(newer), activity: newerActivity })
    }),
  )

  it.effect('keeps the shown commit when It is there answers an old review after the page moves', () =>
    Effect.gen(function* () {
      const oldReview = { _tag: 'SubmitReview', verdict: 'approve', body: 'Old ship it.', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA } as const
      const drafts: ReviewDrafts = {
        ...noReviewDrafts,
        texts: [{ field: { _tag: 'Summary' }, text: 'Old ship it.' }],
        closedTexts: [],
        unanswered: [oldReview],
      }
      const s = yield* panelScene([], { drafts })
      const notice = Locator.attr('data-pr-maybe-sent', 'summary')
      s.expect(notice).toExist()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [pushedFile], pushedHead)
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      settleFilesRead(
        settleActivityRead(
          s.resolve(
            ReadPullRequestDetail,
            PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
              page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
            }),
          ),
          pushedActivity,
        ),
        [pushedFile],
        pushedHead,
      )
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.click(inSubmitDialog('button', 'Cancel'))
      s.click(button('It is there'))
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: pushedActivity })
      s.expect(notice).toBeAbsent()
      s.click(button('Submit review'))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.submit(submitForm).expectNone()
      s.click(inSubmitDialog('button', `Review ${pushedHead.slice(0, 7)}`))
      s.expect(blocked).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${pushedHead.slice(0, 7)}.`)
    }),
  )

  it.effect('blocks with DiffUnreadable when the diff cannot be read, and reads it again when the window is opened again', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      const failure = new PullRequestFilesUnreadable({ message: 'NOTREcode is not reachable' })
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure }))
        .expect(Locator.attr('data-pr-submit-blocked'))
        .toHaveAttribute('data-pr-submit-blocked', 'DiffUnreadable')
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveText(
        'The diff could not be read (NOTREcode is not reachable), so there is nothing to review yet: refresh the pull request.',
      )
      s.click(inSubmitDialog('button', 'Cancel'))
      s.click(button('Submit review'))
        .expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
        .resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure }))
        .expect(Locator.attr('data-pr-submit-blocked'))
        .toHaveAttribute('data-pr-submit-blocked', 'DiffUnreadable')
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveText(
        'The diff could not be read (NOTREcode is not reachable), so there is nothing to review yet: refresh the pull request.',
      )
    }),
  )

  it.effect('says when Load new commits could not read the diff, keeps the block and drafts, then loads on the next press', () =>
    Effect.gen(function* () {
      const s = yield* panelSceneOf(pushedDetail, [], { drafts: keptWithSummary })
      const loadFailure = Locator.attr('data-pr-load-failure')
      const failureMessage = 'NOTREcode is not reachable'
      s.click(button('Submit review (1)')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail) }))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }).resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: failureMessage }) }),
      )
      s.expect(loadFailure).toHaveText(`The new commits could not be loaded: ${failureMessage}`)
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment'))).toExist()
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
      s.expect(loadFailure).toBeAbsent()
      s.expect(blocked).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${pushedHead.slice(0, 7)}.`)
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment'))).toExist()
      const write = {
        _tag: 'SubmitReview',
        verdict: 'approve',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: pushedHead,
      } as const
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity })
    }),
  )

  it.effect('does not say new commits could not be loaded after a header Refresh failure', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      s.click(button('Refresh'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
      settleFilesRead(
        settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity() }),
        [makePullRequestFile()],
        FIXTURE_HEAD_SHA,
      )
      s.click(button('Submit review'))
      settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toExist()
      s.expect(Locator.attr('data-pr-load-failure')).toBeAbsent()
    }),
  )

  it.effect('does not say new commits could not be loaded after a background files re-read fails', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      const failure = new PullRequestFilesUnreadable({ message: 'the connection dropped' })
      s.click(button('Submit review'))
      settleDetailReads(signalled(s), { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity() }).resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure }),
      )
      settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toExist()
      s.expect(Locator.attr('data-pr-load-failure')).toBeAbsent()
      settleFilesRead(settleActivityRead(s, pushedActivity), [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.expect(Locator.attr('data-pr-load-failure')).toBeAbsent()
    }),
  )

  it.effect('removes the load failure on the next press even when the old diff stays', () =>
    Effect.gen(function* () {
      const s = yield* panelSceneOf(pushedDetail, [], { drafts: keptWithSummary })
      const loadFailure = Locator.attr('data-pr-load-failure')
      const failureMessage = 'NOTREcode is not reachable'
      s.click(button('Submit review (1)')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail) }))
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }).resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: failureMessage }) }),
      )
      s.expect(loadFailure).toHaveText(`The new commits could not be loaded: ${failureMessage}`)
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(
        settleDetailReads(s, {
          detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
          activity: pushedActivity,
        }),
        [makePullRequestFile()],
        FIXTURE_HEAD_SHA,
      )
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.expect(loadFailure).toBeAbsent()
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
    }),
  )

  it.effect(
    'keeps the load failure when Refresh fails but the files answer is still the old commit, and ignores a files failure after the refresh failed',
    () =>
      Effect.gen(function* () {
        const s = yield* panelSceneOf(pushedDetail, [], { drafts: keptWithSummary })
        const loadFailure = Locator.attr('data-pr-load-failure')
        s.click(button('Submit review (1)')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
        settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
        s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail) }))
        s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
        s.click(inSubmitDialog('button', 'Load new commits'))
          .expectExact(RefreshPullRequest.make({ pullRequest: target }))
          .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
        settleFilesRead(
          settleDetailReads(s, {
            detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
            activity: pushedActivity,
          }),
          [makePullRequestFile()],
          FIXTURE_HEAD_SHA,
        )
        s.resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
            page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
          }),
        )
        s.expect(loadFailure).toHaveText('The new commits could not be loaded: the connection dropped')
        s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))

        s.click(inSubmitDialog('button', 'Load new commits'))
          .expectExact(RefreshPullRequest.make({ pullRequest: target }))
          .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
        settleDetailReads(s, {
          detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 2000),
          activity: pushedActivity,
        }).resolve(
          ReadPullRequestFiles,
          PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
            output: { _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' },
          }),
        )
        s.expect(loadFailure).toHaveText('The new commits could not be loaded: the connection dropped')
        s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      }),
  )

  it.effect('loads the new commits from the window opened in Summary, then sends to the new commit', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s)
      settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toExist()

      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail) }), [pushedFile], pushedHead)
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toBeAbsent()
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(blocked).toBeAbsent()
      const write = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: pushedHead } as const
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail) })
    }),
  )

  it.effect('switches to Files changed when Go to the comment is pressed in the window opened from Conversation', () =>
    Effect.gen(function* () {
      const drafts: ReviewDrafts = {
        comments: [{ anchor: addedLine, quote: addedLineQuote, body: 'Why open?' }],
        texts: [{ field: { _tag: 'Line', anchor: addedLine, quote: addedLineQuote }, text: 'Why open by default?' }],
        closedTexts: [],
        unanswered: [],
      }
      const s = yield* panelSceneOf(detail, [], { drafts })
      settleActivityRead(s.click(button('Discussion')))
      s.click(button('Submit review (1)')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s)
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveAttribute('data-pr-submit-blocked', 'UnsavedEdit')
      s.click(inSubmitDialog('button', 'Go to the comment'))
        .resolve(...focused)
        .expect(Locator.attr('data-pr-submit-review'))
        .toBeAbsent()
      settleViewedReadOnly(s)
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
      s.expect(textbox('Comment on line 2')).toHaveValue('Why open by default?')
    }),
  )

  it.effect('keeps the summary, verdict and kept comments across tabs and closing and opening the window', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptOnAddedLine })
      s.click(button('Submit review (1)'))
        .change(Locator.attr('value', 'approve'), { checked: true })
        .type(inSubmitDialog('textbox', 'Review summary'), 'Ship it.')
        .click(inSubmitDialog('button', 'Cancel'))
        .expect(Locator.attr('data-pr-submit-review'))
        .toBeAbsent()
      s.expect(actions).toHaveAttribute('data-pr-review-actions', '1')
      s.click(button('Summary')).expectNone()
      s.expect(actions).toHaveAttribute('data-pr-review-actions', '1')
      s.click(button('Discussion'))
      settleActivityRead(s)
      s.click(button(/^Files changed/u))
      settleFilesRead(settleActivityRead(s))
      s.click(button('Submit review (1)'))
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.expect(Locator.attr('value', 'approve')).toBeChecked()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.text('Why open?'))).toExist()
    }),
  )

  it.effect('shows the maybe-sent notice in every tab and sends nothing again before the person answers it', () =>
    Effect.gen(function* () {
      const write = { _tag: 'SubmitReview', verdict: 'approve', body: 'Ship it.', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA } as const
      const drafts: ReviewDrafts = {
        ...noReviewDrafts,
        texts: [{ field: { _tag: 'Summary' }, text: 'Ship it.' }],
        closedTexts: [],
        unanswered: [write],
      }
      const notice = Locator.attr('data-pr-maybe-sent', 'summary')
      const s = yield* panelScene([], { drafts })
      s.expect(notice).toExist()
      expect(s.all(notice)).toHaveLength(1)
      s.click(button('Discussion'))
      settleActivityRead(s)
      s.expect(notice).toExist()
      expect(s.all(notice)).toHaveLength(1)
      s.click(button(/^Files changed/u))
      settleFilesRead(settleActivityRead(s))
      s.expect(notice).toExist()
      expect(s.all(notice)).toHaveLength(1)
      s.click(button('Submit review'))
        .expect(Locator.attr('data-pr-submit-blocked'))
        .toHaveAttribute('data-pr-submit-blocked', 'MaybeSent')
        .submit(submitForm)
        .expectNone()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), notice)).toExist()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      s.click(inSubmitDialog('button', 'It is not there'))
      s.expect(notice).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled(false)
    }),
  )

  it.effect('reads no activity again when coming back to Summary', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Discussion'))
      settleActivityRead(s)
      s.click(button('Summary')).expectNone()
      s.expect(HtmlLocator.role('heading', { name: 'Description' })).toExist()
    }),
  )

  it.effect('keeps OtherCommit after Cancel and reopening Summary when the detail read succeeds at the diff commit', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.click(inSubmitDialog('button', 'Cancel'))
      s.click(button('Submit review'))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.submit(submitForm).expectNone()
      s.click(inSubmitDialog('button', `Review ${pushedHead.slice(0, 7)}`))
      s.expect(blocked).toBeAbsent()
      const write = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: pushedHead } as const
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity })
    }),
  )

  it.effect('keeps OtherCommit when the window closes before the diff arrives and the detail read succeeds at that commit', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      s.click(inSubmitDialog('button', 'Cancel'))
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      settleActivityRead(s, pushedActivity)
      s.click(button('Submit review'))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(pushedHead, FIXTURE_HEAD_SHA))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.submit(submitForm).expectNone()
    }),
  )

  it.effect('clears OtherCommit when reopening from Files changed with the diff on screen', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.click(inSubmitDialog('button', 'Cancel'))
      s.click(button(/^Files changed/u))
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.click(button('Submit review')).change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(blocked).toBeAbsent()
    }),
  )

  it.effect('clears an older-diff block after Cancel and Load new commits from Files changed', () =>
    Effect.gen(function* () {
      const s = yield* panelSceneOf(pushedDetail, [], { activity: pushedActivity })
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.click(inSubmitDialog('button', 'Cancel'))
      s.click(button(/^Files changed/u))
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.expect(newCommitsNotice).toExist()
      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
      s.click(button('Summary')).expectNone()
      s.click(button('Submit review')).change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(blocked).toBeAbsent()
    }),
  )

  it.effect('names the commit the review goes to from Summary, Conversation and Files changed', () =>
    Effect.gen(function* () {
      const line = Locator.attr('data-pr-submit-commit')
      const write = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA } as const
      const summary = yield* panelScene()
      summary.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(summary)
      summary.change(Locator.attr('value', 'approve'), { checked: true })
      summary.expect(line).toHaveText(`This review goes to commit ${FIXTURE_HEAD_SHA.slice(0, 7)}.`)
      summary
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleDetailReads(summary, { detail: makeFoundDetailPage(detail) })

      const conversation = yield* conversationScene(makePullRequestActivity())
      conversation.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(conversation)
      conversation.change(Locator.attr('value', 'approve'), { checked: true })
      conversation.expect(line).toHaveText(`This review goes to commit ${FIXTURE_HEAD_SHA.slice(0, 7)}.`)
      conversation
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleDetailReads(conversation, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity() })

      const files = yield* filesScene()
      files.click(button('Submit review')).change(Locator.attr('value', 'approve'), { checked: true })
      files.expect(line).toHaveText(`This review goes to commit ${FIXTURE_HEAD_SHA.slice(0, 7)}.`)
      files
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleFilesRead(settleDetailReads(files, { detail: makeFoundDetailPage(detail) }), [makePullRequestFile()], FIXTURE_HEAD_SHA)
    }),
  )

  it.effect('clears a failed submission when another panel says it arrived', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      const notice = Locator.attr('data-pr-maybe-sent', 'summary')
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .click(inSubmitDialog('button', 'Cancel'))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } })),
        )
      s.expect(problem).toHaveText('GitHub timed out')
      s.expect(notice).toExist()
      const before: ReviewDrafts = { ...keptWithSummary, unanswered: [write] }
      s.subscription(
        `review-drafts-changes:${JSON.stringify(pullRequestTargetKey(target))}`,
        reviewing(ReviewMessage.ChangedKeptDrafts({ change: { before, after: keptWithSummary } })),
      )
      s.expect(problem).toBeAbsent()
      s.expect(notice).toBeAbsent()
    }),
  )

  it.effect('asks for a verdict in the window when another panel settles a picked review, keeping the summary', () =>
    Effect.gen(function* () {
      const write = { _tag: 'SubmitReview', verdict: 'approve', body: 'Ship it.', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA } as const
      const drafts: ReviewDrafts = { ...noReviewDrafts, texts: [{ field: { _tag: 'Summary' }, text: 'Ship it.' }], closedTexts: [], unanswered: [write] }
      const s = yield* filesScene({ drafts })
      s.click(button('Submit review')).change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(Locator.attr('value', 'approve')).toBeChecked()
      s.subscription(
        `review-drafts-changes:${JSON.stringify(pullRequestTargetKey(target))}`,
        reviewing(ReviewMessage.ChangedKeptDrafts({ change: { before: drafts, after: { ...drafts, unanswered: [] } } })),
      )
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity() })
      settleFilesRead(s)
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'VerdictToPick')
      s.expect(blocked).toHaveText('Your last review was settled in another panel: pick a verdict for this one.')
      expect(
        s
          .all(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('name', 'pull-request-review-verdict')))
          .filter(node => node.props?.['checked'] === true),
      ).toHaveLength(0)
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(blocked).toBeAbsent()
      s.expect(Locator.attr('value', 'approve')).toBeChecked()
      const sent = { _tag: 'SubmitReview', verdict: 'approve', body: 'Ship it.', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA } as const
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: sent }))
        .resolve(WritePullRequestReview, accepted(sent))
      settleFilesRead(
        settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity() }),
        [makePullRequestFile()],
        FIXTURE_HEAD_SHA,
      )
    }),
  )

  it.effect('stores the kept write again when the other panel settles it, then restores its question', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const drafts: ReviewDrafts = { ...keptWithSummary }
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      const draftsWithWrite: ReviewDrafts = { ...drafts, unanswered: [write] }
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: drafts })
      const s = yield* filesScene({ drafts })
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
      const firstKey = keepDrafts(s)
      expect(firstKey.endsWith(',"summary"')).toBe(true)
      const firstKept = yield* keepReviewDrafts(target, { before: drafts, after: draftsWithWrite })
      s.subscription(keepDrafts(s), reviewing(ReviewMessage.SucceededKeepDrafts(firstKept)))
      const storedKey = keepDrafts(s)
      expect(storedKey).not.toBe(firstKey)
      expect(storedKey.endsWith(',"summary"')).toBe(false)

      const otherKept = yield* keepReviewDrafts(target, { before: draftsWithWrite, after: drafts })
      s.subscription(
        `review-drafts-changes:${JSON.stringify(pullRequestTargetKey(target))}`,
        reviewing(ReviewMessage.ChangedKeptDrafts({ change: otherKept.change })),
      )
      const restoreKey = keepDrafts(s)
      expect(restoreKey).not.toBe(storedKey)
      expect(restoreKey.endsWith(',"summary"')).toBe(true)
      const restoredKept = yield* keepReviewDrafts(target, { before: drafts, after: draftsWithWrite })
      expect((yield* readReviewDrafts(target)).drafts).toEqual(draftsWithWrite)
      s.subscription(restoreKey, reviewing(ReviewMessage.SucceededKeepDrafts(restoredKept)))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } })),
      )
      expect((yield* readReviewDrafts(target)).drafts).toEqual(draftsWithWrite)

      const saved = yield* readReviewDrafts(target)
      const restored = yield* filesScene({ drafts: saved.drafts })
      const notice = Locator.attr('data-pr-maybe-sent', 'summary')
      restored.expect(notice).toExist()
      restored.expect(notice).toHaveText(/no answer has come back here: it may already be on the forge/u)
      restored.click(button('Submit review (1)'))
      restored.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'MaybeSent')
      restored.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      restored.submit(submitForm).expectNone()
    }),
  )

  it.effect('does not restart keeping drafts without end when the browser refuses to store', () =>
    Effect.gen(function* () {
      useBrowserPage(() => true)
      const drafts: ReviewDrafts = { ...keptWithSummary }
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      const s = yield* filesScene({ drafts })
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
      const key = keepDrafts(s)
      expect(key.endsWith(',"summary"')).toBe(true)
      const refused = yield* Effect.flip(keepReviewDrafts(target, { before: drafts, after: { ...drafts, unanswered: [write] } }))
      expect(refused._tag).toBe('ReviewDraftsStorageRefused')
      s.subscription(key, reviewing(ReviewMessage.FailedKeepDrafts()))
      expect(keepDrafts(s)).toBe(key)
      s.expect(Locator.attr('data-pr-drafts-not-kept')).toExist()
      s.resolve(WritePullRequestReview, reviewing(ReviewMessage.FailedWriteReview({ pullRequest: target, write, message: 'The connection closed' })))
    }),
  )

  it.effect('loads the commit a HeadMoved refusal named and is ready on it even after an older read named the shown commit', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      const thirdDetail = { ...detail, headSha: thirdHead }
      const thirdActivity = makePullRequestActivity({ headSha: thirdHead })
      s.click(button('Submit review')).change(Locator.attr('value', 'approve'), { checked: true })
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approval }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approval, output: { _tag: 'HeadMoved', headSha: thirdHead } })),
        )
      settleFilesRead(
        settleDetailReads(signalled(s), { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) }),
        [makePullRequestFile()],
        FIXTURE_HEAD_SHA,
      )
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(thirdDetail), activity: thirdActivity }), [makePullRequestFile()], thirdHead)
      s.expect(blocked).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${thirdHead.slice(0, 7)}.`)
      s.expect(Locator.attr('data-pr-load-failure')).toBeAbsent()
    }),
  )

  it.effect('blocks and says why when loading the commit a HeadMoved refusal named fails, then loads it on the next press', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      const loadFailure = Locator.attr('data-pr-load-failure')
      s.click(button('Submit review')).change(Locator.attr('value', 'approve'), { checked: true })
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approval }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approval, output: { _tag: 'HeadMoved', headSha: thirdHead } })),
        )
      settleFilesRead(
        settleDetailReads(signalled(s), { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) }),
        [makePullRequestFile()],
        FIXTURE_HEAD_SHA,
      )
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
      settleFilesRead(
        settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) }),
        [makePullRequestFile()],
        FIXTURE_HEAD_SHA,
      )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, thirdHead))
      s.expect(loadFailure).toHaveText('The new commits could not be loaded: the connection dropped')
      s.expect(Locator.attr('data-pr-files-load-failure')).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(inSubmitDialog('button', `Review ${FIXTURE_HEAD_SHA.slice(0, 7)}`)).toBeAbsent()
      s.expect(inSubmitDialog('button', 'See the changes')).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      s.submit(submitForm).expectNone()

      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      const third = { ...detail, headSha: thirdHead }
      settleFilesRead(
        settleDetailReads(s, { detail: makeFoundDetailPage(third), activity: makePullRequestActivity({ headSha: thirdHead }) }),
        [makePullRequestFile()],
        thirdHead,
      )
      s.expect(blocked).toBeAbsent()
      s.expect(problem).toBeAbsent()
      s.expect(loadFailure).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Load new commits')).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${thirdHead.slice(0, 7)}.`)
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled(false)
    }),
  )

  it.effect('keeps the refusal on the page when a load from Files changed with the window closed fails, and clears it when one succeeds', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .click(inSubmitDialog('button', 'Cancel'))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: thirdHead } })),
        )
      s.expect(problem).toHaveText('New commits were pushed since you read this diff.')
      s.expect(Locator.attr('data-pr-submit-review')).toBeAbsent()
      s.expect(newCommitsNotice).toExist()

      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }).resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({
          failure: new PullRequestFilesUnreadable({ message: 'NOTREcode is not reachable' }),
        }),
      )
      s.expect(problem).toHaveText('New commits were pushed since you read this diff.')
      s.expect(button('Load new commits')).toExist()

      s.click(button('Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
      s.expect(problem).toBeAbsent()
      s.expect(newCommitsNotice).toBeAbsent()
    }),
  )

  it.effect('ignores a files read found at a middle commit that answers while a load is refreshing', () =>
    Effect.gen(function* () {
      const s = yield* refusedReviewWindow(true)
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      s.click(inSubmitDialog('button', 'Load new commits'))
      s.expect(inSubmitDialog('button', 'Loading new commits…')).toBeDisabled()
      s.resolve(ReadPullRequestFiles, filesReadAt(pushedHead, [pushedFile]))
      s.expect(inSubmitDialog('button', 'Loading new commits…')).toBeDisabled()
      s.expect(problem).toHaveText(refusalProblemText)
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
      s.expect(Locator.attr('data-diff-line', 'added')).toHaveText(/open = true$/u)
      completeRefusedLoad(s)
      s.expect(problem).toBeAbsent()
      s.expect(Locator.attr('data-pr-load-failure')).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-blocked')).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${thirdHead.slice(0, 7)}.`)
    }),
  )

  it.effect('ignores a files read found at the old commit that answers while a load is refreshing', () =>
    Effect.gen(function* () {
      const s = yield* refusedReviewWindow(true)
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      s.click(inSubmitDialog('button', 'Load new commits'))
      s.expect(inSubmitDialog('button', 'Loading new commits…')).toBeDisabled()
      s.resolve(ReadPullRequestFiles, filesReadAt(FIXTURE_HEAD_SHA, [makePullRequestFile()]))
      s.expect(inSubmitDialog('button', 'Loading new commits…')).toBeDisabled()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toExist()
      s.expect(problem).toHaveText(refusalProblemText)
      completeRefusedLoad(s)
      s.expect(problem).toBeAbsent()
      s.expect(Locator.attr('data-pr-load-failure')).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${thirdHead.slice(0, 7)}.`)
    }),
  )

  it.effect('ignores a failed files read that answers while a load is refreshing', () =>
    Effect.gen(function* () {
      const s = yield* refusedReviewWindow(true)
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      s.click(inSubmitDialog('button', 'Load new commits'))
      s.expect(inSubmitDialog('button', 'Loading new commits…')).toBeDisabled()
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ failure: new PullRequestFilesUnreadable({ message: 'NOTREcode is not reachable' }) }),
      )
      s.expect(inSubmitDialog('button', 'Loading new commits…')).toBeDisabled()
      s.expect(problem).toHaveText(refusalProblemText)
      s.expect(Locator.attr('data-pr-load-failure')).toBeAbsent()
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(
        settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) }),
        [makePullRequestFile()],
        FIXTURE_HEAD_SHA,
      )
      s.expect(Locator.attr('data-pr-load-failure')).toBeAbsent()
      s.expect(problem).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Load new commits')).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${FIXTURE_HEAD_SHA.slice(0, 7)}.`)
    }),
  )

  it.effect('ends a load when its refresh fails, ignores the files read after it, then lets the next press work', () =>
    Effect.gen(function* () {
      const s = yield* refusedReviewWindow(false)
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      const loadFailure = Locator.attr('data-pr-load-failure')
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) }).resolve(
        ReadPullRequestFiles,
        filesReadAt(pushedHead, [pushedFile]),
      )
      s.expect(loadFailure).toHaveText('The new commits could not be loaded: the connection dropped')
      s.expect(problem).toHaveText(refusalProblemText)
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(Locator.attr('data-diff-line', 'added')).toHaveText(/open = true$/u)
      s.expect(inSubmitDialog('button', 'Loading new commits…')).toBeAbsent()

      s.click(inSubmitDialog('button', 'Load new commits'))
      completeRefusedLoad(s)
      s.expect(problem).toBeAbsent()
      s.expect(loadFailure).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-blocked')).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${thirdHead.slice(0, 7)}.`)
    }),
  )

  it.effect('holds the commit a refusal named against later detail, checks and activity answers naming a middle commit', () =>
    Effect.gen(function* () {
      const s = yield* refusedReviewWindow(false)
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      s.resolve(
        ReadPullRequestChecks,
        PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], pushedHead, PAGE_RECEIVED_AT + 2000) }),
      )
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushedHead }), PAGE_RECEIVED_AT + 3000),
        }),
      )
      s.resolve(ReadPullRequestFiles, filesReadAt(pushedHead, [pushedFile]))
      settleViewedReadOnly(s, pushedHead)
      s.expect(problem).toHaveText(refusalProblemText)
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()

      s.click(inSubmitDialog('button', 'Load new commits')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      completeRefusedLoad(s)
      s.expect(problem).toBeAbsent()
      s.expect(Locator.attr('data-pr-load-failure')).toBeAbsent()
      s.expect(newCommitsNotice).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${thirdHead.slice(0, 7)}.`)
    }),
  )

  it.effect('accepts the commit a successful refresh brings after a refusal, ready on it', () =>
    Effect.gen(function* () {
      const s = yield* refusedReviewWindow(false)
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(
        settleDetailReads(s, {
          detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 4000),
          checks: makeFoundChecksPage([], pushedHead, PAGE_RECEIVED_AT + 4000),
          activity: makePullRequestActivity({ headSha: pushedHead }),
        }),
        [pushedFile],
        pushedHead,
      )
      s.expect(problem).toBeAbsent()
      s.expect(blocked).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${pushedHead.slice(0, 7)}.`)
    }),
  )

  it.effect('keeps the refused commit when a refresh fails and a later read names a middle commit', () =>
    Effect.gen(function* () {
      const s = yield* refusedReviewWindow(false)
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      const loadFailure = Locator.attr('data-pr-load-failure')
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      s.resolve(
        ReadPullRequestChecks,
        PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], pushedHead, PAGE_RECEIVED_AT + 2000) }),
      )
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushedHead }), PAGE_RECEIVED_AT + 3000),
        }),
      )
      s.resolve(ReadPullRequestFiles, filesReadAt(pushedHead, [pushedFile]))
      settleViewedReadOnly(s, pushedHead)
      s.expect(problem).toHaveText(refusalProblemText)
      s.expect(loadFailure).toHaveText('The new commits could not be loaded: the connection dropped')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, thirdHead))
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(inSubmitDialog('button', `Review ${FIXTURE_HEAD_SHA.slice(0, 7)}`)).toBeAbsent()
    }),
  )

  it.effect('blocks a refused review while new commits wait, in Files changed and in Summary, and sends nothing by button or shortcut', () =>
    Effect.gen(function* () {
      const blocked = Locator.attr('data-pr-submit-blocked')
      const files = yield* refusedReviewWindow(false)
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      files.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      files.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, thirdHead))
      files.expect(Locator.attr('data-pr-submit-commit')).toBeAbsent()
      files.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      files.expect(inSubmitDialog('button', 'See the changes')).toBeAbsent()
      files.expect(inSubmitDialog('button', `Review ${FIXTURE_HEAD_SHA.slice(0, 7)}`)).toBeAbsent()
      files.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      files.submit(submitForm).expectNone()
      files.keydown(inSubmitDialog('textbox', 'Review summary'), 'Enter', { meta: true }).expectNone()
      files.expect(problem).toHaveText(refusalProblemText)

      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s)
      s.change(Locator.attr('value', 'approve'), { checked: true })
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approval }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approval, output: { _tag: 'HeadMoved', headSha: thirdHead } })),
        )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, thirdHead))
      s.expect(Locator.attr('data-pr-submit-commit')).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      s.submit(submitForm).expectNone()
    }),
  )

  it.effect('blocks a refusal that names no commit without naming a newest commit', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      s.click(button('Submit review'))
        .change(Locator.attr('value', 'approve'), { checked: true })
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approval }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approval, output: { _tag: 'HeadMoved', headSha: '' } })),
        )
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherNewerCommitText(FIXTURE_HEAD_SHA))
      s.expect(Locator.attr('data-pr-submit-commit')).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(inSubmitDialog('button', 'See the changes')).toBeAbsent()
      s.expect(inSubmitDialog('button', `Review ${FIXTURE_HEAD_SHA.slice(0, 7)}`)).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      s.submit(submitForm).expectNone()
    }),
  )

  it.effect('blocks the window when a background read finds a newer commit, keeping the texts and verdict', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      s.click(button('Submit review (1)')).change(Locator.attr('value', 'approve'), { checked: true })
      settlePushRead(signalled(s))
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.expect(Locator.attr('data-pr-submit-commit')).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(inSubmitDialog('button', 'See the changes')).toBeAbsent()
      s.expect(inSubmitDialog('button', `Review ${FIXTURE_HEAD_SHA.slice(0, 7)}`)).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.expect(Locator.attr('value', 'approve')).toBeChecked()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.text('Why open?'))).toExist()
      s.submit(submitForm).expectNone()
    }),
  )

  it.effect('clears the blocked review and names the new commit after Load new commits brings new files', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      s.click(button('Submit review (1)')).change(Locator.attr('value', 'approve'), { checked: true })
      settlePushRead(signalled(s))
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
      s.expect(blocked).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${pushedHead.slice(0, 7)}.`)
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled(false)
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.expect(Locator.attr('value', 'approve')).toBeChecked()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.text('Why open?'))).toExist()
      const write = {
        _tag: 'SubmitReview',
        verdict: 'approve',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: pushedHead,
      } as const
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
    }),
  )

  it.effect('keeps the review blocked with Load new commits and its texts after a load fails', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: thirdHead } })),
        )
      const blocked = Locator.attr('data-pr-submit-blocked')
      const loadFailure = Locator.attr('data-pr-load-failure')
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, thirdHead))
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
      settleFilesRead(
        settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) }),
        [makePullRequestFile()],
        FIXTURE_HEAD_SHA,
      )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, thirdHead))
      s.expect(loadFailure).toHaveText('The new commits could not be loaded: the connection dropped')
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
      s.expect(inSubmitDialog('textbox', 'Review summary')).toHaveValue('Ship it.')
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment'))).toExist()
    }),
  )

  it.effect('becomes ready on the loaded commit after a refusal naming it arrives while the window is closed, from Summary and Files changed', () =>
    Effect.gen(function* () {
      for (const from of ['summary', 'files'] as const) {
        const { s, write } = yield* reviewSentBeforeLoadingNamedCommit()
        const problem = Locator.attr('data-pr-review-problem', 'summary')
        s.expect(problem).toHaveText(refusalLoadedProblemText)
        if (from === 'summary') {
          s.click(button('Summary')).expectNone()
        }
        s.expect(problem).toHaveText(refusalLoadedProblemText)
        s.click(button('Submit review (1)'))
        s.expect(problem).toHaveText(refusalLoadedProblemText)
        const blocked = Locator.attr('data-pr-submit-blocked')
        s.expect(blocked).toBeAbsent()
        s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${pushedHead.slice(0, 7)}.`)
        const writeAtA = { ...write, expectedHeadSha: pushedHead }
        s.submit(submitForm)
          .expectExact(WritePullRequestReview.make({ pullRequest: target, write: writeAtA }))
          .resolve(WritePullRequestReview, accepted(writeAtA))
        if (from === 'summary') {
          settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: pushedActivity })
        } else {
          settleFilesRead(
            settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: pushedActivity }),
            [pushedFile],
            pushedHead,
          )
        }
      }
    }),
  )

  it.effect('blocks on a newer commit read after a refusal naming the loaded commit', () =>
    Effect.gen(function* () {
      const { s } = yield* reviewSentBeforeLoadingNamedCommit()
      settleDetailTimer(s, makeFoundDetailPage({ ...detail, headSha: thirdHead }, PAGE_RECEIVED_AT + 2000))
      settleActivityRead(s, makePullRequestActivity({ headSha: thirdHead }))
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.click(button('Submit review (1)'))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(pushedHead, thirdHead))
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(Locator.attr('data-pr-submit-commit')).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
    }),
  )

  it.effect('keeps a newer commit read before a late refusal naming the loaded commit', () =>
    Effect.gen(function* () {
      const { s, write } = yield* reviewBeforeRefusalNamingLoadedCommit()
      settleDetailTimer(s, makeFoundDetailPage({ ...detail, headSha: thirdHead }, PAGE_RECEIVED_AT + 2000))
      settleActivityRead(s, makePullRequestActivity({ headSha: thirdHead }))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: pushedHead } })),
      )
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.click(button('Submit review (1)'))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(pushedHead, thirdHead))
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(Locator.attr('data-pr-submit-commit')).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
    }),
  )

  it.effect('becomes ready on the shown commit after a load answers it again, whether the refusal named a commit or none', () =>
    Effect.gen(function* () {
      for (const refusalSha of [pushedHead, ''] as const) {
        const s = yield* filesScene({ drafts: keptWithSummary })
        const write = {
          _tag: 'SubmitReview',
          verdict: 'comment',
          body: 'Ship it.',
          comments: [{ anchor: addedLine, body: 'Why open?' }],
          expectedHeadSha: FIXTURE_HEAD_SHA,
        } as const
        s.click(button('Submit review (1)'))
          .submit(submitForm)
          .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
          .resolve(
            WritePullRequestReview,
            reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: refusalSha } })),
          )
        const blocked = Locator.attr('data-pr-submit-blocked')
        s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
        s.click(inSubmitDialog('button', 'Load new commits'))
          .expectExact(RefreshPullRequest.make({ pullRequest: target }))
          .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
        settleFilesRead(
          settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) }),
          [makePullRequestFile()],
          FIXTURE_HEAD_SHA,
        )
        s.expect(blocked).toBeAbsent()
        s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${FIXTURE_HEAD_SHA.slice(0, 7)}.`)
        s.submit(submitForm)
          .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
          .resolve(WritePullRequestReview, accepted(write))
        settleFilesRead(
          settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) }),
          [makePullRequestFile()],
          FIXTURE_HEAD_SHA,
        )
      }
    }),
  )

  it.effect('becomes ready on the newer commit when a refusal naming an older one is followed by a load bringing it', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: pushedHead } })),
        )
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(
        settleDetailReads(s, {
          detail: makeFoundDetailPage({ ...detail, headSha: thirdHead }, PAGE_RECEIVED_AT + 2000),
          activity: makePullRequestActivity({ headSha: thirdHead }),
        }),
        [makePullRequestFile()],
        thirdHead,
      )
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.expect(blocked).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${thirdHead.slice(0, 7)}.`)
      const writeAtThird = { ...write, expectedHeadSha: thirdHead }
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: writeAtThird }))
        .resolve(WritePullRequestReview, accepted(writeAtThird))
      settleFilesRead(
        settleDetailReads(s, {
          detail: makeFoundDetailPage({ ...detail, headSha: thirdHead }, PAGE_RECEIVED_AT + 2000),
          activity: makePullRequestActivity({ headSha: thirdHead }),
        }),
        [makePullRequestFile()],
        thirdHead,
      )
    }),
  )

  it.effect('becomes ready on the newer shown commit when a refusal naming an older one is followed by a load answering it again', () =>
    Effect.gen(function* () {
      const s = yield* panelSceneOf(pushedDetail, [], { drafts: keptWithSummary })
      settleFilesRead(settleActivityRead(s.click(button(/^Files changed/u)), pushedActivity), [pushedFile], pushedHead)
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: pushedHead,
      } as const
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: FIXTURE_HEAD_SHA } })),
        )
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
      s.expect(blocked).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(`This review goes to commit ${pushedHead.slice(0, 7)}.`)
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
    }),
  )

  it.effect('says newer commits were pushed when another commit C is heard, offering only Load new commits', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      const third = { ...detail, headSha: thirdHead }
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(third, PAGE_RECEIVED_AT + 2000),
        }),
      )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherNewerCommitText(pushedHead))
      s.expect(inSubmitDialog('button', 'See the changes')).toBeAbsent()
      s.expect(inSubmitDialog('button', `Review ${pushedHead.slice(0, 7)}`)).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toExist()
      settleActivityRead(s, makePullRequestActivity({ headSha: thirdHead }))
      s.resolve(ReadPullRequestFiles, filesReadAt(pushedHead, [makePullRequestFile()]))
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(third, PAGE_RECEIVED_AT + 2000),
        }),
      )
    }),
  )

  it.effect('keeps the refusal on the page when review rights disappear, with only the button gone', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .click(inSubmitDialog('button', 'Cancel'))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Blocked', message: 'The review is locked.' } })),
        )
      s.expect(problem).toHaveText('The review is locked.')
      s.click(button('Discussion'))
      settleActivityRead(s, noVerdicts)
      s.expect(actions).toBeAbsent()
      s.expect(button(/^Submit review/u)).toBeAbsent()
      s.expect(problem).toHaveText('The review is locked.')
      s.click(button('Summary')).expectNone()
      s.expect(actions).toBeAbsent()
      s.expect(button(/^Submit review/u)).toBeAbsent()
      s.expect(problem).toHaveText('The review is locked.')
      s.click(button(/^Files changed/u))
      settleFilesRead(settleActivityRead(s, noVerdicts))
      s.expect(actions).toBeAbsent()
      s.expect(button(/^Submit review/u)).toBeAbsent()
      s.expect(problem).toHaveText('The review is locked.')
    }),
  )

  it.effect('does not keep a load open for Review new commits when no diff is loaded', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      const blocked = Locator.attr('data-pr-submit-blocked')
      s.click(button('Merge'))
        .submit(Locator.tag('form'))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action: PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: FIXTURE_HEAD_SHA }),
            output: { _tag: 'HeadMoved', headSha: pushedHead },
          }),
        )
      s.click(button('Review new commits'))
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity })
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], thirdHead)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT - 1000) }),
      )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherCommitText(thirdHead, pushedHead))
      s.expect(Locator.attr('data-pr-submit-commit')).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Submit review')).toBeDisabled()
    }),
  )

  it.effect('clears the HeadMoved failure and new commits notice when Review new commits loads the diff', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: keptWithSummary })
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: addedLine, body: 'Why open?' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      } as const
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      s.click(button('Submit review (1)'))
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .click(inSubmitDialog('button', 'Cancel'))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: pushedHead } })),
        )
      s.expect(problem).toHaveText('New commits were pushed since you read this diff.')
      s.click(button('Merge'))
        .submit(Locator.tag('form'))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action: PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: FIXTURE_HEAD_SHA }),
            output: { _tag: 'HeadMoved', headSha: pushedHead },
          }),
        )
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(detail) }), [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.click(button('Review new commits'))
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.click(button('Summary')).expectNone()
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.click(button('Discussion'))
      settleActivityRead(s, pushedActivity)
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.click(button('Submit review (1)'))
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toBeAbsent()
      s.expect(Locator.attr('data-pr-review-problem', 'summary')).toBeAbsent()
    }),
  )

  it.effect('keeps OtherCommit when the window closes before the diff arrives on A and the page moves to B, then loads and sends to B', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      s.click(inSubmitDialog('button', 'Cancel'))
      settleFilesRead(s)
      settleDetailTimer(s, makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000))
      settleActivityRead(s, pushedActivity)
      s.click(button('Submit review'))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity }), [pushedFile], pushedHead)
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(blocked).toBeAbsent()
      const write = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: pushedHead } as const
      s.submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write }))
        .resolve(WritePullRequestReview, accepted(write))
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: pushedActivity })
    }),
  )

  it.effect('calls a diff on A neither older nor a change when the page moved to B and then C is heard', () =>
    Effect.gen(function* () {
      const s = yield* panelSceneOf(pushedDetail, [], { activity: pushedActivity })
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      const third = { ...detail, headSha: thirdHead }
      settleDetailTimer(s, makeFoundDetailPage(third, PAGE_RECEIVED_AT + 2000))
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(otherNewerCommitText(FIXTURE_HEAD_SHA))
      s.expect(inSubmitDialog('button', 'See the changes')).toBeAbsent()
      s.expect(inSubmitDialog('button', `Review ${FIXTURE_HEAD_SHA.slice(0, 7)}`)).toBeAbsent()
      s.expect(inSubmitDialog('button', 'Load new commits')).toExist()
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), newCommitsNotice)).toExist()
      settleActivityRead(s, pushedActivity)
      s.resolve(ReadPullRequestFiles, filesReadAt(FIXTURE_HEAD_SHA, [makePullRequestFile()]))
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(third, PAGE_RECEIVED_AT + 2000),
        }),
      )
    }),
  )

  it.effect('clears the block after Cancel, showing the loaded diff in Files changed, then reopening Summary', () =>
    Effect.gen(function* () {
      const s = yield* panelScene()
      s.click(button('Submit review')).expectExact(ReadPullRequestFiles.make({ pullRequest: target }))
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
        }),
      )
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.click(inSubmitDialog('button', 'Cancel'))
      s.click(button(/^Files changed/u))
      settleActivityRead(s, pushedActivity)
      settleFilesRead(s, [makePullRequestFile()], pushedHead)
      s.click(button('Summary')).expectNone()
      s.click(button('Submit review')).change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(blocked).toBeAbsent()
    }),
  )

  it.effect('keeps the newer commit heard after a load when the files answer the commit already shown', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      const problem = Locator.attr('data-pr-review-problem', 'summary')
      const loadFailure = Locator.attr('data-pr-load-failure')
      s.click(button('Submit review'))
        .change(Locator.attr('value', 'approve'), { checked: true })
        .submit(submitForm)
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approval }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approval, output: { _tag: 'HeadMoved', headSha: pushedHead } })),
        )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, pushedHead))
      s.click(inSubmitDialog('button', 'Load new commits'))
        .expectExact(RefreshPullRequest.make({ pullRequest: target }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleFilesRead(
        settleDetailReads(s, {
          detail: makeFoundDetailPage({ ...detail, headSha: thirdHead }, PAGE_RECEIVED_AT + 2000),
          activity: makePullRequestActivity({ headSha: thirdHead }),
        }),
        [makePullRequestFile()],
        FIXTURE_HEAD_SHA,
      )
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage({ ...detail, headSha: thirdHead }, PAGE_RECEIVED_AT + 2000),
        }),
      )
      s.expect(blocked).toHaveAttribute('data-pr-submit-blocked', 'OtherCommit')
      s.expect(blocked).toHaveText(olderCommitText(FIXTURE_HEAD_SHA, thirdHead))
      s.expect(problem).toBeAbsent()
      s.expect(loadFailure).toBeAbsent()
    }),
  )

  it.effect('keeps the Found page, its chooser and tab title when a background detail read answers ForgeRequestFailed, starting no reread', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const s = yield* conversationScene(activity, [newestThread, queueMerges])
      s.click(button('Fix in thread'))
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([newestThread, queueMerges]))
        .expectMount(MoveFocusWithArrows({}))
        .expect(chooser)
        .toExist()
      expect(s.current.emitted).toEqual([])
      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeDetailOutcomePage(forgeFailure) }))
      s.expect(chooser).toExist()
      s.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('Add the merge queue')
      s.expect(button(/^Files changed/u)).toExist()
      s.expect(Locator.text(readAgainText, { exact: true })).toExist()
      expect(s.current.pending.map(entry => entry.command.name)).toEqual([])
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('keeps a Found page only for ForgeRequestFailed, still replaces it for the other answers, and keeps the first-read failure screen', () =>
    Effect.gen(function* () {
      const kept = yield* panelScene()
      kept.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
      kept.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeDetailOutcomePage(forgeFailure) }))
      kept.expect(button('Discussion')).toExist()
      kept.expect(Locator.text(readAgainText, { exact: true })).toExist()

      const missing = yield* panelScene()
      missing.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
      missing.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeDetailOutcomePage({ _tag: 'NotFound', message: 'GitHub shows no pull request github.com/octo-org/octo-repo#7' }),
        }),
      )
      missing.expect(button('Discussion')).toBeAbsent()
      missing.expect(Locator.attr('data-pr-not-found')).toExist()

      const signedOut = yield* panelScene()
      signedOut.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
      signedOut.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeDetailOutcomePage({
            _tag: 'SignInRequired',
            host: target.host,
            forgeName: 'GitHub',
            reason: 'signed-out',
            message: 'Nobody is signed in to GitHub with the GitHub CLI.',
            hint: 'Run `gh auth login --hostname github.com`.',
          }),
        }),
      )
      signedOut.expect(button('Discussion')).toBeAbsent()
      signedOut.expect(Locator.attr('data-pr-sign-in')).toExist()

      const unsupported = yield* panelScene()
      unsupported.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
      unsupported.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeDetailOutcomePage({ _tag: 'UnsupportedHost', host: target.host, message: 'That forge is not supported.' }),
        }),
      )
      unsupported.expect(button('Discussion')).toBeAbsent()
      unsupported.expect(Locator.inside(HtmlLocator.role('alert'), Locator.attr('data-panel-error-message'))).toHaveText('That forge is not supported.')

      const fresh = yield* HtmlScene.make(PullRequestDetailPanel, {})
      fresh.resolve(
        ReadPullRequestPanelParams,
        PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }),
      )
      settleDetailReads(fresh, { detail: makeDetailOutcomePage(forgeFailure) })
      fresh.expect(button('Discussion')).toBeAbsent()
      fresh.expect(Locator.inside(HtmlLocator.role('alert'), Locator.attr('data-panel-error-message'))).toHaveText('GitHub could not be read: answered 502')
      fresh.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist()
    }),
  )
})

const dragNewRef = (line: number) => ({ side: 'new' as const, line })
const dragOldRef = (line: number) => ({ side: 'old' as const, line })
const dragKeyOf = (ref: { readonly side: 'old' | 'new'; readonly line: number }) => `line-drag:"src/queue.ts",${JSON.stringify(ref.side)},${ref.line}`
const inQueueFile = (locator: Locator.Locator) => Locator.inside(Locator.attr('data-diff-file', 'src/queue.ts'), locator)

describe('Pull request panel: commenting on several lines and the redrawn line box', () => {
  const patch = ['@@ -1,4 +1,4 @@', ' line one', '-line two', '+line two b', ' line three', ' line four'].join('\n')
  const file = makePullRequestFile({ path: 'src/queue.ts', patch })
  const mouseDown = { ...shiftClick, shift: false }

  it.effect('drags down and up through the messages, marks the chosen rows and opens the range with its label, one-line boxes unchanged', () =>
    Effect.gen(function* () {
      const down = yield* filesScene({ files: [file] })
      down.fire(button('Comment on line 1'), 'pointerdown', mouseDown).expect(Locator.attr('data-diff-dragging')).toExist()
      down.subscription(dragKeyOf(dragNewRef(1)), reviewing(ReviewMessage.MovedLineDrag({ ref: dragNewRef(4) })))
      expect(down.all(Locator.attr('data-diff-commented'))).toHaveLength(5)
      down.expect(inQueueFile(Locator.attr('data-drag-target'))).toExist()
      down
        .subscription(dragKeyOf(dragNewRef(1)), reviewing(ReviewMessage.ReleasedLineDrag({ to: dragNewRef(4), overPressedButton: false })))
        .resolve(...focused)
        .expect(Locator.attr('data-pr-review-label'))
        .toHaveText('Lines 1 to 4')
        .expect(textbox('Comment on lines 1 to 4'))
        .toExist()
        .expect(Locator.attr('data-diff-dragging'))
        .toBeAbsent()
      expect(down.all(Locator.attr('data-diff-commented'))).toHaveLength(5)

      const up = yield* filesScene({ files: [file] })
      up.fire(button('Comment on line 4'), 'pointerdown', mouseDown)
      up.subscription(dragKeyOf(dragNewRef(4)), reviewing(ReviewMessage.MovedLineDrag({ ref: dragOldRef(2) })))
      up.subscription(dragKeyOf(dragNewRef(4)), reviewing(ReviewMessage.ReleasedLineDrag({ to: dragOldRef(2), overPressedButton: false }))).resolve(...focused)
      up.expect(Locator.attr('data-pr-review-label')).toHaveText('Lines removed 2 to 4')
      up.expect(textbox('Comment on lines removed 2 to 4')).toExist()

      const one = yield* filesScene({ files: [file] })
      one
        .click(button('Comment on line 4'))
        .resolve(...focused)
        .expect(Locator.attr('data-pr-review-label'))
        .toHaveText('Line 4')
        .expect(textbox('Comment on line 4'))
        .toExist()
        .expect(Locator.attr('data-drag-target'))
        .toBeAbsent()
      expect(one.all(Locator.attr('data-diff-commented'))).toHaveLength(1)
    }),
  )

  it.effect('shows Line above and Line below without a hand-off view, adds one line at a time and disables them at the block edges', () =>
    Effect.gen(function* () {
      const merged = makePullRequestDetail({
        number: 7,
        title: 'Add the merge queue',
        headSha: FIXTURE_HEAD_SHA,
        state: 'merged',
        mergedAt: '2026-12-14T00:00:00Z',
      })
      const s = yield* filesScene({ detail: merged })
      s.click(button('Comment on line 2'))
        .resolve(...focused)
        .type(textbox('Comment on line 2'), 'Why open?')
      s.expect(button('Line above')).toHaveAttribute('aria-disabled', 'false')
      s.expect(button('Line below')).toHaveAttribute('aria-disabled', 'true')
      s.expect(button('Line above')).toBeDisabled(false)
      s.expect(button('Line below')).toBeDisabled(false)
      s.expect(button('Choose lines')).toExist()
      s.expect(button(/^Add lines? to /u)).toBeAbsent()
      s.click(button('Line below')).expectIgnored()
      s.expect(textbox('Comment on line 2')).toHaveValue('Why open?')
      s.expect(button('Line below')).toHaveAttribute('aria-disabled', 'true')
      s.click(button('Line above'))
        .resolve(...focused)
        .expect(textbox('Comment on lines removed 2 to 2'))
        .toHaveValue('Why open?')
        .expect(Locator.attr('data-pr-review-label'))
        .toHaveText('Lines removed 2 to 2')
      s.expect(button('Line below')).toHaveAttribute('aria-disabled', 'true')
      s.expect(button('Line below')).toBeDisabled(false)
    }),
  )

  it.effect(
    'chooses lines from the box: the file’s rows take the full width and tint their numbers, the next line stretches the box and turns the choice off',
    () =>
      Effect.gen(function* () {
        const s = yield* filesScene({ files: [file] })
        s.click(button('Comment on line 4'))
          .resolve(...focused)
          .type(textbox('Comment on line 4'), 'Keep me')
        s.click(button('Choose lines'))
          .expect(button('Choose lines'))
          .toHaveAttribute('aria-pressed', 'true')
          .expect(Locator.attr('data-pr-review-label'))
          .toHaveText('Pick the other line')
          .expect(inQueueFile(Locator.attr('data-diff-picking')))
          .toExist()
          .expect(Locator.attr('data-line-button-wide'))
          .toExist()
        s.click(button('Comment on line 2'))
          .resolve(...focused)
          .expect(button('Choose lines'))
          .toHaveAttribute('aria-pressed', 'false')
          .expect(Locator.attr('data-pr-review-label'))
          .toHaveText('Lines 2 to 4')
          .expect(textbox('Comment on lines 2 to 4'))
          .toHaveValue('Keep me')
          .expect(Locator.attr('data-line-button-wide'))
          .toBeAbsent()
      }),
  )

  it.effect('turns Choose lines off and opens nothing else when a line of another file is pressed', () =>
    Effect.gen(function* () {
      const other = makePullRequestFile({ path: 'src/other.ts', patch: '@@ -1,2 +1,2 @@\n one\n-two\n+two b' })
      const s = yield* filesScene({ files: [file, other] })
      s.click(button('Comment on line 4'))
        .resolve(...focused)
        .click(button('Choose lines'))
        .expect(button('Choose lines'))
        .toHaveAttribute('aria-pressed', 'true')
      s.click(Locator.inside(Locator.attr('data-diff-file', 'src/other.ts'), button('Comment on line 2')))
      s.expect(button('Choose lines')).toHaveAttribute('aria-pressed', 'false')
      s.expect(Locator.attr('data-pr-review-label')).toHaveText('Line 4')
      expect(s.all(Locator.attr('data-pr-review-form', 'Line'))).toHaveLength(1)
      s.expect(textbox('Comment on line 4')).toExist()
      expect(s.all(Locator.inside(Locator.attr('data-diff-file', 'src/other.ts'), Locator.attr('data-diff-commented')))).toHaveLength(0)
    }),
  )

  it.effect('ignores a Ctrl+press and opens one box from a plain press', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ files: [file] })
      s.fire(button('Comment on line 4'), 'pointerdown', { ...mouseDown, ctrl: true })
        .expectIgnored()
        .expect(Locator.attr('data-diff-dragging'))
        .toBeAbsent()
      s.expect(button('Comment on lines 4 to 4')).toBeAbsent()
      s.click(button('Comment on line 4'))
        .resolve(...focused)
        .expect(Locator.attr('data-pr-review-label'))
        .toHaveText('Line 4')
        .expect(Locator.attr('data-pr-review-form', 'Line'))
        .toExist()
    }),
  )

  it.effect('cancels Choose lines when its open field is missing instead of stretching another open box', () =>
    Effect.gen(function* () {
      const hunk = parseUnifiedPatch(file.patch ?? '')[0]
      if (hunk === undefined) {
        throw new Error('missing hunk')
      }
      const anchor2 = { path: 'src/queue.ts', start: null, end: dragNewRef(2) }
      const field2: ReviewField = { _tag: 'Line', anchor: anchor2, quote: quotedLinesAt([hunk], anchor2) ?? '' }
      const line3 = hunk.lines.find(each => each.newLine === 3) ?? hunk.lines.at(-1)
      if (line3 === undefined) {
        throw new Error('missing line')
      }
      const Harness = Html.component({
        name: 'LineButtonHarness',
        model: Schema.Struct({ tag: Schema.String }),
        message: PullRequestDetailPanelMessage,
      }).make({
        init: () => ({ tag: '' }),
        update: ($, message) => $.evolve({ tag: message._tag === 'GotReviewMessage' ? message.message._tag : message._tag }),
        view: (h, model) => {
          const rendered = LineCommentButton(h, {
            path: 'src/queue.ts',
            hunk,
            hunks: [hunk],
            line: line3,
            writing: [field2],
            picking: true,
            pickingFieldKey: 'line:missing',
            choosingLines: false,
          })
          return h.div.children(rendered === null ? h.span() : rendered, h.span.attr('data-harness-tag', '').children(model.tag))
        },
      })
      const s = yield* HtmlScene.make(Harness, {})
      s.click(button('Comment on line 3')).expect(Locator.attr('data-harness-tag')).toHaveText('CancelledChooseLines')
    }),
  )

  it.effect('shows a several-line published thread’s range on its own line in the diff', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'thread-range',
        path: 'src/queue.ts',
        side: 'new',
        line: 4,
        startLine: 2,
        startSide: 'new',
        diffHunk: patch,
      })
      const s = yield* filesScene({ files: [file], activity: makePullRequestActivity({ threads: [thread] }) })
      s.expect(Locator.attr('data-pr-thread-range')).toHaveText('Lines 2 to 4')
    }),
  )
})

describe('Pull request panel: loaded activity reaches Fix all and Files changed', () => {
  it.effect('loads more threads for Fix all open remarks and drops the not-read note once all are read', () =>
    Effect.gen(function* () {
      const first = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const second = remarkThread('thread-2', 'src/drain.ts', 'Why drain?')
      const partial = makePullRequestActivity({ threads: [first], truncated: true, threadsTruncated: true, threadsTotalCount: 2 })
      const full = makePullRequestActivity({ threads: [first, second], threadsTotalCount: 2 })
      const s = yield* conversationScene(partial, [queueMerges])

      s.expect(fixAllButton).toHaveText('Fix 1 open remark in thread')
      s.expect(fixAllButton).toHaveAttribute(
        'data-tip',
        'Puts the 1 open remark in the message box of “Queue merges”, for you to review and send. Some remarks were not read from the forge; the message says so.',
      )
      s.click(button('Load more'))
        .expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
        .resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(full), depth: 2 }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(fixAllButton).toHaveText('Fix 2 open remarks in thread')
      s.expect(fixAllButton).toHaveAttribute('data-tip', 'Puts the 2 open remarks in the message box of “Queue merges”, for you to review and send')

      const prompt = fixAllPromptOf(full)
      expect(prompt).not.toContain('Some review remarks were not read')
      s.click(fixAllButton)
        .expectExact(readLinkedThreads)
        .resolve(ReadPullRequestLinkedThreads, handoffRead([queueMerges]))
        .emitted(...threadHandoff(queueMerges, prompt))
      s.expect(Locator.inside(fixAllArea, HtmlLocator.role('status'))).toHaveText(
        '2 open remarks were added to the message box of “Queue merges”: review them there, then send.',
      )
    }),
  )

  it.effect('shows the Files changed note only when discussions are truncated, and adds the loaded threads', () =>
    Effect.gen(function* () {
      const first = remarkThread('thread-1', 'src/queue.ts', 'Why open?')
      const second = remarkThread('thread-2', 'src/queue.ts', 'Why drain?')
      const partial = makePullRequestActivity({ threads: [first], truncated: true, threadsTruncated: true, threadsTotalCount: 2 })
      const full = makePullRequestActivity({ threads: [first, second], threadsTotalCount: 2 })
      const note = 'Some discussions are not read yet, so their threads are missing from this diff. The Discussion view has the rest.'

      const cut = yield* filesScene({ activity: partial })
      cut.expect(Locator.text(note)).toExist()
      const commentsCut = yield* filesScene({
        activity: makePullRequestActivity({ threads: [first], truncated: true, commentsTruncated: true, threadsTruncated: false, commentsTotalCount: 2 }),
      })
      commentsCut.expect(Locator.text(note)).toBeAbsent()

      const s = yield* conversationScene(partial, [queueMerges])
      s.click(button('Load more'))
        .expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
        .resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(full), depth: 2 }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.click(button(/^Files changed/))
      settleActivityRead(s, full, undefined, 2)
      const read = settleFilesRead(s, [makePullRequestFile()], FIXTURE_HEAD_SHA)
      if (read.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestDetail')) {
        read.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      }
      read.expect(Locator.attr('data-pr-thread', 'thread-2')).toExist()
      read.expect(Locator.text(note)).toBeAbsent()
    }),
  )

  it.effect('shows Write and Preview tabs in each of the five fields, with real tab semantics and arrow keys', () =>
    Effect.gen(function* () {
      const comment = yield* conversationScene(makePullRequestActivity())
      for (const locator of [inForm('Comment', tabOf('Write')), inForm('Comment', tabOf('Preview'))]) {
        comment.expect(locator).toExist()
      }
      comment.expect(inForm('Comment', HtmlLocator.role('tablist'))).toHaveAttribute('aria-label', 'Comment on the pull request writing mode')
      comment.expect(inForm('Comment', tabOf('Write'))).toHaveAttribute('aria-selected', 'true')
      comment.expect(inForm('Comment', tabOf('Write'))).toHaveAttribute('tabIndex', '0')
      comment.expect(inForm('Comment', tabOf('Preview'))).toHaveAttribute('aria-selected', 'false')
      comment.expect(inForm('Comment', tabOf('Preview'))).toHaveAttribute('tabIndex', '-1')
      comment
        .keydown(inForm('Comment', tabOf('Write')), 'ArrowRight')
        .resolve(...focused)
        .expect(inForm('Comment', tabOf('Preview')))
        .toHaveAttribute('aria-selected', 'true')
        .expect(inForm('Comment', HtmlLocator.role('tabpanel', { name: 'Preview' })))
        .toExist()
        .keydown(inForm('Comment', tabOf('Preview')), 'Home')
        .resolve(...focused)
        .expect(inForm('Comment', tabOf('Write')))
        .toHaveAttribute('aria-selected', 'true')

      const line = yield* filesScene()
      line
        .click(button('Comment on line 2'))
        .resolve(...focused)
        .expect(inForm('Line', tabOf('Write')))
        .toExist()
        .expect(inForm('Line', tabOf('Preview')))
        .toExist()

      const reply = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }))
      reply
        .click(button('Reply'))
        .resolve(...focused)
        .expect(inForm('Reply', tabOf('Write')))
        .toExist()
        .expect(inForm('Reply', tabOf('Preview')))
        .toExist()

      const edit = yield* conversationScene(makePullRequestActivity({ comments: [makePullRequestComment({ id: 'mine', viewerCanEdit: true })] }))
      edit
        .click(inRemark('mine', button('Edit')))
        .resolve(...focused)
        .expect(inForm('Edit', tabOf('Write')))
        .toExist()
        .expect(inForm('Edit', tabOf('Preview')))
        .toExist()

      const summary = yield* filesScene()
      summary.click(button('Submit review')).expect(hiddenSubmitTab('Write')).toExist().expect(hiddenSubmitTab('Preview')).toExist()
      summary.click(hiddenSubmitTab('Preview'))
      summary.expect(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-writing-preview'))).toHaveText('Nothing to preview')
    }),
  )

  it.effect('previews a comment exactly as it is drawn once sent: heading, list, code, link, quote and image', () =>
    Effect.gen(function* () {
      const body = [
        '# Heading',
        '',
        '- one',
        '- two',
        '',
        '```ts',
        'const x = 1',
        '```',
        '',
        'See [the docs](https://example.com/docs) and `inline`.',
        '',
        '> quoted line',
        '',
        '![Queue diagram](https://example.com/diagram.png)',
      ].join('\n')
      const drawn = makePullRequestComment({ id: 'drawn', body })
      const s = yield* conversationScene(makePullRequestActivity({ comments: [drawn] }))
      const preview = Locator.attr('data-pr-writing-preview')
      const remarkBody = inRemark('drawn', Locator.attr('data-pr-remark-body'))
      s.type(textbox('Comment on the pull request'), body)
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), HtmlLocator.role('tab', { name: 'Preview' })))
        .expect(preview)
        .toExist()
        .expect(remarkBody)
        .toExist()
      const shapeOf = (locator: Locator.Locator) => ({
        text: s.all(locator).map(Locator.textOf).join(''),
        headings: s.all(Locator.inside(locator, Locator.tag('h3'))).map(Locator.textOf),
        lists: s.all(Locator.inside(locator, Locator.tag('li'))).map(Locator.textOf),
        code: s.all(Locator.inside(locator, Locator.tag('code'))).map(Locator.textOf),
        links: s.all(Locator.inside(locator, Locator.tag('a'))).map(node => node.attrs?.['href']),
        quotes: s.all(Locator.inside(locator, Locator.tag('blockquote'))).map(Locator.textOf),
      })
      const shown = shapeOf(preview)
      expect(shown).toEqual(shapeOf(remarkBody))
      expect(shown.headings).toEqual(['Heading'])
      expect(shown.lists).toEqual(['one', 'two'])
      expect(shown.code).toEqual(['const x = 1\n', 'inline'])
      expect(shown.links).toContain('https://example.com/docs')
      expect(shown.quotes.map(quote => quote.trim())).toEqual(['quoted line'])
      const view = s.current.view()
      expect(imagePropsUnder(view, 'data-pr-remark-body').map(({ address, imageText }) => ({ address, imageText }))).toEqual([
        { address: 'https://example.com/diagram.png', imageText: { _tag: 'Remark', id: 'drawn' } },
      ])
      expect(imagePropsUnder(view, 'data-pr-writing-preview').map(({ address, imageText }) => ({ address, imageText }))).toEqual([
        { address: 'https://example.com/diagram.png', imageText: { _tag: 'Unsent' } },
      ])
    }),
  )

  it.effect('previews nothing for empty text, keeps the text through switching, and returns to Write after a send', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const writeTab = Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), HtmlLocator.role('tab', { name: 'Write' }))
      const previewTab = Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), HtmlLocator.role('tab', { name: 'Preview' }))
      const preview = Locator.attr('data-pr-writing-preview')
      s.click(previewTab)
        .expect(preview)
        .toHaveText('Nothing to preview')
        .click(writeTab)
        .resolve(...focused)
      s.type(box, 'Keep *this* text')
        .click(previewTab)
        .expect(preview)
        .toHaveText('Keep this text')
        .click(writeTab)
        .resolve(...focused)
        .expect(box)
        .toHaveValue('Keep *this* text')

      const write = { _tag: 'Comment', body: 'Keep *this* text' } as const
      s.click(previewTab).click(button('Comment')).expectExact(written(write)).resolve(WritePullRequestReview, accepted(write))
      settleConversationAgain(s, makePullRequestActivity({ comments: [makePullRequestComment({ body: 'Keep *this* text' })] }))
        .expect(writeTab)
        .toHaveAttribute('aria-selected', 'true')
        .expect(preview)
        .toBeAbsent()
        .expect(box)
        .toHaveValue('')
    }),
  )

  it.effect('redraws a memoized entry when its Edit field switches to Preview and back', () =>
    Effect.gen(function* () {
      const mine = makePullRequestComment({ id: 'mine', body: 'First', viewerCanEdit: true })
      const s = yield* conversationScene(makePullRequestActivity({ comments: [mine] }))
      const form = Locator.attr('data-pr-review-form', 'Edit')
      s.click(inRemark('mine', button('Edit')))
        .resolve(...focused)
        .click(Locator.inside(form, HtmlLocator.role('tab', { name: 'Preview' })))
        .expect(inRemark('mine', Locator.attr('data-pr-writing-preview')))
        .toExist()
      s.expect(inRemark('mine', Locator.attr('data-pr-writing-preview'))).toHaveText('First')
      s.click(Locator.inside(form, HtmlLocator.role('tab', { name: 'Write' }))).resolve(...focused)
      s.expect(inRemark('mine', textbox('Edit your comment'))).toHaveValue('First')
    }),
  )
  it.effect('opens a link in the summary preview in a new tab without moving the page behind the dialog', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      s.click(button('Submit review'))
        .type(inSubmitDialog('textbox', 'Review summary'), '[the comment](https://github.com/octo-org/octo-repo/pull/7#issuecomment-1)')
        .click(hiddenSubmitTab('Preview'))
      const preview = Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-writing-preview'))
      s.expect(Locator.inside(preview, Locator.tag('a'))).toHaveAttribute('target', '_blank')
      const anchors = anchorsUnder(s.current.view(), 'data-pr-writing-preview')
      expect(anchors).toHaveLength(1)
      expect(anchors[0]?.handlers['click']).toBeUndefined()
    }),
  )

  it.effect('submits from a Preview tab with Cmd/Ctrl+Enter', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const previewTab = Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), HtmlLocator.role('tab', { name: 'Preview' }))
      const write = { _tag: 'Comment', body: 'From the tab' } as const
      s.type(box, 'From the tab')
        .click(previewTab)
        .keydown(previewTab, 'Enter', { meta: true })
        .expectExact(written(write))
        .resolve(WritePullRequestReview, accepted(write))
      settleConversationAgain(s, makePullRequestActivity({ comments: [makePullRequestComment({ body: 'From the tab' })] }))

      const thread = makeReviewThread()
      const reply = yield* conversationScene(makePullRequestActivity({ threads: [thread] }))
      const replyBox = textbox('Reply to the thread on src/queue.ts, line 2')
      const replyPreview = Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), HtmlLocator.role('tab', { name: 'Preview' }))
      const replyWrite = { _tag: 'Reply', threadId: thread.id, body: 'Also from the tab' } as const
      reply
        .click(button('Reply'))
        .resolve(...focused)
        .type(replyBox, 'Also from the tab')
        .click(replyPreview)
        .keydown(replyPreview, 'Enter', { ctrl: true })
        .expectExact(written(replyWrite))
        .resolve(WritePullRequestReview, accepted(replyWrite))
      settleConversationAgain(reply, makePullRequestActivity({ threads: [makeReviewThread()] }))
    }),
  )

  it.effect('gives Escape from a Preview tab the text area meanings: no-op with text, close an empty field, cancel Choose lines', () =>
    Effect.gen(function* () {
      const comment = yield* conversationScene(makePullRequestActivity())
      const previewTab = Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), HtmlLocator.role('tab', { name: 'Preview' }))
      comment.type(textbox('Comment on the pull request'), 'Keep me').click(previewTab).keydown(previewTab, 'Escape').expectIgnored()
      comment.expect(Locator.attr('data-pr-writing-preview')).toExist()

      const reply = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }))
      const replyPreview = Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), HtmlLocator.role('tab', { name: 'Preview' }))
      reply
        .click(button('Reply'))
        .resolve(...focused)
        .click(replyPreview)
        .keydown(replyPreview, 'Escape')
      reply.expect(Locator.attr('data-pr-review-form', 'Reply')).toBeAbsent()

      const line = yield* filesScene()
      const linePreview = inForm('Line', HtmlLocator.role('tab', { name: 'Preview' }))
      line
        .click(button('Comment on line 2'))
        .resolve(...focused)
        .click(button('Choose lines'))
        .click(linePreview)
        .keydown(linePreview, 'Escape')
      line.expect(button('Choose lines')).toHaveAttribute('aria-pressed', 'false')
    }),
  )
  it.effect('offers local people at once, then puts the forge answer after them', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'mention', query: 'some' } as const
      s.type(box, '@some')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .expect(Locator.attr('data-pr-writing-option', 'someone-else'))
        .toExist()
      s.expect(Locator.attr('data-pr-writing-option', 'someone-else')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), Locator.attr('role', 'status'))).toHaveText('1 result')
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
      s.expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
      s.resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: 'comment',
            request,
            completion: {
              _tag: 'Mention',
              candidates: [
                { login: 'someone-else', name: 'Someone Else' },
                { login: 'grace', name: 'Grace Hopper' },
              ],
              truncated: false,
            },
          }),
        ),
      )
      const options = s.all(Locator.attr('data-pr-writing-option')).map(node => node.attrs?.['data-pr-writing-option'])
      expect(options).toEqual(['someone-else', 'grace'])
      s.expect(Locator.attr('data-pr-writing-option', 'someone-else')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), Locator.attr('role', 'status'))).toHaveText('2 results')
    }),
  )

  it.effect('completes a reference with listbox roles, arrow keys, Enter and a polite result count', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      const answer = {
        _tag: 'Reference' as const,
        candidates: [
          { number: 21, title: 'Retry storm', state: 'open' as const },
          { number: 22, title: 'Retry cap', state: 'closed' as const },
          { number: 23, title: 'Queue ledger', state: 'merged' as const },
        ],
        truncated: false,
      }
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(FindWritingCompletion, reviewing(ReviewMessage.WritingCompletionFound({ fieldKey: 'comment', request, completion: answer })))
        .expectNone()
      const list = s.current.get(HtmlLocator.role('listbox'))
      const listId = list.attrs?.['id']
      const boxNode = s.current.get(box)
      expect(boxNode.attrs?.['aria-autocomplete']).toBe('list')
      expect(boxNode.attrs?.['aria-expanded']).toBe('true')
      expect(boxNode.attrs?.['aria-controls']).toBe(listId)
      expect(boxNode.attrs?.['aria-activedescendant']).toBe(s.current.get(Locator.attr('data-pr-writing-option', '21')).attrs?.['id'])
      expect(list.attrs?.['aria-label']).toBe('Issues and pull requests')
      s.expect(Locator.attr('data-pr-writing-option', '21')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), Locator.attr('role', 'status'))).toHaveText('3 results')

      s.keydown(box, 'ArrowDown')
      s.expectDefaultPrevented(true)
      s.expect(Locator.attr('data-pr-writing-option', '22')).toHaveAttribute('aria-selected', 'true')
      s.keydown(box, 'ArrowUp')
      s.expectDefaultPrevented(true)
      s.expect(Locator.attr('data-pr-writing-option', '21')).toHaveAttribute('aria-selected', 'true')
      const insert = InsertWritingCompletion.make({ fieldKey: 'comment', start: 0, end: 3, replacement: '#21 ', expected: '#re' })
      s.keydown(box, 'Enter')
      s.expectDefaultPrevented(true)
      s.expectExact(insert).resolve(InsertWritingCompletion, reviewing(ReviewMessage.CompletedWritingInsertion({ fieldKey: 'comment' })))
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
      s.expect(box).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('inserts with Tab and submits with Ctrl+Enter while the completion list is open', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      const answer = {
        _tag: 'Reference' as const,
        candidates: [{ number: 22, title: 'Retry cap', state: 'closed' as const }],
        truncated: false,
      }
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(FindWritingCompletion, reviewing(ReviewMessage.WritingCompletionFound({ fieldKey: 'comment', request, completion: answer })))
      const insert = InsertWritingCompletion.make({ fieldKey: 'comment', start: 0, end: 3, replacement: '#22 ', expected: '#re' })
      s.keydown(box, 'Tab')
      s.expectDefaultPrevented(true)
      s.expectExact(insert).resolve(InsertWritingCompletion, reviewing(ReviewMessage.CompletedWritingInsertion({ fieldKey: 'comment' })))
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()

      const submit = yield* conversationScene(makePullRequestActivity())
      const submitBox = textbox('Comment on the pull request')
      const write = { _tag: 'Comment', body: '#re' } as const
      submit
        .type(submitBox, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(FindWritingCompletion, reviewing(ReviewMessage.WritingCompletionFound({ fieldKey: 'comment', request, completion: answer })))
      submit.keydown(submitBox, 'Enter', { ctrl: true })
      submit.expectDefaultPrevented(true)
      submit.expectExact(written(write)).resolve(WritePullRequestReview, accepted(write))
      settleConversationAgain(submit, makePullRequestActivity({ comments: [makePullRequestComment({ body: '#re' })] }))
    }),
  )

  it.effect('closes the list with Escape and keeps it closed for the same word while closed-list keys stay native', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(
          FindWritingCompletion,
          reviewing(
            ReviewMessage.WritingCompletionFound({
              fieldKey: 'comment',
              request,
              completion: { _tag: 'Reference', candidates: [{ number: 21, title: 'Retry storm', state: 'open' }], truncated: false },
            }),
          ),
        )
      s.keydown(box, 'Escape')
      s.expectDefaultPrevented(true)
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
      s.expect(box).toHaveAttribute('aria-expanded', 'false')
      s.expect(box).toHaveValue('#re')
      s.type(box, '#ret').expectNone()
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()

      const closed = yield* conversationScene(makePullRequestActivity())
      const closedBox = textbox('Comment on the pull request')
      closed.type(closedBox, 'hello').expectNone()
      closed.keydown(closedBox, 'ArrowDown').expectIgnored().expectDefaultPrevented(false)
      closed.keydown(closedBox, 'ArrowUp').expectIgnored().expectDefaultPrevented(false)
      closed.keydown(closedBox, 'Tab').expectIgnored().expectDefaultPrevented(false)
      closed.keydown(closedBox, 'Enter').expectIgnored().expectDefaultPrevented(false)
    }),
  )

  it.effect('replaces the word in the middle when its row is clicked and keeps the rest of the text', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, 'say #re now').expectNone()
      s.fire(box, 'keyup', {
        key: 'e',
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
        composing: false,
        repeat: false,
        editable: true,
        selectionStart: 7,
        selectionEnd: 7,
      })
      s.expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
      s.expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
      s.resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: 'comment',
            request,
            completion: {
              _tag: 'Reference',
              candidates: [{ number: 22, title: 'Retry cap', state: 'closed' }],
              truncated: false,
            },
          }),
        ),
      )
      const insert = InsertWritingCompletion.make({ fieldKey: 'comment', start: 4, end: 7, replacement: '#22 ', expected: '#re' })
      s.click(Locator.attr('data-pr-writing-option', '22'))
      s.expectExact(insert).resolve(InsertWritingCompletion, reviewing(ReviewMessage.CompletedWritingInsertion({ fieldKey: 'comment' })))
      s.type(box, 'say #22  now')
      s.expect(box).toHaveValue('say #22  now')
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
    }),
  )

  it.effect('closes the list when the forge fails without showing an error, while local people remain', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(FindWritingCompletion, reviewing(ReviewMessage.WritingCompletionFound({ fieldKey: 'comment', request, completion: null })))
        .expectNone()
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
      s.expect(box).toHaveAttribute('aria-expanded', 'false')
      s.expect(box).toHaveValue('#re')
      s.expect(Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), Locator.attr('role', 'alert'))).toBeAbsent()

      const mention = yield* conversationScene(makePullRequestActivity())
      const mentionBox = textbox('Comment on the pull request')
      const mentionRequest = { id: 1, kind: 'mention', query: 'some' } as const
      mention
        .type(mentionBox, '@some')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request: mentionRequest }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: mentionRequest })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request: mentionRequest }))
        .resolve(FindWritingCompletion, reviewing(ReviewMessage.WritingCompletionFound({ fieldKey: 'comment', request: mentionRequest, completion: null })))
        .expectNone()
      mention.expect(Locator.attr('data-pr-writing-option', 'someone-else')).toExist()
      mention.expect(Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), Locator.attr('role', 'alert'))).toBeAbsent()
      mention.expect(Locator.attr('data-pr-writing-searching')).toBeAbsent()
    }),
  )

  it.effect('closes the completion list with Escape inside the Submit review dialog', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      const summaryBox = inSubmitDialog('textbox', 'Review summary')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.click(button('Submit review'))
        .type(summaryBox, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'summary', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'summary', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'summary', request }))
        .resolve(
          FindWritingCompletion,
          reviewing(
            ReviewMessage.WritingCompletionFound({
              fieldKey: 'summary',
              request,
              completion: { _tag: 'Reference', candidates: [{ number: 21, title: 'Retry storm', state: 'open' }], truncated: false },
            }),
          ),
        )
      const hiddenListbox = HtmlLocator.role('listbox', { hidden: true })
      s.expect(hiddenListbox).toExist()
      s.keydown(summaryBox, 'Escape')
      s.expectDefaultPrevented(true)
      s.expect(hiddenListbox).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-review')).toExist()
      s.expect(summaryBox).toHaveValue('#re')
      s.type(summaryBox, '#ret').expectNone()
      s.expect(hiddenListbox).toBeAbsent()
      s.expect(Locator.attr('data-pr-submit-review')).toExist()
    }),
  )
  it.effect('redraws a memoized Reply entry when its completion list opens and receives an answer', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }))
      const box = textbox('Reply to the thread on src/queue.ts, line 2')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.click(button('Reply'))
        .resolve(...focused)
        .type(box, '#re')
      s.expectExact(WaitWritingCompletion.make({ fieldKey: 'reply:thread-1', request }))
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'reply:thread-1', request })))
      s.expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'reply:thread-1', request }))
      s.resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: 'reply:thread-1',
            request,
            completion: {
              _tag: 'Reference',
              candidates: [{ number: 21, title: 'Retry storm', state: 'open' }],
              truncated: false,
            },
          }),
        ),
      )
      s.expect(inThread('thread-1', Locator.attr('data-pr-writing-option', '21'))).toExist()
      s.expect(inThread('thread-1', HtmlLocator.role('listbox'))).toExist()
    }),
  )
  it.effect('keeps Enter, Tab and arrows native while the open list has no row, and closes it with Escape', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 'zz' } as const
      s.type(box, '#zz').expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.expect(Locator.attr('data-pr-writing-searching')).toExist()
      s.keydown(box, 'ArrowDown').expectIgnored().expectDefaultPrevented(false)
      s.keydown(box, 'Enter').expectIgnored().expectDefaultPrevented(false)
      s.keydown(box, 'Tab').expectIgnored().expectDefaultPrevented(false)
      s.keydown(box, 'Escape').expectDefaultPrevented(true)
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
      s.expect(box).toHaveValue('#zz')
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request }))).expectNone()
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()

      const noMatches = yield* conversationScene(makePullRequestActivity())
      const noMatchesBox = textbox('Comment on the pull request')
      const noMatchesRequest = { id: 1, kind: 'reference', query: 're' } as const
      noMatches
        .type(noMatchesBox, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request: noMatchesRequest }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: noMatchesRequest })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request: noMatchesRequest }))
        .resolve(
          FindWritingCompletion,
          reviewing(
            ReviewMessage.WritingCompletionFound({
              fieldKey: 'comment',
              request: noMatchesRequest,
              completion: { _tag: 'Reference', candidates: [], truncated: false },
            }),
          ),
        )
      noMatches.expect(HtmlLocator.role('listbox')).toExist()
      noMatches.expect(Locator.text('No matches')).toExist()
      noMatches.keydown(noMatchesBox, 'Escape').expectDefaultPrevented(true)
      noMatches.expect(HtmlLocator.role('listbox')).toBeAbsent()
      noMatches.expect(noMatchesBox).toHaveValue('#re')

      const line = yield* filesScene()
      line.click(button('Comment on line 2')).resolve(...focused)
      line.click(button('Choose lines')).expect(button('Choose lines')).toHaveAttribute('aria-pressed', 'true')
      const lineBox = textbox('Comment on line 2')
      const lineRequest = { id: 1, kind: 'reference', query: 'zz' } as const
      line
        .type(lineBox, '#zz')
        .expectExact(WaitWritingCompletion.make({ fieldKey: line2Key, request: lineRequest }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: line2Key, request: lineRequest })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: line2Key, request: lineRequest }))
        .resolve(FindWritingCompletion, reviewing(ReviewMessage.WritingCompletionFound({ fieldKey: line2Key, request: lineRequest, completion: null })))
      line.expect(HtmlLocator.role('listbox')).toBeAbsent()
      line.keydown(lineBox, 'Escape').expectDefaultPrevented(true)
      line.expect(button('Choose lines')).toHaveAttribute('aria-pressed', 'false')
      line.expect(lineBox).toHaveValue('#zz')
    }),
  )

  it.effect('does not let the document Escape listener cancel Choose lines when the open list took Escape', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      s.click(button('Comment on line 2')).resolve(...focused)
      s.click(button('Choose lines')).expect(button('Choose lines')).toHaveAttribute('aria-pressed', 'true')
      const box = textbox('Comment on line 2')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: line2Key, request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: line2Key, request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: line2Key, request }))
        .resolve(
          FindWritingCompletion,
          reviewing(
            ReviewMessage.WritingCompletionFound({
              fieldKey: line2Key,
              request,
              completion: {
                _tag: 'Reference',
                candidates: [{ number: 21, title: 'Retry storm', state: 'open' }],
                truncated: false,
              },
            }),
          ),
        )
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.keydown(box, 'Escape').expectDefaultPrevented(true)
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
      s.expect(button('Choose lines')).toHaveAttribute('aria-pressed', 'true')
      s.expect(Locator.attr('data-pr-review-form', 'Line')).toExist()
      s.fireDocument('keydown', { key: 'Escape', defaultPrevented: true }).expectIgnored()
      s.expect(button('Choose lines')).toHaveAttribute('aria-pressed', 'true')
      s.fireDocument('keydown', { key: 'Escape' }).expectNone()
      s.expect(button('Choose lines')).toHaveAttribute('aria-pressed', 'false')
    }),
  )

  it.effect('closes the list on blur, drops its waiting request and reopens it with a click back in the word', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const first = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, '#re').expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request: first }))
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.blur(box)
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
      s.expect(box).toHaveValue('#re')
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: first }))).expectNone()
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()

      s.click(box)
      s.resolve(ReadWritingCaret, reviewing(ReviewMessage.WritingCaretMoved({ fieldKey: 'comment', caret: 3, selectionEnd: 3, localPeople: [] })))
      const second = { id: 2, kind: 'reference', query: 're' } as const
      s.expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request: second }))
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: second })))
      s.expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request: second }))
      s.resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: 'comment',
            request: second,
            completion: { _tag: 'Reference', candidates: [{ number: 21, title: 'Retry storm', state: 'open' }], truncated: false },
          }),
        ),
      )
      s.expect(HtmlLocator.role('listbox')).toExist()
    }),
  )

  it.effect('keeps only one completion list open when typing in a second field, and groups waits by field', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity({ threads: [makeReviewThread()] }))
      const commentBox = textbox('Comment on the pull request')
      const replyBox = textbox('Reply to the thread on src/queue.ts, line 2')
      s.click(button('Reply')).resolve(...focused)
      const first = { id: 1, kind: 'mention', query: 's' } as const
      const second = { id: 2, kind: 'mention', query: 'r' } as const
      s.type(commentBox, '@s').expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request: first }))
      s.expect(Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), HtmlLocator.role('listbox'))).toExist()
      s.type(replyBox, '@r')
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.expect(Locator.inside(Locator.attr('data-pr-review-form', 'Comment'), HtmlLocator.role('listbox'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), HtmlLocator.role('listbox'))).toExist()
      const waits = s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/WaitWritingCompletion')
      expect(waits).toHaveLength(2)
      expect(waits.map(entry => entry.command.args)).toContainEqual({ fieldKey: 'reply:thread-1', request: second })
      expect(new Set(waits.map(entry => entry.command.groupKey)).size).toBe(2)
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: first })))
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'reply:thread-1', request: second })))
      s.expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'reply:thread-1', request: second }))
      s.resolve(FindWritingCompletion, reviewing(ReviewMessage.WritingCompletionFound({ fieldKey: 'reply:thread-1', request: second, completion: null })))
    }),
  )

  it.effect('uses the real field selection after compositionend instead of guessing the end of the text', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity()
      const drafts: ReviewDrafts = { ...noReviewDrafts, texts: [{ field: { _tag: 'Comment' }, text: 'caf here, cc @ali' }] }
      const s = settleActivityRead((yield* panelSceneOf(detail, [], { drafts })).click(button('Discussion')), activity)
      const box = textbox('Comment on the pull request')
      s.expect(box).toHaveValue('caf here, cc @ali')
      s.fire(box, 'keyup', {
        key: 'f',
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
        composing: false,
        repeat: false,
        editable: true,
        selectionStart: 3,
        selectionEnd: 3,
      }).expectNone()
      s.fire(box, 'input', { value: 'café here, cc @ali', composing: true, inputType: 'insertCompositionText' })
      s.expect(box).toHaveValue('café here, cc @ali')
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
      s.compositionEnd(box, 'café here, cc @ali')
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadWritingCaret')).toHaveLength(1)
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/WaitWritingCompletion')).toHaveLength(0)
      s.resolve(ReadWritingCaret, reviewing(ReviewMessage.WritingCaretMoved({ fieldKey: 'comment', caret: 4, selectionEnd: 4, localPeople: [] })))
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
      s.expect(box).toHaveValue('café here, cc @ali')
      s.keydown(box, 'Enter').expectIgnored().expectDefaultPrevented(false)
      expect(s.current.pending).toHaveLength(0)
    }),
  )

  it.effect('follows composing input and filters the list while composing, ignoring composing keys and inserting the word once on a row tap', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'alice-comment', author: { login: 'alice', avatarUrl: '' } })],
      })
      const s = yield* conversationScene(activity)
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'mention', query: '' } as const
      s.type(box, '@', { composing: true }).expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
      s.expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
      s.resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: 'comment',
            request,
            completion: { _tag: 'Mention', candidates: [], truncated: false },
          }),
        ),
      )
      s.type(box, '@a', { composing: true })
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.type(box, '@al', { composing: true })
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.expect(Locator.attr('data-pr-writing-option', 'alice')).toExist()
      s.expect(Locator.attr('data-pr-writing-option', 'grace')).toBeAbsent()
      s.keydown(box, 'Enter', { composing: true }).expectIgnored().expectDefaultPrevented(false)
      s.expect(box).toHaveValue('@al')
      s.fire(box, 'keyup', {
        key: 'l',
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
        composing: true,
        repeat: false,
        editable: true,
        selectionStart: 3,
        selectionEnd: 3,
      }).expectIgnored()
      expect(s.current.pending).toHaveLength(0)
      s.click(Locator.attr('data-pr-writing-option', 'alice'))
      s.expectExact(InsertWritingCompletion.make({ fieldKey: 'comment', start: 0, end: 3, replacement: '@alice ', expected: '@al', composing: true }))
      s.resolve(InsertWritingCompletion, reviewing(ReviewMessage.CompletedWritingInsertion({ fieldKey: 'comment' })))
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
    }),
  )

  it.effect('keeps the first pointer position at opening as a reference so a resting pointer cannot choose a row, and selects on a real move', () =>
    Effect.gen(function* () {
      const resting = yield* openReferenceCompletionAtOpening()
      resting.s.fire(Locator.attr('data-pr-writing-option', '24'), 'mouseenter', { x: 40, y: 50 })
      resting.s.expect(Locator.attr('data-pr-writing-option', '21')).toHaveAttribute('aria-selected', 'true')
      resting.s.expect(Locator.attr('data-pr-writing-option', '24')).toHaveAttribute('aria-selected', 'false')
      resting.s.keydown(resting.box, 'Enter').expectDefaultPrevented(true)
      resting.s
        .expectExact(InsertWritingCompletion.make({ fieldKey: 'comment', start: 0, end: 3, replacement: '#21 ', expected: '#re' }))
        .resolve(InsertWritingCompletion, reviewing(ReviewMessage.CompletedWritingInsertion({ fieldKey: 'comment' })))
      resting.s.expect(HtmlLocator.role('listbox')).toBeAbsent()

      const moved = yield* openReferenceCompletionAtOpening()
      moved.s.fire(Locator.attr('data-pr-writing-option', '24'), 'mousemove', {})
      moved.s.expect(Locator.attr('data-pr-writing-option', '24')).toHaveAttribute('aria-selected', 'true')
      moved.s.expect(Locator.attr('data-pr-writing-option', '21')).toHaveAttribute('aria-selected', 'false')
    }),
  )

  it.effect('prevents mousedown on the whole list outside rows so the list stays open and focus stays in the field', () =>
    Effect.gen(function* () {
      const pointer = { button: 0, x: 10, y: 10, ctrl: false, shift: false, alt: false, meta: false, pointerType: 'mouse' }
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(
          FindWritingCompletion,
          reviewing(
            ReviewMessage.WritingCompletionFound({
              fieldKey: 'comment',
              request,
              completion: { _tag: 'Reference', candidates: [], truncated: false },
            }),
          ),
        )
      s.expect(Locator.text('No matches')).toExist()
      s.fire(Locator.text('No matches'), 'mousedown', pointer).expectDefaultPrevented(true).expectNone()
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.fire(HtmlLocator.role('listbox'), 'mousedown', pointer).expectDefaultPrevented(true).expectNone()
      s.expect(HtmlLocator.role('listbox')).toExist()

      const searching = yield* conversationScene(makePullRequestActivity())
      const searchingBox = textbox('Comment on the pull request')
      const searchingRequest = { id: 1, kind: 'reference', query: 'zz' } as const
      searching
        .type(searchingBox, '#zz')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request: searchingRequest }))
        .expect(HtmlLocator.role('listbox'))
        .toExist()
      const searchingText = Locator.inside(HtmlLocator.role('listbox'), Locator.text('Searching…'))
      searching.expect(searchingText).toExist()
      searching.fire(searchingText, 'mousedown', pointer).expectDefaultPrevented(true)
      searching.expect(HtmlLocator.role('listbox')).toExist()
      searching.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: searchingRequest })))
      searching.expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request: searchingRequest }))
      searching.resolve(
        FindWritingCompletion,
        reviewing(
          ReviewMessage.WritingCompletionFound({
            fieldKey: 'comment',
            request: searchingRequest,
            completion: { _tag: 'Reference', candidates: [], truncated: false },
          }),
        ),
      )
    }),
  )

  it.effect('moves selection on repeated arrow keys while repeated submit, insert and close stay stopped', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(
          FindWritingCompletion,
          reviewing(
            ReviewMessage.WritingCompletionFound({
              fieldKey: 'comment',
              request,
              completion: {
                _tag: 'Reference',
                candidates: [
                  { number: 21, title: 'Retry storm', state: 'open' },
                  { number: 22, title: 'Retry cap', state: 'closed' },
                  { number: 23, title: 'Queue ledger', state: 'merged' },
                ],
                truncated: false,
              },
            }),
          ),
        )
      s.keydown(box, 'ArrowDown', { repeat: true }).expectDefaultPrevented(true)
      s.expect(Locator.attr('data-pr-writing-option', '22')).toHaveAttribute('aria-selected', 'true')
      s.keydown(box, 'ArrowDown', { repeat: true }).expectDefaultPrevented(true)
      s.expect(Locator.attr('data-pr-writing-option', '23')).toHaveAttribute('aria-selected', 'true')
      s.keydown(box, 'Enter', { repeat: true }).expectIgnored().expectDefaultPrevented(false)
      s.keydown(box, 'Tab', { repeat: true }).expectIgnored().expectDefaultPrevented(false)
      s.keydown(box, 'Escape', { repeat: true }).expectIgnored().expectDefaultPrevented(false)
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.expect(Locator.attr('data-pr-writing-option', '23')).toHaveAttribute('aria-selected', 'true')
      expect(s.current.pending).toHaveLength(0)
    }),
  )

  it.effect('leaves arrows with Shift, Cmd, Ctrl or Alt to the text', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(
          FindWritingCompletion,
          reviewing(
            ReviewMessage.WritingCompletionFound({
              fieldKey: 'comment',
              request,
              completion: {
                _tag: 'Reference',
                candidates: [
                  { number: 21, title: 'Retry storm', state: 'open' },
                  { number: 22, title: 'Retry cap', state: 'closed' },
                ],
                truncated: false,
              },
            }),
          ),
        )
      for (const modifier of ['shift', 'ctrl', 'meta', 'alt'] as const) {
        s.keydown(box, 'ArrowDown', { [modifier]: true })
          .expectIgnored()
          .expectDefaultPrevented(false)
        s.expect(Locator.attr('data-pr-writing-option', '21')).toHaveAttribute('aria-selected', 'true')
        s.expect(Locator.attr('data-pr-writing-option', '22')).toHaveAttribute('aria-selected', 'false')
        s.expect(HtmlLocator.role('listbox')).toExist()
      }
    }),
  )

  it.effect('closes the list when a selection is not an empty caret', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(
          FindWritingCompletion,
          reviewing(
            ReviewMessage.WritingCompletionFound({
              fieldKey: 'comment',
              request,
              completion: {
                _tag: 'Reference',
                candidates: [{ number: 21, title: 'Retry storm', state: 'open' }],
                truncated: false,
              },
            }),
          ),
        )
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.fire(box, 'keyup', {
        key: 'ArrowRight',
        shift: true,
        ctrl: false,
        alt: false,
        meta: false,
        composing: false,
        repeat: false,
        editable: true,
        selectionStart: 0,
        selectionEnd: 3,
      })
      s.expect(HtmlLocator.role('listbox')).toBeAbsent()
      s.expect(box).toHaveAttribute('aria-expanded', 'false')
      s.keydown(box, 'Enter').expectIgnored().expectDefaultPrevented(false)
      s.keydown(box, 'Tab').expectIgnored().expectDefaultPrevented(false)
      expect(s.current.pending).toHaveLength(0)
    }),
  )

  it.effect('treats the first pointer position as a reference and moves the active row on a real mouse move', () =>
    Effect.gen(function* () {
      const s = yield* conversationScene(makePullRequestActivity())
      const box = textbox('Comment on the pull request')
      const request = { id: 1, kind: 'reference', query: 're' } as const
      s.type(box, '#re')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'comment', request }))
        .resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request })))
        .expectExact(FindWritingCompletion.make({ pullRequest: target, fieldKey: 'comment', request }))
        .resolve(
          FindWritingCompletion,
          reviewing(
            ReviewMessage.WritingCompletionFound({
              fieldKey: 'comment',
              request,
              completion: {
                _tag: 'Reference',
                candidates: [
                  { number: 21, title: 'Retry storm', state: 'open' },
                  { number: 22, title: 'Retry cap', state: 'closed' },
                  { number: 23, title: 'Queue ledger', state: 'merged' },
                ],
                truncated: false,
              },
            }),
          ),
        )
      s.fire(Locator.attr('data-pr-writing-option', '22'), 'mouseenter', { x: 10, y: 20 })
      s.expect(Locator.attr('data-pr-writing-option', '21')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-pr-writing-option', '22')).toHaveAttribute('aria-selected', 'false')
      s.fire(Locator.attr('data-pr-writing-option', '22'), 'mousemove', {})
      s.expect(Locator.attr('data-pr-writing-option', '22')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-pr-writing-option', '21')).toHaveAttribute('aria-selected', 'false')
      s.fire(Locator.attr('data-pr-writing-option', '23'), 'mouseenter', { x: 10, y: 20 })
      s.expect(Locator.attr('data-pr-writing-option', '22')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-pr-writing-option', '23')).toHaveAttribute('aria-selected', 'false')
      s.fire(Locator.attr('data-pr-writing-option', '23'), 'mouseenter', { x: 12, y: 20 })
      s.expect(Locator.attr('data-pr-writing-option', '23')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-pr-writing-option', '22')).toHaveAttribute('aria-selected', 'false')
    }),
  )
})

describe('Pull request panel: cancelled fields keep their text', () => {
  it.effect('keeps a cancelled reply, reopens it with Reply and Continue, and discards it with focus back on Reply', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const s = yield* conversationScene(activity)
      const box = textbox('Reply to the thread on src/queue.ts, line 2')
      const closed = inThread('thread-1', Locator.attr('data-pr-closed-text', 'reply'))
      s.click(inThread('thread-1', button('Reply')))
        .resolve(...focused)
        .type(box, 'Because.')
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), button('Cancel')))
        .expect(box)
        .toBeAbsent()
        .expect(closed)
        .toHaveText(/Unfinished reply.*Because\./u)
        .expect(inThread('thread-1', button('Continue')))
        .toExist()
        .expect(inThread('thread-1', button('Discard')))
        .toExist()
        .click(inThread('thread-1', button('Reply')))
        .resolve(...focused)
        .expect(box)
        .toHaveValue('Because.')
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), button('Cancel')))
        .expect(box)
        .toBeAbsent()
        .expect(closed)
        .toExist()
        .click(inThread('thread-1', button('Continue')))
        .resolve(...focused)
        .expect(box)
        .toHaveValue('Because.')
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), button('Cancel')))
        .expect(closed)
        .toExist()
        .click(Locator.inside(closed, button('Discard')))
        .resolve(...focused)
        .expect(closed)
        .toBeAbsent()
        .expect(box)
        .toBeAbsent()
    }),
  )

  it.effect('closes an open completion list on Cancel and reopens the kept text with no list', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const s = yield* conversationScene(activity)
      const box = textbox('Reply to the thread on src/queue.ts, line 2')
      const request = { id: 1, kind: 'mention', query: '' } as const
      s.click(inThread('thread-1', button('Reply')))
        .resolve(...focused)
        .type(box, '@')
        .expectExact(WaitWritingCompletion.make({ fieldKey: 'reply:thread-1', request }))
      s.expect(HtmlLocator.role('listbox')).toExist()
      s.click(Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), button('Cancel')))
        .expect(box)
        .toBeAbsent()
        .expect(inThread('thread-1', Locator.attr('data-pr-closed-text', 'reply')))
        .toHaveText(/Unfinished reply.*@/u)
        .expect(HtmlLocator.role('listbox'))
        .toBeAbsent()
      s.resolve(WaitWritingCompletion, reviewing(ReviewMessage.WritingCompletionReady({ fieldKey: 'reply:thread-1', request }))).expectNone()
      s.click(inThread('thread-1', button('Continue')))
        .resolve(...focused)
        .expect(box)
        .toHaveValue('@')
        .expect(Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), HtmlLocator.role('listbox')))
        .toBeAbsent()
        .expect(box)
        .toHaveAttribute('aria-expanded', 'false')
        .expectNone()
    }),
  )

  it.effect('keeps a cancelled edit, reopens it with Edit and Continue, and says when the comment changed on GitHub', () =>
    Effect.gen(function* () {
      const mine = makePullRequestComment({ id: 'mine', body: 'Frist', viewerCanEdit: true })
      const s = yield* conversationScene(makePullRequestActivity({ comments: [mine] }))
      const box = textbox('Edit your comment')
      const closed = inRemark('mine', Locator.attr('data-pr-closed-text', 'edit'))
      s.click(inRemark('mine', button('Edit')))
        .resolve(...focused)
        .type(box, 'First')
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Edit'), button('Cancel')))
        .expect(box)
        .toBeAbsent()
        .expect(closed)
        .toHaveText(/Unfinished edit.*First/u)
        .click(inRemark('mine', button('Edit')))
        .resolve(...focused)
        .expect(box)
        .toHaveValue('First')
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Edit'), button('Cancel')))
        .expect(box)
        .toBeAbsent()
        .expect(closed)
        .toHaveText(/Unfinished edit.*First/u)
        .click(inRemark('mine', button('Continue')))
        .resolve(...focused)
        .expect(box)
        .toHaveValue('First')
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Edit'), button('Cancel')))
        .expect(closed)
        .toExist()
      refreshConversation(s, { activity: makePullRequestActivity({ comments: [{ ...mine, body: 'Second on GitHub' }] }) })
        .expect(inRemark('mine', Locator.attr('data-pr-edit-changed', '')))
        .toHaveText('The comment changed on GitHub since this edit began.')
        .expect(closed)
        .toHaveText(/Unfinished edit.*First/u)
    }),
  )

  it.effect('shows a closed reply and a closed edit whose thread or comment is gone as lost text with Discard', () =>
    Effect.gen(function* () {
      const drafts: ReviewDrafts = {
        comments: [],
        texts: [],
        closedTexts: [
          { field: { _tag: 'Reply', threadId: 'gone' }, text: 'So that it drains.', started: '' },
          { field: { _tag: 'Edit', commentId: 'gone-comment', place: 'conversation' }, text: 'My kept edit', started: 'Old text' },
        ],
        unanswered: [],
      }
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const s = settleActivityRead((yield* panelSceneOf(detail, [], { drafts })).click(button('Discussion')), activity)
      s.expect(Locator.attr('data-pr-lost-reply', 'gone'))
        .toHaveText(/So that it drains\./u)
        .expect(Locator.attr('data-pr-lost-edit', 'gone-comment'))
        .toHaveText(/My kept edit/u)
        .click(Locator.inside(Locator.attr('data-pr-lost-edit', 'gone-comment'), button('Discard')))
        .resolve(HtmlCommand.Focus, { found: false })
        .resolve(...focused)
        .expect(Locator.attr('data-pr-lost-edit', 'gone-comment'))
        .toBeAbsent()
        .click(Locator.inside(Locator.attr('data-pr-lost-reply', 'gone'), button('Discard')))
        .resolve(HtmlCommand.Focus, { found: false })
        .resolve(...focused)
        .expect(Locator.attr('data-pr-lost-reply', 'gone'))
        .toBeAbsent()
    }),
  )

  it.effect('keeps Escape as today: a field with text stays open, an empty field closes, and Cancel keeps the text', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const reply = yield* conversationScene(activity)
      const box = textbox('Reply to the thread on src/queue.ts, line 2')
      const closedReply = inThread('thread-1', Locator.attr('data-pr-closed-text', 'reply'))
      reply
        .click(inThread('thread-1', button('Reply')))
        .resolve(...focused)
        .type(box, 'Keep me')
        .keydown(box, 'Escape')
        .expectIgnored()
      reply.expect(box).toHaveValue('Keep me')
      reply.expect(closedReply).toBeAbsent()
      reply
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Reply'), button('Cancel')))
        .expect(box)
        .toBeAbsent()
        .expect(closedReply)
        .toExist()

      const empty = yield* conversationScene(activity)
      const emptyBox = textbox('Reply to the thread on src/queue.ts, line 2')
      empty
        .click(inThread('thread-1', button('Reply')))
        .resolve(...focused)
        .keydown(emptyBox, 'Escape')
      empty.expect(emptyBox).toBeAbsent()
      empty.expect(inThread('thread-1', Locator.attr('data-pr-closed-text', 'reply'))).toBeAbsent()

      const mine = makePullRequestComment({ id: 'mine', body: 'Original', viewerCanEdit: true })
      const edit = yield* conversationScene(makePullRequestActivity({ comments: [mine] }))
      const editBox = textbox('Edit your comment')
      const closedEdit = inRemark('mine', Locator.attr('data-pr-closed-text', 'edit'))
      edit
        .click(inRemark('mine', button('Edit')))
        .resolve(...focused)
        .type(editBox, 'Changed')
        .keydown(editBox, 'Escape')
        .expectIgnored()
      edit.expect(editBox).toHaveValue('Changed')
      edit.expect(closedEdit).toBeAbsent()
      edit
        .click(Locator.inside(Locator.attr('data-pr-review-form', 'Edit'), button('Cancel')))
        .expect(editBox)
        .toBeAbsent()
        .expect(closedEdit)
        .toExist()
    }),
  )

  it.effect('says an edit of a comment not among those read here when a thread has a next page', () =>
    Effect.gen(function* () {
      const drafts: ReviewDrafts = {
        ...noReviewDrafts,
        closedTexts: [
          {
            field: { _tag: 'Edit', commentId: 'later', place: 'conversation' },
            text: 'My kept edit',
            started: 'Old text',
          },
        ],
      }
      const activity = makePullRequestActivity({ threads: [makeReviewThread({ nextCommentsCursor: 'c1' })] })
      const s = settleActivityRead((yield* panelSceneOf(detail, [], { drafts })).click(button('Discussion')), activity)
      s.expect(Locator.attr('data-pr-lost-edit', 'later')).toHaveText(/You wrote this edit to a comment that is not among those read here:/u)
    }),
  )

  it.effect('shows the maybe-sent notice where an edit field was left with an unanswered write', () =>
    Effect.gen(function* () {
      const mine = makePullRequestComment({ id: 'mine', body: 'Original', viewerCanEdit: true })
      const write = { _tag: 'EditComment', commentId: 'mine', place: 'conversation', body: 'Changed' } as const
      const drafts: ReviewDrafts = { ...noReviewDrafts, unanswered: [write] }
      const activity = makePullRequestActivity({ comments: [mine] })
      const s = settleActivityRead((yield* panelSceneOf(detail, [], { drafts })).click(button('Discussion')), activity)
      s.expect(inRemark('mine', Locator.attr('data-pr-maybe-sent', 'edit:mine'))).toExist()
    }),
  )

  it.effect('shows the unanswered bodies of a lost reply and a lost edit', () =>
    Effect.gen(function* () {
      const drafts: ReviewDrafts = {
        ...noReviewDrafts,
        unanswered: [
          { _tag: 'Reply', threadId: 'gone', body: 'Sent reply body.' },
          { _tag: 'EditComment', commentId: 'gone-comment', place: 'conversation', body: 'Sent edit body.' },
        ],
      }
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const s = settleActivityRead((yield* panelSceneOf(detail, [], { drafts })).click(button('Discussion')), activity)
      s.expect(Locator.attr('data-pr-lost-reply', 'gone')).toHaveText(/Sent reply body\./u)
      s.expect(Locator.attr('data-pr-lost-edit', 'gone-comment')).toHaveText(/Sent edit body\./u)
    }),
  )

  it.effect('warns in an open restored edit when the comment changed on GitHub since it started, and Save stays possible', () =>
    Effect.gen(function* () {
      const mine = makePullRequestComment({ id: 'mine', body: 'New on GitHub', viewerCanEdit: true })
      const drafts: ReviewDrafts = {
        ...noReviewDrafts,
        texts: [{ field: { _tag: 'Edit', commentId: 'mine', place: 'conversation' }, text: 'My open edit', started: 'Old on GitHub' }],
      }
      const activity = makePullRequestActivity({ comments: [mine] })
      const s = settleActivityRead((yield* panelSceneOf(detail, [], { drafts })).click(button('Discussion')), activity)
      s.expect(inRemark('mine', Locator.attr('data-pr-edit-changed', ''))).toHaveText('The comment changed on GitHub since this edit began.')
      s.expect(inRemark('mine', button('Save'))).toBeDisabled(false)
    }),
  )

  it.effect('shows a refused reply beside its kept unfinished text and beside the thread after Discard', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ threads: [makeReviewThread()] })
      const reply = { _tag: 'Reply', threadId: 'thread-1', body: 'A' } as const
      const box = textbox('Reply to the thread on src/queue.ts, line 2')
      const form = Locator.attr('data-pr-review-form', 'Reply')
      const closed = inThread('thread-1', Locator.attr('data-pr-closed-text', 'reply'))
      const refused = reviewing(
        ReviewMessage.SucceededWriteReview({
          pullRequest: target,
          write: reply,
          output: { _tag: 'Blocked', message: 'The conversation is locked.' },
        }),
      )

      const kept = yield* conversationScene(activity)
      kept
        .click(inThread('thread-1', button('Reply')))
        .resolve(...focused)
        .type(box, 'A')
        .submit(form)
        .expectExact(written(reply))
        .type(box, 'A more')
        .click(Locator.inside(form, button('Cancel')))
        .expect(closed)
        .toHaveText(/A more/u)
        .resolve(WritePullRequestReview, refused)
      kept
        .expect(closed)
        .toHaveText(/A more/u)
        .expect(Locator.inside(closed, Locator.attr('data-pr-review-problem', 'reply:thread-1')))
        .toHaveText('The conversation is locked.')

      const discarded = yield* conversationScene(activity)
      discarded
        .click(inThread('thread-1', button('Reply')))
        .resolve(...focused)
        .type(box, 'A')
        .submit(form)
        .expectExact(written(reply))
        .type(box, 'A more')
        .click(Locator.inside(form, button('Cancel')))
        .expect(closed)
        .toExist()
        .click(Locator.inside(closed, button('Discard')))
        .resolve(...focused)
        .expect(closed)
        .toBeAbsent()
        .resolve(WritePullRequestReview, refused)
        .expect(inThread('thread-1', Locator.attr('data-pr-closed-text', 'reply')))
        .toBeAbsent()
        .expect(inThread('thread-1', Locator.attr('data-pr-review-problem', 'reply:thread-1')))
        .toHaveText('The conversation is locked.')
    }),
  )
})
