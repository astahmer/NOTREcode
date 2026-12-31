import '../../support/no-network.ts'
import { Html, HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { DateTime, Effect, Schema } from 'effect'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestCommit } from '../../../src/domain/pull-request-commits.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import type { PatchLine } from '../../../src/domain/unified-patch.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { githubForgeLinks } from '../../support/forge-links-fixtures.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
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
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage, gotViewedFilesMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { FilesChanged } from '../../../src/ui/pull-request-detail/pull-request-files-view.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { initialReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { initialReactorsState } from '../../../src/ui/pull-request-reactors/reactor-state.ts'
import { noReviewPermissions } from '../../../src/ui/pull-request-review/review-context.ts'
import type { ReviewContext } from '../../../src/ui/pull-request-review/review-context.ts'
import { chosenLineButtonKey, initialChosenLinesState } from '../../../src/ui/pull-request-handoff/chosen-lines-state.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import type { ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import {
  makeFoundActivityPage,
  makeFoundChecksPage,
  makeFoundDetailPage,
  settleActivityRead,
  settleDetailReads,
  settleDraftsRestored,
} from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { ChosenLinesBelowRef, ChosenLineButtonRef, ChosenLinesActionRef } from '../../../src/ui/pull-request-handoff/chosen-lines-view.ts'
import { chosenLinesContext } from '../../../src/ui/pull-request-handoff/handoff-messages.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { PullRequestActivityUnreadable } from '../../../src/ui/queries/get-pull-request-activity.ts'
import { ReadPullRequestViewedFiles, WritePullRequestFileViewed } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { HighlightPullRequestCommitFiles, ReadPullRequestCommitFiles, ReadPullRequestCommits } from '../../../src/ui/pull-request-commits/commits-commands.ts'

const target = makePullRequestTarget(7)

const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: FIXTURE_HEAD_SHA })
const sha1 = '1111111111111111111111111111111111111111'
const sha2 = '2222222222222222222222222222222222222222'
const queueMerges: LinkedThread = { threadId: ThreadId.make('t1'), title: 'Queue merges', linkedAt: DateTime.makeUnsafe('2026-12-13T09:00:00Z') }
const noReviewRights = makePullRequestActivity({
  permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false },
})

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const textbox = (name: string | RegExp) => HtmlLocator.role('textbox', { name })
const bar = Locator.attr('data-pr-chosen-lines-bar')
const inBar = (locator: Locator.Locator) => Locator.inside(bar, locator)
const inFieldAction = (locator: Locator.Locator) => Locator.inside(Locator.attr('data-pr-review-form', 'Line'), locator)
const hint = Locator.attr('data-pr-choose-lines-hint')
const focused = [HtmlCommand.Focus, { found: true }] as const
const shiftClick = { button: 0, x: 0, y: 0, shift: true, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }

const patchLines = parseUnifiedPatch(makePullRequestFile().patch ?? '')[0]?.lines ?? []
const lineAt = (index: number): PatchLine => {
  const line = patchLines[index]
  if (line === undefined) {
    throw new Error('fixture line missing')
  }
  return line
}

const filesReadAt = (files: ReadonlyArray<PullRequestFile>, headSha: string = FIXTURE_HEAD_SHA) =>
  PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
    output: { _tag: 'Found', files: { headSha, files, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
  })

const panelScene = (
  options: {
    readonly detail?: PullRequestDetail
    readonly activity?: PullRequestActivity
    readonly files?: ReadonlyArray<PullRequestFile>
    readonly linkedThreads?: ReadonlyArray<LinkedThread>
    readonly drafts?: ReviewDrafts
  } = {},
) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(options.detail ?? detail),
      linkedThreads: options.linkedThreads ?? [],
      ...(options.activity === undefined ? null : { activity: options.activity }),
      ...(options.drafts === undefined ? null : { drafts: options.drafts }),
    })
  })

const ViewedReadArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  readSeq: Schema.Int,
  afterWrite: Schema.Int,
})

const settleViewedRead = (s: Effect.Success<ReturnType<typeof panelScene>>, headSha = FIXTURE_HEAD_SHA) => {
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
        output: { _tag: 'Found', viewedFiles: { headSha, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
      }),
    }),
  )
}

const ViewedWriteArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  path: Schema.NonEmptyString,
  viewed: Schema.Boolean,
  expectedHeadSha: Schema.NonEmptyString,
  writeId: Schema.Int,
})

const toggleFileViewed = (s: Effect.Success<ReturnType<typeof panelScene>>, path: string, viewed: boolean) => {
  s.click(button(`Mark ${path} as viewed`)).resolve(...focused)
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/WritePullRequestFileViewed')
  if (entry === undefined) {
    throw new Error(`expected a viewed write for ${path}`)
  }
  const args = Schema.decodeUnknownSync(ViewedWriteArgs)(entry.command.args)
  expect(args).toMatchObject({ path, viewed })
  return s.resolve(
    WritePullRequestFileViewed.make(args),
    gotViewedFilesMessage(
      ViewedFilesMessage.SucceededWriteFile({
        pullRequest: args.pullRequest,
        write: { path: args.path, viewed: args.viewed, expectedHeadSha: args.expectedHeadSha },
        writeId: args.writeId,
        output: { _tag: 'Done' },
      }),
    ),
  )
}

const filesScene = (
  options: {
    readonly detail?: PullRequestDetail
    readonly activity?: PullRequestActivity
    readonly files?: ReadonlyArray<PullRequestFile>
    readonly linkedThreads?: ReadonlyArray<LinkedThread>
    readonly drafts?: ReviewDrafts
  } = {},
) =>
  Effect.map(panelScene(options), s => {
    const activity = options.activity ?? makePullRequestActivity()
    const read = settleActivityRead(s.click(button(/^Files changed/u)), activity)
    return settleViewedRead(
      read
        .resolve(ReadPullRequestFiles, filesReadAt(options.files ?? [makePullRequestFile()]))
        .resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} })),
    )
  })

const commit1 = makePullRequestCommit({ sha: sha1, message: 'First commit', author: 'ada', committedAt: '2026-12-10T09:00:00Z' })
const commit2 = makePullRequestCommit({ sha: sha2, message: 'Second commit', author: null, committedAt: '2026-12-11T09:00:00Z' })

const commitHead = makePullRequestCommit({ sha: FIXTURE_HEAD_SHA, message: 'Newest change', author: 'grace', committedAt: '2026-12-12T09:00:00Z' })
const commits: ReadonlyArray<PullRequestCommit> = [commit1, commit2, commitHead]
const commitFile = makePullRequestFile({ path: 'NOTES' })
const commitLines = parseUnifiedPatch(commitFile.patch ?? '')[0]?.lines ?? []

const headUnknownFile = makePullRequestFile()
const headUnknownActivity = makePullRequestActivity({ permissions: noReviewPermissions })
const headUnknownContext: ReviewContext = {
  handoffView: { targets: { _tag: 'None' }, running: null, problem: null, chooser: null, threadStarting: false },
  reactors: initialReactorsState,
  review: initialReviewState,
  facts: {
    headSha: null,
    shownHeadSha: null,
    newestHeadSha: null,
    detailHeadSha: null,
    detailReading: false,
    pullRequestOpen: true,
    dialogOpen: false,
    loadingNewCommits: false,
    viewerApproved: false,
    diffOnScreen: true,
    verdicts: [],
    diff: { _tag: 'Read', files: [headUnknownFile] },
    filesTruncated: false,
    filesAtLimit: false,
    newCommits: 'none',
  },
  shownDiff: { _tag: 'AllChanges', headSha: null },
  chosenLines: initialChosenLinesState,
  diffSettings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
  revealedWhitespace: [],
  pullRequest: target,
  pullRequestUrl: 'https://github.com/octo-org/octo-repo/pull/7',
  forgeName: 'GitHub',
  fileListLimit: 3000,
  links: githubForgeLinks,
  newCommits: 'none',
  newestHeadSha: null,
  permissions: noReviewPermissions,
  nowMillis: PAGE_RECEIVED_AT,
  reviewRightsFailure: null,
  loadFailure: null,
  diffFailure: null,
  refusalNamesLoadedCommit: false,
}
const HeadUnknownFiles = Html.component({
  name: 'HeadUnknownFiles',
  model: Schema.Null,
  message: PullRequestDetailPanelMessage,
}).make({
  init: () => null,
  update: $ => $.model,
  view: h =>
    FilesChanged(h, {
      display: { _tag: 'Found', files: { files: [headUnknownFile], truncated: false }, refetchFailure: null },
      folds: {},
      tones: {},
      activity: { _tag: 'Found', activity: headUnknownActivity, receivedAtMillis: PAGE_RECEIVED_AT, refetchFailure: null },
      revealedWhitespace: [],
      context: headUnknownContext,
      toggleFile: (path, open) => PullRequestDetailPanelMessage.ToggledFile({ path, open }),
      toggleAllFiles: open => PullRequestDetailPanelMessage.ToggledAllFiles({ open }),
      showReview: true,
    }),
})

const chooseCommit = (s: Effect.Success<ReturnType<typeof filesScene>>) => {
  s.click(Locator.attr('data-pr-commit-chooser'))
    .expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
    .resolve(
      ReadPullRequestCommits,
      PullRequestDetailPanelMessage.GotCommitsMessage({
        message: CommitsMessage.LoadedCommits({
          pullRequest: target,
          output: {
            _tag: 'Found',
            commits: { headSha: FIXTURE_HEAD_SHA, commits, truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      }),
    )
    .expectMount(MoveFocusWithArrows({}))
  s.click(Locator.inside(Locator.attr('data-pr-commits-chooser'), Locator.attr('data-pr-commit', sha2))).expectExact(
    ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }),
  )
  s.resolve(
    ReadPullRequestCommitFiles,
    PullRequestDetailPanelMessage.GotCommitsMessage({
      message: CommitsMessage.LoadedCommitFiles({
        pullRequest: target,
        sha: sha2,
        output: {
          _tag: 'Found',
          commitFiles: { sha: sha2, parentSha: sha1, isMerge: false, files: [commitFile], truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    }),
  )
}

const chooseCommitAt = (s: Effect.Success<ReturnType<typeof filesScene>>, sha: string, files: ReadonlyArray<PullRequestFile>, parentSha: string = sha1) => {
  s.click(Locator.attr('data-pr-commit-chooser'))
    .expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
    .resolve(
      ReadPullRequestCommits,
      PullRequestDetailPanelMessage.GotCommitsMessage({
        message: CommitsMessage.LoadedCommits({
          pullRequest: target,
          output: {
            _tag: 'Found',
            commits: { headSha: FIXTURE_HEAD_SHA, commits, truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      }),
    )
    .expectMount(MoveFocusWithArrows({}))
  s.click(Locator.inside(Locator.attr('data-pr-commits-chooser'), Locator.attr('data-pr-commit', sha))).expectExact(
    ReadPullRequestCommitFiles.make({ pullRequest: target, sha }),
  )
  s.resolve(
    ReadPullRequestCommitFiles,
    PullRequestDetailPanelMessage.GotCommitsMessage({
      message: CommitsMessage.LoadedCommitFiles({
        pullRequest: target,
        sha,
        output: {
          _tag: 'Found',
          commitFiles: { sha, parentSha, isMerge: false, files, truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    }),
  )
  if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestCommitFiles')) {
    s.resolve(
      HighlightPullRequestCommitFiles,
      PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.HighlightedCommitFiles({ sha, tones: {} }) }),
    )
  }
}

const sceneBeforeActivity = () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    const read = s
      .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      .resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
      .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))
    return settleDraftsRestored(read)
  })

const focusKeyOf = (s: {
  readonly current: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args?: unknown } }> }
}): string | undefined => {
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

describe('Pull request panel: chosen lines', () => {
  it.effect('adds the lines of an open comment field to a linked thread, keeps the typed comment and field open, and shows the note', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ linkedThreads: [queueMerges] })
      s.click(button('Comment on line 2'))
        .resolve(...focused)
        .type(textbox('Comment on line 2'), 'Why open?')
      const action = inFieldAction(button('Add line to thread'))
      s.expect(action).toExist()
      s.expect(action).toHaveAttribute('data-tip', 'Puts this line in the composer of “Queue merges” as context, for you to ask your question')
      s.expect(inFieldAction(button('Line above'))).toHaveAttribute('aria-disabled', 'false')
      s.expect(inFieldAction(button('Line below'))).toHaveAttribute('aria-disabled', 'true')

      s.click(inFieldAction(button('Line above')))
        .resolve(...focused)
        .expect(textbox('Comment on lines removed 2 to 2'))
        .toHaveValue('Why open?')
      s.expect(inFieldAction(button('Add lines to thread'))).toExist()

      const anchor = { path: 'src/queue.ts', start: { side: 'old' as const, line: 2 }, end: { side: 'new' as const, line: 2 } }
      const prompt = chosenLinesContext(detail, {
        anchor,
        wholePullRequest: true,
        newSide: FIXTURE_HEAD_SHA,
        oldSide: null,
        lines: [lineAt(1), lineAt(2)],
      }).text
      s.click(inFieldAction(button('Add lines to thread')))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Queue merges' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't1' } }),
        )
      s.expect(inFieldAction(HtmlLocator.role('status'))).toHaveText(
        'The lines were added to the composer of “Queue merges”: write your question there, then send it.',
      )
      s.expect(textbox('Comment on lines removed 2 to 2')).toHaveValue('Why open?')
      s.expect(Locator.attr('data-pr-review-form', 'Line')).toExist()
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
    }),
  )

  it.effect('draws Line below disabled when a kept comment already holds its place', () =>
    Effect.gen(function* () {
      const anchor = { path: 'src/queue.ts', start: { side: 'old' as const, line: 2 }, end: { side: 'new' as const, line: 2 } }
      const s = yield* filesScene({
        linkedThreads: [queueMerges],
        drafts: { ...noReviewDrafts, comments: [{ anchor, quote: '', body: 'Already here.' }] },
      })
      s.click(button('Comment on removed line 2')).resolve(...focused)
      s.expect(inFieldAction(button('Line below'))).toHaveAttribute('aria-disabled', 'true')
      s.expect(inFieldAction(button('Line above'))).toHaveAttribute('aria-disabled', 'false')
    }),
  )

  it.effect('shows neither line button on a kept comment being edited, keeps the add button working, and leaves the kept comment unchanged', () =>
    Effect.gen(function* () {
      const keptAnchor = { path: 'src/queue.ts', start: null, end: { side: 'new' as const, line: 2 } }
      const quote = quotedLinesAt(parseUnifiedPatch(makePullRequestFile().patch ?? ''), keptAnchor) ?? ''
      const s = yield* filesScene({
        linkedThreads: [queueMerges],
        drafts: { ...noReviewDrafts, comments: [{ anchor: keptAnchor, quote, body: 'Why open?' }] },
      })
      s.expect(Locator.attr('data-pr-kept-comment')).toExist()
      s.click(button('Edit')).resolve(...focused)
      s.expect(textbox('Comment on line 2')).toHaveValue('Why open?')
      s.expect(inFieldAction(button('Line above'))).toBeAbsent()
      s.expect(inFieldAction(button('Line below'))).toBeAbsent()
      s.expect(inFieldAction(button('Add line to thread'))).toExist()
      const prompt = chosenLinesContext(detail, {
        anchor: keptAnchor,
        wholePullRequest: true,
        newSide: FIXTURE_HEAD_SHA,
        oldSide: null,
        lines: [lineAt(2)],
      }).text
      s.click(inFieldAction(button('Add line to thread')))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Queue merges' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't1' } }),
        )
      s.click(button('Cancel'))
      s.expect(Locator.attr('data-pr-review-bar')).toHaveAttribute('data-pr-review-bar', '1')
      s.expect(Locator.attr('data-pr-kept-comment')).toHaveText(/Why open\?/u)
    }),
  )

  it.effect('chooses lines on the page of one commit, stretches, marks them, adds them to a thread with the parent note, and follows the focus rules', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ linkedThreads: [queueMerges] })
      chooseCommit(s)
      s.expect(Locator.attr('data-pr-review-bar')).toBeAbsent()
      s.expect(hint).toHaveText('Choose a line from its number to add it to a thread. Shift-click another number to cover several lines.')
      s.expect(button('Comment on line 2')).toBeAbsent()
      s.expect(button('Choose line 2')).toExist()

      s.click(button('Choose line 2')).expect(bar).toExist()
      expect(focusKeyOf(s)).toBe(ChosenLineButtonRef.at(chosenLineButtonKey('NOTES', { side: 'new', line: 2 })).key)
      s.resolve(...focused)
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Line 2')
      s.expect(Locator.attr('data-diff-line', 'added')).toHaveAttribute('data-diff-commented', '')
      s.expect(Locator.attr('data-diff-line', 'removed')).toHaveAttribute('data-diff-commented', false)
      s.expect(inBar(button('Add line to thread'))).toExist()
      s.expect(inBar(button('Line below'))).toBeDisabled()

      s.fire(button('Choose removed line 2'), 'click', shiftClick)
      expect(focusKeyOf(s)).toBe(ChosenLineButtonRef.at(chosenLineButtonKey('NOTES', { side: 'old', line: 2 })).key)
      s.resolve(...focused)
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Lines removed 2 to 2')
      s.expect(Locator.attr('data-diff-line', 'added')).toHaveAttribute('data-diff-commented', '')
      s.expect(Locator.attr('data-diff-line', 'removed')).toHaveAttribute('data-diff-commented', '')
      s.expect(inBar(button('Add lines to thread'))).toExist()
      s.expect(inBar(button('Line above'))).toBeDisabled(false)
      s.expect(inBar(button('Line below'))).toBeDisabled()

      s.click(inBar(button('Line above')))
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Lines 1 to 2')
      expect(focusKeyOf(s)).toBe(ChosenLinesActionRef.at('bar').key)
      s.resolve(...focused)

      const anchor = { path: 'NOTES', start: { side: 'new' as const, line: 1 }, end: { side: 'new' as const, line: 2 } }
      const prompt = chosenLinesContext(detail, {
        anchor,
        wholePullRequest: false,
        newSide: sha2,
        oldSide: sha1,
        lines: commitLines.slice(0, 3),
      }).text
      s.click(inBar(button('Add lines to thread')))
        .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Queue merges' } }),
          IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't1' } }),
        )
      s.expect(inBar(HtmlLocator.role('status'))).toHaveText(
        'The lines were added to the composer of “Queue merges”: write your question there, then send it.',
      )
      s.expect(bar).toExist()

      s.click(inBar(button('Clear')))
      expect(focusKeyOf(s)).toBe(ChosenLineButtonRef.at(chosenLineButtonKey('NOTES', { side: 'new', line: 2 })).key)
      s.resolve(...focused)
        .expect(bar)
        .toBeAbsent()
      s.expect(Locator.attr('data-diff-commented')).toBeAbsent()

      s.click(button('Choose line 1'))
      expect(focusKeyOf(s)).toBe(ChosenLineButtonRef.at(chosenLineButtonKey('NOTES', { side: 'new', line: 1 })).key)
      s.resolve(...focused)
      s.click(inBar(button('Line below')))
      expect(focusKeyOf(s)).toBe(ChosenLinesBelowRef.at('bar').key)
      s.resolve(...focused)
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Lines 1 to removed 2')
      s.click(inBar(button('Line below')))
      expect(focusKeyOf(s)).toBe(ChosenLinesActionRef.at('bar').key)
      s.resolve(...focused)
    }),
  )

  it.effect(
    'chooses lines on all changes without review rights, says the lines are from the whole pull request, and shows the hint instead of the review bar',
    () =>
      Effect.gen(function* () {
        const s = yield* filesScene({ activity: noReviewRights, linkedThreads: [queueMerges] })
        s.expect(Locator.attr('data-pr-review-bar')).toBeAbsent()
        s.expect(hint).toHaveText('Choose a line from its number to add it to a thread. Shift-click another number to cover several lines.')
        s.expect(button('Comment on line 2')).toBeAbsent()
        s.click(button('Choose removed line 2'))
        expect(focusKeyOf(s)).toBe(ChosenLineButtonRef.at(chosenLineButtonKey('src/queue.ts', { side: 'old', line: 2 })).key)
        s.resolve(...focused)
        s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Removed line 2')
        s.expect(Locator.attr('data-diff-line', 'removed')).toHaveAttribute('data-diff-commented', '')
        const prompt = chosenLinesContext(detail, {
          anchor: { path: 'src/queue.ts', start: null, end: { side: 'old', line: 2 } },
          wholePullRequest: true,
          newSide: FIXTURE_HEAD_SHA,
          oldSide: null,
          lines: [lineAt(1)],
        }).text
        s.click(inBar(button('Add line to thread')))
          .expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
          .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }))
          .emitted(
            IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
            IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Queue merges' } }),
            IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt, append: true, paragraph: true, thread: 't1' } }),
          )
        s.expect(inBar(HtmlLocator.role('status'))).toHaveText(
          'The line was added to the composer of “Queue merges”: write your question there, then send it.',
        )
      }),
  )

  it.effect('does not show a choice from all changes on the same commit alone, and shows it again on all changes', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ activity: noReviewRights })
      s.click(button('Choose removed line 2'))
      s.expect(bar).toExist()
      s.expect(Locator.attr('data-diff-line', 'removed')).toHaveAttribute('data-diff-commented', '')
      s.resolve(...focused)
      const otherText = makePullRequestFile({
        path: 'src/queue.ts',
        patch: '@@ -1,2 +1,2 @@\n const size = 1\n-const other = 9\n+const other = 10',
      })
      chooseCommitAt(s, FIXTURE_HEAD_SHA, [otherText], sha2)
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
      s.expect(bar).toBeAbsent()
      s.expect(Locator.attr('data-diff-commented')).toBeAbsent()
      s.click(button('All changes'))
      settleViewedRead(s)
      s.expect(bar).toExist()
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Removed line 2')
      s.expect(Locator.attr('data-diff-line', 'removed')).toHaveAttribute('data-diff-commented', '')
    }),
  )

  it.effect('does not draw the bar when the diff is read again without the chosen anchor', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ activity: noReviewRights })
      s.click(button('Choose removed line 2')).resolve(...focused)
      s.expect(bar).toExist()
      s.click(button('Refresh')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: noReviewRights, linkedThreads: [] })
      s.resolve(ReadPullRequestFiles, filesReadAt([makePullRequestFile({ patch: '@@ -1 +1 @@\n const only = 1' })]))
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      settleViewedRead(s)
      s.expect(bar).toBeAbsent()
      s.expect(Locator.attr('data-diff-commented')).toBeAbsent()
    }),
  )

  it.effect('does not offer choosing in all changes while the review rights are being read, then offers comment buttons with rights', () =>
    Effect.gen(function* () {
      const s = yield* sceneBeforeActivity()
      s.click(button(/^Files changed/u))
      s.resolve(ReadPullRequestFiles, filesReadAt([makePullRequestFile()]))
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      settleViewedRead(s)
      s.expect(button(/^Choose /u)).toBeAbsent()
      s.expect(hint).toBeAbsent()
      s.expect(button('Comment on line 2')).toBeAbsent()
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })) }),
      )
      s.expect(button('Comment on line 2')).toExist()
      s.expect(button(/^Choose /u)).toBeAbsent()
      s.expect(hint).toBeAbsent()
    }),
  )

  it.effect('offers choosing in all changes when the review rights read failed', () =>
    Effect.gen(function* () {
      const s = yield* sceneBeforeActivity()
      s.click(button(/^Files changed/u))
      s.resolve(ReadPullRequestFiles, filesReadAt([makePullRequestFile()]))
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      settleViewedRead(s)
      s.expect(button(/^Choose /u)).toBeAbsent()
      s.expect(hint).toBeAbsent()
      s.expect(button('Comment on line 2')).toBeAbsent()
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({ failure: new PullRequestActivityUnreadable({ message: 'away' }) }),
      )
      s.expect(button('Choose removed line 2')).toExist()
      s.expect(hint).toExist()
      s.expect(button('Comment on line 2')).toBeAbsent()
    }),
  )

  it.effect('offers no action or choose button when the new side commit of the shown diff is unknown', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HeadUnknownFiles, {})
      s.expect(hint).toBeAbsent()
      s.expect(button(/^Choose /u)).toBeAbsent()
      s.expect(button(/^Add lines? to /u)).toBeAbsent()
      s.expect(button(/^Comment on /u)).toBeAbsent()
      s.expect(Locator.attr('data-diff-line')).toExist()
    }),
  )

  it.effect('offers no choose button, hint or action on a merged pull request, while the comment field stays as it is', () =>
    Effect.gen(function* () {
      const merged = makePullRequestDetail({
        number: 7,
        title: 'Add the merge queue',
        headSha: FIXTURE_HEAD_SHA,
        state: 'merged',
        mergedAt: '2026-12-14T00:00:00Z',
      })
      const withoutRights = yield* filesScene({ detail: merged, activity: noReviewRights })
      withoutRights.expect(hint).toBeAbsent()
      withoutRights.expect(button(/^Choose /u)).toBeAbsent()
      withoutRights.expect(button(/^Comment on /u)).toBeAbsent()

      const withRights = yield* filesScene({ detail: merged, linkedThreads: [queueMerges] })
      withRights.expect(hint).toBeAbsent()
      withRights.click(button('Comment on line 2')).resolve(...focused)
      withRights.expect(button(/^Add lines? to /u)).toBeAbsent()
      withRights.expect(button('Line above')).toHaveAttribute('aria-disabled', 'false')
      withRights.expect(button('Line below')).toHaveAttribute('aria-disabled', 'true')
      withRights.expect(button('Choose lines')).toExist()
      withRights.expect(textbox('Comment on line 2')).toExist()
    }),
  )

  it.effect('marking and unmarking a file as viewed keep chosen lines, the hint, the new-commits notice and the viewed count, sending nothing', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ activity: noReviewRights, linkedThreads: [queueMerges] })
      s.click(button('Choose removed line 2')).resolve(...focused)
      s.expect(bar).toExist()
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Removed line 2')
      s.expect(hint).toHaveText('Choose a line from its number to add it to a thread. Shift-click another number to cover several lines.')
      s.expect(Locator.attr('data-pr-files-viewed')).toHaveText('0 of 1 files viewed')
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage({ ...detail, headSha: sha2 }, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s, noReviewRights)
      s.expect(Locator.attr('data-pr-new-commits')).toExist()
      s.expect(button('Load new commits')).toExist()

      toggleFileViewed(s, 'src/queue.ts', true)
      s.expect(Locator.inside(Locator.attr('data-diff-file', 'src/queue.ts'), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-pr-files-viewed')).toHaveText('1 of 1 files viewed')
      s.expect(hint).toExist()
      s.expect(Locator.attr('data-pr-new-commits')).toExist()
      s.expect(bar).toBeAbsent()

      toggleFileViewed(s, 'src/queue.ts', false)
      s.expect(Locator.attr('data-pr-files-viewed')).toHaveText('0 of 1 files viewed')
      s.expect(hint).toExist()
      s.expect(Locator.attr('data-pr-new-commits')).toExist()
      s.expect(bar).toExist()
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Removed line 2')
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestLinkedThreads')).toBe(false)
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/StartPullRequestThread')).toBe(false)
      expect(s.current.emitted.some(event => event._tag === 'RunCommand' || event._tag === 'OpenPanel')).toBe(false)
    }),
  )

  it.effect('marking and unmarking a file as viewed keep a line comment being written, the new-commits notice and the viewed count, sending nothing', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ linkedThreads: [queueMerges] })
      s.expect(hint).toBeAbsent()
      s.click(button('Comment on line 2'))
        .resolve(...focused)
        .type(textbox('Comment on line 2'), 'Why open?')
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage({ ...detail, headSha: sha2 }, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s)
      s.expect(Locator.attr('data-pr-new-commits')).toExist()
      s.expect(Locator.attr('data-pr-files-viewed')).toHaveText('0 of 1 files viewed')

      toggleFileViewed(s, 'src/queue.ts', true)
      s.expect(Locator.attr('data-pr-files-viewed')).toHaveText('1 of 1 files viewed')
      s.expect(Locator.attr('data-pr-new-commits')).toExist()
      s.expect(textbox('Comment on line 2')).toBeAbsent()

      toggleFileViewed(s, 'src/queue.ts', false)
      s.expect(Locator.attr('data-pr-files-viewed')).toHaveText('0 of 1 files viewed')
      s.expect(Locator.attr('data-pr-new-commits')).toExist()
      s.expect(textbox('Comment on line 2')).toExist()
      s.expect(textbox('Comment on line 2')).toHaveValue('Why open?')
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestLinkedThreads')).toBe(false)
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/StartPullRequestThread')).toBe(false)
      expect(s.current.emitted.some(event => event._tag === 'RunCommand' || event._tag === 'OpenPanel')).toBe(false)
    }),
  )
})
