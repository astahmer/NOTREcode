import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { Component, Subscription } from '@effect/ui'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { DateTime, Effect } from 'effect'
import type { PullRequestCommitFilesOutput, PullRequestCommitsOutput } from '../../../src/contracts/pull-request-commits-contract.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestCommit, PullRequestCommitFiles } from '../../../src/domain/pull-request-commits.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
  makeReviewThread,
  makeSubmittedReview,
} from '../../support/pull-request-fixtures.ts'
import {
  CheckPullRequestDetailAge,
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { HighlightPullRequestCommitFiles, ReadPullRequestCommitFiles, ReadPullRequestCommits } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { gotViewedFilesMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { KeepDiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-commands.ts'
import type { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { FocusQuickApprovalIfFree } from '../../../src/ui/pull-request-review/focus-quick-approval.ts'
import { QUICK_APPROVAL_GUARD_SUBSCRIPTION } from '../../../src/ui/pull-request-review/quick-approval.ts'
import type { KeptComment, ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import {
  makeDetailOutcomePage,
  makeFoundActivityPage,
  makeFoundDetailPage,
  settleActivityRead,
  settleDetailReads,
} from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const sha1 = '1111111111111111111111111111111111111111'
const sha2 = '2222222222222222222222222222222222222222'
const detail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: FIXTURE_HEAD_SHA,
  changeSize: { additions: 120, deletions: 8, changedFiles: 5 },
})

const commit1 = makePullRequestCommit({ sha: sha1, message: 'First commit', author: 'ada', committedAt: '2026-12-10T09:00:00Z' })
const commit2 = makePullRequestCommit({
  sha: sha2,
  message: 'Second commit',
  author: null,
  isMerge: true,
  committedAt: '2026-12-11T09:00:00Z',
})
const commitHead = makePullRequestCommit({
  sha: FIXTURE_HEAD_SHA,
  message: 'Newest change',
  author: 'grace',
  committedAt: '2026-12-12T09:00:00Z',
})
const commits = [commit1, commit2, commitHead] as const

const commitsFound = (list: ReadonlyArray<PullRequestCommit> = commits, truncated = false): PullRequestCommitsOutput => ({
  _tag: 'Found',
  commits: { headSha: list.at(-1)?.sha ?? '', commits: list, truncated },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})

const commitFilesFound = (sha = sha2, overrides: Partial<PullRequestCommitFiles> = {}): Extract<PullRequestCommitFilesOutput, { _tag: 'Found' }> => ({
  _tag: 'Found',
  commitFiles: {
    sha,
    parentSha: sha1,
    isMerge: false,
    files: [makePullRequestFile({ path: 'src/commit-change.ts' })],
    truncated: false,
    ...overrides,
  },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const chooserButton = Locator.attr('data-pr-commit-chooser')
const chooser = Locator.attr('data-pr-commits-chooser')
const inChooser = (locator: Locator.Locator) => Locator.inside(chooser, locator)
const commitChoice = (sha: string) => inChooser(Locator.attr('data-pr-commit', sha))
const hiddenButton = (name: string | RegExp) => Locator.inside(chooser, HtmlLocator.role('button', { name, hidden: true }))
const status = Locator.attr('data-pr-commits-notice')
const filesLoading = Locator.attr('data-pr-files-loading')

const gotCommits = (message: CommitsMessage) => PullRequestDetailPanelMessage.GotCommitsMessage({ message })

interface SceneOptions {
  readonly detail?: PullRequestDetail
  readonly activity?: PullRequestActivity
  readonly files?: ReadonlyArray<PullRequestFile>
  readonly filesHead?: string
  readonly truncatedFiles?: boolean
  readonly drafts?: ReviewDrafts
  readonly diffSettings?: DiffSettings
}

const sceneOf = (options: SceneOptions = {}) =>
  Effect.gen(function* () {
    const shown = options.detail ?? detail
    const activity = options.activity ?? makePullRequestActivity({ headSha: shown.headSha })
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
        params: writePullRequestPanelParams(target),
        ...(options.diffSettings === undefined ? null : { diffSettings: options.diffSettings }),
      }),
    )
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(shown),
      activity,
      ...(options.drafts === undefined ? null : { drafts: options.drafts }),
    })
  })

const filesScene = (options: SceneOptions = {}) =>
  Effect.gen(function* () {
    const shown = options.detail ?? detail
    const activity = options.activity ?? makePullRequestActivity({ headSha: shown.headSha })
    const s = yield* sceneOf({ ...options, detail: shown, activity })
    s.click(button(/^Files changed/u))
    settleActivityRead(s, activity)
    const files = options.files ?? [makePullRequestFile()]
    const read = s.resolve(
      ReadPullRequestFiles,
      PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
        output: {
          _tag: 'Found',
          files: { headSha: options.filesHead ?? shown.headSha, files, truncated: options.truncatedFiles ?? false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    )
    const sources = toneSourcesOf(files)
    const highlighted =
      sources.length === 0
        ? read
        : read.resolve(
            HighlightPullRequestFiles,
            PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }),
          )

    const headSha = options.filesHead ?? shown.headSha
    return highlighted.resolve(
      ReadPullRequestViewedFiles,
      gotViewedFilesMessage(
        ViewedFilesMessage.LoadedViewedFiles({
          pullRequest: target,
          readSeq: 1,
          afterWrite: 0,
          output: {
            _tag: 'Found',
            viewedFiles: { headSha, states: {}, truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      ),
    )
  })

type Scene = Effect.Success<ReturnType<typeof filesScene>>

const hasCurrentCheck = (s: Scene, choice: Locator.Locator) =>
  s.all(Locator.inside(choice, Locator.tag('span'))).some(node => node.attrs?.['class']?.includes(iconMasks.check) === true)

const loadedCommitsMessage = (list: ReadonlyArray<PullRequestCommit> = commits, truncated = false, targetFor = target) =>
  gotCommits(CommitsMessage.LoadedCommits({ pullRequest: targetFor, output: commitsFound(list, truncated) }))

const loadedCommitFilesMessage = (sha: string, output: PullRequestCommitFilesOutput, targetFor = target) =>
  gotCommits(CommitsMessage.LoadedCommitFiles({ pullRequest: targetFor, sha, output }))

const openWithList = (s: Scene, list: ReadonlyArray<PullRequestCommit> = commits, truncated = false) =>
  s
    .click(chooserButton)
    .expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
    .resolve(ReadPullRequestCommits, loadedCommitsMessage(list, truncated))
    .expectMount(MoveFocusWithArrows({}))

const settleCommitFiles = (s: Scene, sha: string, output: PullRequestCommitFilesOutput) =>
  Effect.gen(function* () {
    const read = s.resolve(ReadPullRequestCommitFiles, loadedCommitFilesMessage(sha, output))
    if (output._tag !== 'Found') {
      return read
    }
    const sources = toneSourcesOf(output.commitFiles.files)
    if (sources.length === 0) {
      return read
    }
    return read.resolve(
      HighlightPullRequestCommitFiles,
      gotCommits(CommitsMessage.HighlightedCommitFiles({ sha, tones: yield* highlightToneSources(sources) })),
    )
  })

const pickCommit = (s: Scene, sha: string, output: PullRequestCommitFilesOutput) =>
  Effect.gen(function* () {
    s.click(commitChoice(sha)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha }))
    return yield* settleCommitFiles(s, sha, output)
  })

const hasPending = (s: Scene, name: string) => s.current.pending.some(entry => entry.command.name === name)

const settleActivityIfPending = (s: Scene, activity: PullRequestActivity) =>
  hasPending(s, 'pr-cockpit/ReadPullRequestActivity')
    ? s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity) }))
    : s

const detailReadAt = (s: Scene, shown: PullRequestDetail, activity: PullRequestActivity) => {
  s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
    ReadPullRequestDetail,
    PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(shown, PAGE_RECEIVED_AT + 1000) }),
  )
  return settleActivityIfPending(s, activity)
}

const focused = [HtmlCommand.Focus, { found: true }] as const
const quickFocused = [FocusQuickApprovalIfFree, { found: true, focused: true }] as const

const settleViewedRead = (s: Effect.Success<ReturnType<typeof filesScene>>, readSeq = 2, afterWrite = 0) =>
  s.resolve(
    ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq, afterWrite }),
    gotViewedFilesMessage(
      ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: target,
        readSeq,
        afterWrite,
        output: {
          _tag: 'Found',
          viewedFiles: { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    ),
  )
const submitForm = Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form'))
const inSubmitDialog = (role: 'button' | 'textbox', name: string) =>
  Locator.inside(Locator.attr('data-pr-submit-review'), HtmlLocator.role(role, { name, hidden: true }))
const filesSection = HtmlLocator.role('region', { name: 'Files changed' })
const inFiles = (locator: Locator.Locator) => Locator.inside(filesSection, locator)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const pushedDetail = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: pushedHead })
const pushedActivity = makePullRequestActivity({ headSha: pushedHead })
const pushedCommit = makePullRequestCommit({ sha: pushedHead, message: 'Pushed commit', author: 'grace', committedAt: '2026-12-12T12:00:00Z' })

const approvalWrite = (commit = FIXTURE_HEAD_SHA) => ({
  _tag: 'SubmitReview' as const,
  verdict: 'approve' as const,
  body: '',
  comments: [],
  expectedHeadSha: commit,
})
const quickGuardKey = (commit: string) => Subscription.keyOf(QUICK_APPROVAL_GUARD_SUBSCRIPTION, [pullRequestTargetKey(target), commit])

const settleAfterWrite = (s: Scene) =>
  Effect.gen(function* () {
    settleDetailReads(s, {
      detail: makeFoundDetailPage(detail),
      activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }),
    })
    const files = [makePullRequestFile()]
    if (hasPending(s, 'pr-cockpit/ReadPullRequestFiles')) {
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: {
            _tag: 'Found',
            files: { headSha: FIXTURE_HEAD_SHA, files, truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      )
      const sources = toneSourcesOf(files)
      if (sources.length > 0 && hasPending(s, 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
      }
    }
  })

const newCommitsOnChosen = (options: SceneOptions = {}) =>
  Effect.gen(function* () {
    const s = yield* filesScene(options)
    openWithList(s)
    yield* pickCommit(s, sha2, commitFilesFound(sha2))

    const activity = options.activity === undefined ? pushedActivity : makePullRequestActivity({ ...options.activity, headSha: pushedHead })
    detailReadAt(s, pushedDetail, activity)
    s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commit2, pushedCommit]))
    return s
  })

const completeNewCommitsLoad = (s: Scene) =>
  Effect.gen(function* () {
    s.click(button('Load new commits')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
    s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
    settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: pushedActivity })
    const pushedFiles = [makePullRequestFile({ path: 'src/pushed.ts' })]
    s.resolve(
      ReadPullRequestFiles,
      PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
        output: {
          _tag: 'Found',
          files: { headSha: pushedHead, files: pushedFiles, truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    )
    const sources = toneSourcesOf(pushedFiles)
    if (sources.length > 0) {
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
    }
    s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commit2, pushedCommit]))
  })

const addedLine = { path: 'src/queue.ts', start: null, end: { side: 'new' as const, line: 2 } }
const addedQuote = quotedLinesAt(parseUnifiedPatch(makePullRequestFile().patch ?? ''), addedLine) ?? { before: null, lines: [], after: null }
const lineOne = { path: 'src/queue.ts', start: null, end: { side: 'new' as const, line: 1 } }
const lineOneQuote = quotedLinesAt(parseUnifiedPatch(makePullRequestFile().patch ?? ''), lineOne) ?? { before: null, lines: [], after: null }
const keptComment: KeptComment = {
  anchor: addedLine,
  quote: addedQuote,
  body: 'Why open?',
}
const unsavedDrafts: ReviewDrafts = {
  ...noReviewDrafts,
  comments: [keptComment],
  texts: [{ field: { _tag: 'Line', anchor: addedLine, quote: addedQuote }, text: 'Why open by default?' }],
}
const keptDrafts: ReviewDrafts = {
  ...noReviewDrafts,
  comments: [keptComment],
  texts: [{ field: { _tag: 'Line', anchor: lineOne, quote: lineOneQuote }, text: 'Half written' }],
}

describe('Pull request panel: commits of a pull request', () => {
  it.effect('reads the list only when the chooser opens, newest first, with the choice on screen marked and focused', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      expect(hasPending(s, 'pr-cockpit/ReadPullRequestCommits')).toBe(false)
      s.expect(chooserButton).toHaveText('All changes')

      s.click(chooserButton).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
      s.expect(chooser).toExist()
      s.expect(hiddenButton('All changes')).toHaveAttribute('aria-current', 'true')
      s.expect(Locator.attr('data-pr-commits-loading')).toExist()
      s.expect(Locator.inside(chooser, Locator.attr('data-pr-commit'))).toBeAbsent()

      s.resolve(ReadPullRequestCommits, loadedCommitsMessage()).expectMount(MoveFocusWithArrows({}))
      expect(s.all(inChooser(Locator.attr('data-pr-commit'))).map(node => node.attrs?.['data-pr-commit'])).toEqual([FIXTURE_HEAD_SHA, sha2, sha1])
      s.expect(commitChoice(FIXTURE_HEAD_SHA)).toHaveText(/f3c2a1b.*Newest change.*grace/u)
      s.expect(commitChoice(sha2)).toHaveText(/2222222.*Second commit.*Unknown author/u)
      s.expect(commitChoice(sha2)).toHaveText(/Merge/u)
      expect(s.all(inChooser(Locator.attr('aria-current', 'true'))).map(node => Locator.textOf(node))).toEqual(['All changes'])
      s.expect(hiddenButton('All changes')).toHaveAttribute('aria-current', 'true')
      s.expect(hiddenButton('All changes')).toHaveAttribute('autofocus', '')
      expect(s.all(inChooser(Locator.attr('autofocus'))).map(node => node.attrs?.['data-pr-commit'] ?? 'all')).toEqual(['all'])

      s.childEmit(Dialog, 'pull-request-commits-chooser', DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(chooser).toBeAbsent()
      s.expect(chooserButton).toHaveAttribute('aria-expanded', 'false')
      s.expectNone()
    }),
  )

  it.effect('chooses a commit, shows only its files with its own fold and colours, says what is a merge, and goes back to all changes', () =>
    Effect.gen(function* () {
      const allFile = makePullRequestFile({ path: 'src/queue.ts' })
      const commitFile = makePullRequestFile({ path: 'src/commit-change.ts' })
      const allTones = () =>
        s
          .all(Locator.inside(Locator.attr('data-diff-file', 'src/queue.ts'), Locator.attr('data-tone')))
          .map(node => [node.attrs?.['data-tone'], Locator.textOf(node)])
      const s = yield* filesScene({ files: [allFile] })
      const tonesBefore = allTones()
      expect(tonesBefore.length).toBeGreaterThan(0)
      s.click(Locator.inside(Locator.attr('data-diff-file', 'src/queue.ts'), Locator.attr('aria-expanded'))).expectNone()
      s.expect(Locator.inside(Locator.attr('data-diff-file', 'src/queue.ts'), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')

      openWithList(s)
      s.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      s.expect(filesLoading).toExist()
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toBeAbsent()
      s.expect(chooserButton).toHaveText('2222222 Second commit')
      s.expect(Locator.attr('data-pr-review-bar')).toBeAbsent()
      s.expect(button('All changes')).toExist()

      yield* settleCommitFiles(s, sha2, commitFilesFound(sha2, { isMerge: true, parentSha: sha1, files: [commitFile] }))
      s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toExist()
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-diff-file', 'src/commit-change.ts'), Locator.attr('data-tone'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-diff-file', 'src/commit-change.ts'), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-pr-commit-note')).toHaveText('This is a merge: it is compared with its first parent, 1111111.')
      s.expect(Locator.attr('data-pr-commit-note-sentence')).toHaveText('Only what commit 2222222 changed. To comment on lines, go back to all changes.')

      s.click(Locator.inside(Locator.attr('data-diff-file', 'src/commit-change.ts'), Locator.attr('aria-expanded'))).expectNone()
      s.expect(Locator.inside(Locator.attr('data-diff-file', 'src/commit-change.ts'), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      s.click(button('All changes')).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }))
      settleViewedRead(s)
      s.expect(chooserButton).toHaveText('All changes')
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
      s.expect(Locator.inside(Locator.attr('data-diff-file', 'src/queue.ts'), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toBeAbsent()
      s.click(Locator.inside(Locator.attr('data-diff-file', 'src/queue.ts'), Locator.attr('aria-expanded'))).expectNone()
      expect(allTones()).toEqual(tonesBefore)
    }),
  )

  it.effect('cancels an armed quick approval when the commit chooser opens and cannot arm one while it is open', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      s.click(button('Approve')).expect(button('Confirm approve?')).toExist()
      s.click(chooserButton).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
      s.expect(button('Confirm approve?')).toBeAbsent()
      s.expect(button('Approve')).toBeAbsent()
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage()).expectMount(MoveFocusWithArrows({}))
      s.expect(button('Approve')).toBeAbsent()
      s.click(hiddenButton('Cancel'))
      s.expect(chooser).toBeAbsent()
      s.expect(button('Confirm approve?')).toBeAbsent()
      s.expect(button('Approve')).toExist()
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
    }),
  )

  it.effect('draws a root commit, an empty commit and a truncated commit', () =>
    Effect.gen(function* () {
      const root = yield* filesScene()
      openWithList(root)
      yield* pickCommit(root, sha1, commitFilesFound(sha1, { parentSha: null, isMerge: false, files: [makePullRequestFile({ path: 'src/first.ts' })] }))
      root.expect(Locator.attr('data-pr-commit-note')).toHaveText('This is the first commit of the repository.')

      const empty = yield* filesScene()
      openWithList(empty)
      yield* pickCommit(empty, sha2, commitFilesFound(sha2, { files: [] }))
      empty.expect(emptyFilesNote()).toHaveText('This commit changes no files.')
      empty.expect(Locator.attr('data-pr-commit-note')).toBeAbsent()

      const truncated = yield* filesScene()
      openWithList(truncated)
      yield* pickCommit(
        truncated,
        sha2,
        commitFilesFound(sha2, {
          truncated: true,
          files: [makePullRequestFile({ path: 'src/a.ts' }), makePullRequestFile({ path: 'src/b.ts' })],
        }),
      )
      truncated.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 2 files')
    }),
  )

  it.effect('shows loading while a newly chosen commit is read and drops answers for a commit or pull request that is not the chosen one', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      openWithList(s)
      s.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      s.click(chooserButton).resolve(ReadPullRequestCommits, loadedCommitsMessage()).expectMount(MoveFocusWithArrows({}))
      s.click(commitChoice(FIXTURE_HEAD_SHA)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: FIXTURE_HEAD_SHA }))
      s.expect(filesLoading).toExist()
      s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toBeAbsent()

      s.resolve(
        ReadPullRequestCommitFiles,
        loadedCommitFilesMessage(FIXTURE_HEAD_SHA, commitFilesFound(FIXTURE_HEAD_SHA, { files: [makePullRequestFile({ path: 'src/head.ts' })] })),
      )
      s.expect(Locator.attr('data-diff-file', 'src/head.ts')).toExist()
      s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toBeAbsent()

      s.resolve(HighlightPullRequestCommitFiles, gotCommits(CommitsMessage.HighlightedCommitFiles({ sha: FIXTURE_HEAD_SHA, tones: {} })))
      s.expect(Locator.attr('data-diff-file', 'src/head.ts')).toExist()

      const other = yield* filesScene()
      openWithList(other)
      other.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      other.click(chooserButton).resolve(ReadPullRequestCommits, loadedCommitsMessage()).expectMount(MoveFocusWithArrows({}))
      other.click(commitChoice(FIXTURE_HEAD_SHA)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: FIXTURE_HEAD_SHA }))
      other.resolve(ReadPullRequestCommitFiles, loadedCommitFilesMessage(FIXTURE_HEAD_SHA, commitFilesFound(FIXTURE_HEAD_SHA), otherTarget))
      other.expect(filesLoading).toExist()
      other.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toBeAbsent()
      other.expect(Locator.attr('data-diff-file', 'src/head.ts')).toBeAbsent()
    }),
  )

  it.effect(
    'says a failed read of the list in the dialog, keeps All changes usable, tries again, and keeps the rows and truncation while reading again or after a failure',
    () =>
      Effect.gen(function* () {
        const s = yield* filesScene()
        s.click(chooserButton).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
        s.resolve(ReadPullRequestCommits, gotCommits(CommitsMessage.FailedReadCommits({ pullRequest: target, message: 'away' }))).expectMount(
          MoveFocusWithArrows({}),
        )
        s.expect(hiddenButton('All changes')).toExist()
        s.expect(hiddenButton('All changes')).toHaveAttribute('aria-current', 'true')
        s.expect(Locator.inside(chooser, HtmlLocator.role('alert', { hidden: true }))).toHaveText('The commits could not be read: away')
        s.expect(Locator.attr('data-pr-commits-loading')).toBeAbsent()
        s.click(hiddenButton('Try again')).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
        s.expect(Locator.attr('data-pr-commits-loading')).toExist()
        s.resolve(ReadPullRequestCommits, loadedCommitsMessage(commits, true))
        s.expect(inChooser(Locator.attr('data-pr-commits-truncated'))).toHaveText('Only the newest 300 commits are listed.')
        expect(s.all(inChooser(Locator.attr('data-pr-commit'))).map(node => node.attrs?.['data-pr-commit'])).toEqual([FIXTURE_HEAD_SHA, sha2, sha1])

        s.click(hiddenButton('Cancel')).expectNone()
        s.click(chooserButton)
          .expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
          .expectMount(MoveFocusWithArrows({}))
        expect(s.all(inChooser(Locator.attr('data-pr-commit'))).map(node => node.attrs?.['data-pr-commit'])).toEqual([FIXTURE_HEAD_SHA, sha2, sha1])
        s.expect(inChooser(Locator.attr('data-pr-commits-truncated'))).toHaveText('Only the newest 300 commits are listed.')
        s.expect(Locator.attr('data-pr-commits-loading')).toExist()
        s.resolve(ReadPullRequestCommits, gotCommits(CommitsMessage.FailedReadCommits({ pullRequest: target, message: 'away' })))
        expect(s.all(inChooser(Locator.attr('data-pr-commit'))).map(node => node.attrs?.['data-pr-commit'])).toEqual([FIXTURE_HEAD_SHA, sha2, sha1])
        s.expect(inChooser(Locator.attr('data-pr-commits-truncated'))).toHaveText('Only the newest 300 commits are listed.')
        s.expect(Locator.inside(chooser, HtmlLocator.role('alert', { hidden: true }))).toHaveText('The commits could not be read: away')
        s.expect(Locator.attr('data-pr-commits-loading')).toBeAbsent()
        s.click(hiddenButton('Try again')).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
        s.resolve(ReadPullRequestCommits, loadedCommitsMessage(commits, true))
        s.click(hiddenButton('Cancel')).expectNone()
      }),
  )

  it.effect('keeps a commit read failure on the chosen commit with Try again and All changes, and goes back on CommitNotFound', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      openWithList(s)
      s.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      s.resolve(ReadPullRequestCommitFiles, gotCommits(CommitsMessage.FailedReadCommitFiles({ pullRequest: target, sha: sha2, message: 'away' })))
      s.expect(HtmlLocator.role('alert')).toHaveText('The changes of commit 2222222 could not be read: away')
      s.expect(button('Try again')).toExist()
      s.expect(button('All changes')).toExist()
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toBeAbsent()
      s.click(button('Try again')).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      yield* settleCommitFiles(s, sha2, commitFilesFound(sha2))
      s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toExist()

      const notFound = yield* filesScene()
      openWithList(notFound)
      notFound.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      notFound.resolve(ReadPullRequestCommitFiles, loadedCommitFilesMessage(sha2, { _tag: 'CommitNotFound', message: 'GitHub no longer shows this commit' }))
      settleViewedRead(notFound)
      notFound.expect(chooserButton).toHaveText('All changes')
      notFound.expect(status).toHaveText('Commit 2222222 could not be found any more: all changes are shown.')
      notFound.expect(status).toHaveAttribute('role', 'status')
      notFound.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
      notFound.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toBeAbsent()
      notFound.expect(HtmlLocator.role('alert')).toBeAbsent()

      const back = yield* filesScene()
      openWithList(back)
      back.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      back.resolve(ReadPullRequestCommitFiles, gotCommits(CommitsMessage.FailedReadCommitFiles({ pullRequest: target, sha: sha2, message: 'away' })))
      back.click(button('All changes')).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }))
      settleViewedRead(back)
      back.expect(chooserButton).toHaveText('All changes')
      back.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
    }),
  )

  it.effect('keeps the chosen commit after a normal push, in a truncated list and after a failed list read, and goes back after a force-push', () =>
    Effect.gen(function* () {
      const cases = [
        { name: 'normal', list: [commit1, commit2, pushedCommit], truncated: false, stays: true },
        { name: 'truncated', list: [commit1, pushedCommit], truncated: true, stays: true },
        { name: 'failed', list: null, truncated: false, stays: true },
        { name: 'gone', list: [commit1, pushedCommit], truncated: false, stays: false },
      ] as const
      for (const each of cases) {
        const s = yield* filesScene()
        openWithList(s)
        yield* pickCommit(s, sha2, commitFilesFound(sha2))
        detailReadAt(s, pushedDetail, pushedActivity)
        expect(s.current.pending.map(entry => entry.command.name)).toEqual(['pr-cockpit/ReadPullRequestCommits'])
        if (each.list === null) {
          s.resolve(ReadPullRequestCommits, gotCommits(CommitsMessage.FailedReadCommits({ pullRequest: target, message: 'away' })))
          s.expect(HtmlLocator.role('alert')).toBeAbsent()
        } else {
          s.resolve(ReadPullRequestCommits, loadedCommitsMessage(each.list, each.truncated))
        }
        if (each.stays) {
          s.expect(chooserButton).toHaveText('2222222 Second commit')
          s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toExist()
          s.expect(status).toBeAbsent()
        } else {
          settleViewedRead(s)
          s.expect(chooserButton).toHaveText('All changes')
          s.expect(status).toHaveText('Commit 2222222 is no longer part of this pull request: all changes are shown.')
          s.expect(status).toHaveAttribute('role', 'status')
          s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
          s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toBeAbsent()
        }
      }
    }),
  )

  it.effect('hides every comment control, thread, kept comment and form on one commit, and brings them back with their text on all changes', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, threads: [makeReviewThread()] })
      const s = yield* filesScene({ activity, drafts: keptDrafts })
      s.expect(Locator.attr('data-pr-review-bar')).toExist()
      s.expect(Locator.attr('data-pr-kept-comment')).toHaveText(/Why open\?/u)
      s.expect(Locator.attr('data-pr-thread')).toExist()
      s.expect(HtmlLocator.role('textbox', { name: 'Comment on line 1' })).toHaveValue('Half written')
      s.expect(HtmlLocator.role('button', { name: 'Comment on line 2' })).toExist()

      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2, { files: [makePullRequestFile()] }))
      s.expect(inFiles(Locator.attr('data-pr-review-bar'))).toBeAbsent()
      s.expect(inFiles(Locator.attr('data-pr-kept-comment'))).toBeAbsent()
      s.expect(inFiles(Locator.attr('data-pr-thread'))).toBeAbsent()
      s.expect(inFiles(Locator.attr('data-pr-diff-under-line'))).toBeAbsent()
      s.expect(inFiles(HtmlLocator.role('button', { name: /^Comment on line/u }))).toBeAbsent()
      s.expect(HtmlLocator.role('textbox')).toBeAbsent()
      s.expect(inFiles(Locator.attr('data-pr-commit-note-sentence'))).toHaveText(
        'Only what commit 2222222 changed. To comment on lines, go back to all changes.',
      )

      s.click(button('All changes')).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }))
      settleViewedRead(s)
      s.expect(Locator.attr('data-pr-review-bar')).toExist()
      s.expect(Locator.attr('data-pr-kept-comment')).toHaveText(/Why open\?/u)
      s.expect(Locator.attr('data-pr-thread')).toExist()
      s.expect(HtmlLocator.role('textbox', { name: 'Comment on line 1' })).toHaveValue('Half written')
      s.expect(HtmlLocator.role('button', { name: 'Comment on line 2' })).toExist()
    }),
  )

  it.effect('leads from Go to the comment in the review window opened on one commit to all changes', () =>
    Effect.gen(function* () {
      const s = yield* filesScene({ drafts: unsavedDrafts })
      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2, { files: [makePullRequestFile()] }))
      s.click(button('Submit review (1)')).expect(Locator.attr('data-pr-submit-review')).toExist()
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveText(/^You changed your comment on src\/queue\.ts, line 2/u)
      s.click(inSubmitDialog('button', 'Go to the comment'))
        .resolve(...focused)
        .expect(Locator.attr('data-pr-submit-review'))
        .toBeAbsent()
      settleViewedRead(s)
      s.expect(chooserButton).toHaveText('All changes')
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
      s.expect(HtmlLocator.role('textbox', { name: 'Comment on line 2' })).toHaveValue('Why open by default?')
    }),
  )

  it.effect('sends the review window and quick approval to the newest head from one commit, never to the chosen commit, and adds the coverage sentence', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2))
      s.click(button('Submit review'))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(
        `This review goes to commit ${FIXTURE_HEAD_SHA.slice(0, 7)}. It covers all the changes of the pull request, not only commit ${sha2.slice(0, 7)}.`,
      )
      s.submit(submitForm).expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite(FIXTURE_HEAD_SHA) }))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(FIXTURE_HEAD_SHA), output: { _tag: 'Done' } })),
      )
      yield* settleAfterWrite(s)

      const quick = yield* filesScene()
      openWithList(quick)
      yield* pickCommit(quick, sha2, commitFilesFound(sha2))
      quick.click(button('Approve')).expect(button('Confirm approve?')).toExist()
      quick
        .expect(Locator.attr('data-pr-quick-approval-status'))
        .toHaveText(
          `This approval goes to commit ${FIXTURE_HEAD_SHA.slice(0, 7)}. It covers all the changes of the pull request, not only commit ${sha2.slice(0, 7)}.`,
        )
      quick
        .subscription(quickGuardKey(FIXTURE_HEAD_SHA), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
        .click(button('Confirm approve?'))
        .expectExact(WritePullRequestReview.make({ pullRequest: target, write: approvalWrite(FIXTURE_HEAD_SHA) }))
        .resolve(
          WritePullRequestReview,
          reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: approvalWrite(FIXTURE_HEAD_SHA), output: { _tag: 'Done' } })),
        )
        .resolve(...quickFocused)
        .expect(Locator.attr('data-pr-quick-approval', 'approved'))
        .toHaveText('You approved')
      yield* settleAfterWrite(quick)
    }),
  )

  it.effect('adds the coverage sentence even when the chosen commit is the newest commit itself', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      openWithList(s)
      yield* pickCommit(s, FIXTURE_HEAD_SHA, commitFilesFound(FIXTURE_HEAD_SHA, { parentSha: sha2 }))
      s.click(button('Submit review'))
      s.change(Locator.attr('value', 'approve'), { checked: true })
      s.expect(Locator.attr('data-pr-submit-commit')).toHaveText(
        `This review goes to commit ${FIXTURE_HEAD_SHA.slice(0, 7)}. It covers all the changes of the pull request, not only commit ${FIXTURE_HEAD_SHA.slice(0, 7)}.`,
      )

      const quick = yield* filesScene()
      openWithList(quick)
      yield* pickCommit(quick, FIXTURE_HEAD_SHA, commitFilesFound(FIXTURE_HEAD_SHA, { parentSha: sha2 }))
      quick.click(button('Approve')).expect(button('Confirm approve?')).toExist()
      quick
        .expect(Locator.attr('data-pr-quick-approval-status'))
        .toHaveText(
          `This approval goes to commit ${FIXTURE_HEAD_SHA.slice(0, 7)}. It covers all the changes of the pull request, not only commit ${FIXTURE_HEAD_SHA.slice(0, 7)}.`,
        )
    }),
  )

  it.effect(
    'shows the new-commits notice in the header only while one commit is on screen, and loads new commits keeping the chosen commit that still exists',
    () =>
      Effect.gen(function* () {
        const s = yield* filesScene()
        openWithList(s)
        yield* pickCommit(s, sha2, commitFilesFound(sha2))
        detailReadAt(s, pushedDetail, pushedActivity)
        s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commit2, pushedCommit]))
        expect(s.all(Locator.attr('data-pr-quick-approval-load')).length).toBe(1)
        s.expect(Locator.attr('data-pr-new-commits')).toBeAbsent()
        s.expect(button('Load new commits')).toExist()

        s.click(button('Load new commits')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
        s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
        expect(s.current.pending.map(entry => entry.command.name)).toEqual([
          'pr-cockpit/ReadPullRequestDetail',
          'pr-cockpit/ReadPullRequestChecks',
          'pr-cockpit/ReadPullRequestLinkedThreads',
          'pr-cockpit/ReadPullRequestActivity',
          'pr-cockpit/ReadPullRequestFiles',
          'pr-cockpit/ReadPullRequestCommits',
        ])
        settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: pushedActivity })
        const pushedFiles = [makePullRequestFile({ path: 'src/pushed.ts' })]
        s.resolve(
          ReadPullRequestFiles,
          PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
            output: {
              _tag: 'Found',
              files: { headSha: pushedHead, files: pushedFiles, truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            },
          }),
        )
        const pushedSources = toneSourcesOf(pushedFiles)
        if (pushedSources.length > 0) {
          s.resolve(
            HighlightPullRequestFiles,
            PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(pushedSources) }),
          )
        }
        s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commit2, pushedCommit]))
        s.expect(chooserButton).toHaveText('2222222 Second commit')
        s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toExist()
        expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestCommitFiles')).toBe(false)
        expect(s.all(Locator.attr('data-pr-quick-approval-load')).length).toBe(0)
      }),
  )

  it.effect('shows the new-commits notice in Files changed for an author, Finish review and already approved, and loads with the commit on screen', () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<{ readonly name: string; readonly options: SceneOptions }> = [
        {
          name: 'author',
          options: {
            activity: makePullRequestActivity({
              headSha: FIXTURE_HEAD_SHA,
              permissions: { comment: true, verdicts: ['comment'], requestReviewers: false, approvalCounts: true },
            }),
          },
        },
        {
          name: 'Finish review',
          options: { drafts: { ...noReviewDrafts, texts: [{ field: { _tag: 'Summary' }, text: 'Note' }] } },
        },
        {
          name: 'already approved',
          options: {
            activity: makePullRequestActivity({
              headSha: FIXTURE_HEAD_SHA,
              reviews: [makeSubmittedReview({ viewerDidAuthor: true, commitSha: pushedHead })],
            }),
          },
        },
      ]
      for (const each of cases) {
        const s = yield* newCommitsOnChosen(each.options)
        expect(s.all(Locator.attr('data-pr-quick-approval-load')).length).toBe(0)
        expect(s.all(Locator.attr('data-pr-new-commits')).length).toBe(1)
        s.expect(Locator.inside(filesSection, Locator.attr('data-pr-new-commits'))).toExist()
        yield* completeNewCommitsLoad(s)
        s.expect(chooserButton).toHaveText('2222222 Second commit')
        s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toExist()
        expect(s.all(Locator.attr('data-pr-new-commits')).length).toBe(0)
      }
    }),
  )

  it.effect('says on one commit that the review covers all changes, and keeps the all-changes text', () =>
    Effect.gen(function* () {
      const authorActivity = makePullRequestActivity({
        permissions: { comment: true, verdicts: ['comment'], requestReviewers: false, approvalCounts: true },
      })
      const oneCommitText =
        'New commits were pushed; your review covers all the changes of the pull request, not only this commit; loading the new ones keeps your drafts and the commit on screen.'
      const allChangesText =
        'New commits were pushed since this diff was read. Your review is on the commits shown here; loading the new ones keeps your drafts and marks those whose lines changed.'
      const notice = Locator.inside(filesSection, Locator.attr('data-pr-new-commits'))

      const chosen = yield* newCommitsOnChosen({ activity: authorActivity })
      chosen.expect(Locator.inside(notice, Locator.tag('p'))).toHaveText(oneCommitText)

      const all = yield* filesScene({ activity: authorActivity })
      detailReadAt(all, pushedDetail, pushedActivity)
      all.expect(Locator.inside(notice, Locator.tag('p'))).toHaveText(allChangesText)
    }),
  )

  it.effect('shows a failed load under the Files changed notice once and leaves the header and review window their own', () =>
    Effect.gen(function* () {
      const authorActivity = makePullRequestActivity({
        permissions: { comment: true, verdicts: ['comment'], requestReviewers: false, approvalCounts: true },
      })
      const authorActivityAtPushed = makePullRequestActivity({ ...authorActivity, headSha: pushedHead })
      const plain = makePullRequestFile({ patch: null, additions: 0, deletions: 0 })
      const loadFailure = 'the connection dropped'
      const notice = Locator.inside(filesSection, Locator.attr('data-pr-new-commits'))
      const failureInNotice = Locator.inside(notice, Locator.attr('data-pr-files-load-failure'))
      const failedLoad = ($: Scene, activityAtPushed: PullRequestActivity) => {
        $.click(button('Load new commits')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
        $.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: loadFailure }))
        settleDetailReads($, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: activityAtPushed })
        $.resolve(
          ReadPullRequestFiles,
          PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
            output: { _tag: 'Found', files: { headSha: FIXTURE_HEAD_SHA, files: [plain], truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
          }),
        )
        $.resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
        )
      }

      const chosen = yield* newCommitsOnChosen({ activity: authorActivity })
      failedLoad(chosen, authorActivityAtPushed)
      chosen.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commit2, pushedCommit]))
      expect(chosen.all(Locator.attr('data-pr-new-commits')).length).toBe(1)
      expect(chosen.all(Locator.attr('data-pr-files-load-failure')).length).toBe(1)
      chosen.expect(failureInNotice).toHaveText(`The new commits could not be loaded: ${loadFailure}`)

      const all = yield* filesScene({ activity: authorActivity })
      detailReadAt(all, pushedDetail, pushedActivity)
      failedLoad(all, authorActivityAtPushed)
      settleViewedRead(all)
      all.expect(failureInNotice).toHaveText(`The new commits could not be loaded: ${loadFailure}`)
      expect(all.all(Locator.attr('data-pr-files-load-failure')).length).toBe(1)

      const quick = yield* filesScene()
      detailReadAt(quick, pushedDetail, pushedActivity)
      failedLoad(quick, pushedActivity)
      settleViewedRead(quick)
      quick.expect(Locator.attr('data-pr-quick-approval-load-failure')).toHaveText(`The new commits could not be loaded: ${loadFailure}`)
      expect(quick.all(Locator.attr('data-pr-new-commits')).length).toBe(1)
      expect(quick.all(Locator.attr('data-pr-files-load-failure')).length).toBe(0)
    }),
  )

  it.effect('keeps a found commit and its folds on Refresh, reads a failed commit again on Refresh, and reads neither on a timer, window focus or signal', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2))
      s.click(Locator.inside(Locator.attr('data-diff-file', 'src/commit-change.ts'), Locator.attr('aria-expanded'))).expectNone()
      s.expect(Locator.inside(Locator.attr('data-diff-file', 'src/commit-change.ts'), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      s.click(button('Refresh')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      expect(s.current.pending.map(entry => entry.command.name)).toEqual([
        'pr-cockpit/ReadPullRequestDetail',
        'pr-cockpit/ReadPullRequestChecks',
        'pr-cockpit/ReadPullRequestLinkedThreads',
        'pr-cockpit/ReadPullRequestActivity',
        'pr-cockpit/ReadPullRequestFiles',
        'pr-cockpit/ReadPullRequestCommits',
      ])
      s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toExist()
      s.expect(Locator.inside(Locator.attr('data-diff-file', 'src/commit-change.ts'), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      const refreshedFiles = [makePullRequestFile({ path: 'src/refreshed.ts' })]
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) })
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: {
            _tag: 'Found',
            files: { headSha: FIXTURE_HEAD_SHA, files: refreshedFiles, truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      )
      const sources = toneSourcesOf(refreshedFiles)
      if (sources.length > 0) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
      }
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage())
      s.expect(Locator.inside(Locator.attr('data-diff-file', 'src/commit-change.ts'), Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')

      const failed = yield* filesScene()
      openWithList(failed)
      failed.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      failed.resolve(ReadPullRequestCommitFiles, gotCommits(CommitsMessage.FailedReadCommitFiles({ pullRequest: target, sha: sha2, message: 'away' })))
      failed.expect(HtmlLocator.role('alert')).toExist()
      failed.click(button('Refresh')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      failed.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      expect(failed.current.pending.map(entry => entry.command.name)).toEqual([
        'pr-cockpit/ReadPullRequestDetail',
        'pr-cockpit/ReadPullRequestChecks',
        'pr-cockpit/ReadPullRequestLinkedThreads',
        'pr-cockpit/ReadPullRequestActivity',
        'pr-cockpit/ReadPullRequestFiles',
        'pr-cockpit/ReadPullRequestCommits',
        'pr-cockpit/ReadPullRequestCommitFiles',
      ])
      settleDetailReads(failed, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) })
      const failedFiles = [makePullRequestFile()]
      failed.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: {
            _tag: 'Found',
            files: { headSha: FIXTURE_HEAD_SHA, files: failedFiles, truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      )
      const failedSources = toneSourcesOf(failedFiles)
      if (failedSources.length > 0) {
        failed.resolve(
          HighlightPullRequestFiles,
          PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(failedSources) }),
        )
      }
      failed.resolve(ReadPullRequestCommits, loadedCommitsMessage())
      yield* settleCommitFiles(failed, sha2, commitFilesFound(sha2, { files: [makePullRequestFile({ path: 'src/commit-refreshed.ts' })] }))
      failed.expect(Locator.attr('data-diff-file', 'src/commit-refreshed.ts')).toExist()

      const quiet = yield* filesScene()
      openWithList(quiet)
      yield* pickCommit(quiet, sha2, commitFilesFound(sha2))
      quiet
        .subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
      quiet.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      expect(quiet.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestCommitFiles')).toBe(false)
      quiet.subscription('@effect/ui/html/window:"focus"', PullRequestDetailPanelMessage.FocusedWindow()).expectExact(CheckPullRequestDetailAge)
      quiet.resolve(CheckPullRequestDetailAge, PullRequestDetailPanelMessage.CompletedCheckPullRequestDetailAge({ stale: false }))
      expect(quiet.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestCommitFiles')).toBe(false)
      quiet.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      expect(quiet.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestCommitFiles')).toBe(false)
      settleDetailReads(quiet, { detail: makeFoundDetailPage(detail), activity: makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }) })
      const quietFiles = [makePullRequestFile()]
      quiet.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: {
            _tag: 'Found',
            files: { headSha: FIXTURE_HEAD_SHA, files: quietFiles, truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      )
      const quietSources = toneSourcesOf(quietFiles)
      if (quietSources.length > 0) {
        quiet.resolve(
          HighlightPullRequestFiles,
          PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(quietSources) }),
        )
      }
      quiet.expect(chooserButton).toHaveText('2222222 Second commit')
    }),
  )

  it.effect('opens and chooses by press, closes on Escape, and keeps the first focus on the choice that was on screen when it opened', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      s.click(chooserButton).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
      s.expect(chooser).toExist()
      s.expect(chooserButton).toHaveAttribute('aria-expanded', 'true')
      s.expect(chooserButton).toHaveAttribute('aria-controls', 'pull-request-commits-chooser')
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage()).expectMount(MoveFocusWithArrows({}))
      expect(s.all(inChooser(Locator.attr('autofocus'))).map(node => node.attrs?.['data-pr-commit'] ?? 'all')).toEqual(['all'])
      s.expect(hiddenButton('All changes')).toHaveAttribute('autofocus', '')
      expect(hasCurrentCheck(s, hiddenButton('All changes'))).toBe(true)
      expect(hasCurrentCheck(s, commitChoice(sha2))).toBe(false)
      s.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      s.expect(chooser).toBeAbsent()
      s.expect(chooserButton).toHaveAttribute('aria-expanded', 'false')
      s.expect(chooserButton).toHaveText('2222222 Second commit')
      yield* settleCommitFiles(s, sha2, commitFilesFound(sha2))

      s.click(chooserButton).expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
      s.expect(commitChoice(sha2)).toExist()
      expect(s.all(inChooser(Locator.attr('autofocus'))).map(node => node.attrs?.['data-pr-commit'] ?? 'all')).toEqual([sha2])
      s.expect(commitChoice(sha2)).toHaveAttribute('autofocus', '')
      s.expect(commitChoice(sha2)).toHaveAttribute('aria-current', 'true')
      expect(hasCurrentCheck(s, commitChoice(sha2))).toBe(true)
      expect(hasCurrentCheck(s, hiddenButton('All changes'))).toBe(false)
      s.expect(Locator.attr('data-pr-commits-loading')).toExist()
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage()).expectMount(MoveFocusWithArrows({}))
      expect(s.all(inChooser(Locator.attr('autofocus'))).map(node => node.attrs?.['data-pr-commit'] ?? 'all')).toEqual([sha2])
      s.expect(commitChoice(sha2)).toHaveAttribute('autofocus', '')
      s.childEmit(Dialog, 'pull-request-commits-chooser', DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(chooser).toBeAbsent()
      s.expect(chooserButton).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('reads the list again when a detail with a new head arrives while an older list read is still running', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2))
      s.click(chooserButton)
        .expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
        .expectMount(MoveFocusWithArrows({}))
      s.expect(commitChoice(sha2)).toExist()
      s.expect(commitChoice(sha2)).toHaveAttribute('autofocus', '')
      s.expect(commitChoice(sha2)).toHaveAttribute('aria-current', 'true')
      detailReadAt(s, pushedDetail, pushedActivity)
      expect(s.current.pending.map(entry => entry.command.name)).toEqual(['pr-cockpit/ReadPullRequestCommits'])
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commit2, pushedCommit]))
      s.expect(chooser).toExist()
      s.expect(commitChoice(pushedHead)).toExist()
      s.expect(commitChoice(sha2)).toExist()
      s.expect(commitChoice(sha2)).toHaveAttribute('autofocus', '')
      s.expect(commitChoice(sha2)).toHaveAttribute('aria-current', 'true')
      expect(hasCurrentCheck(s, commitChoice(sha2))).toBe(true)
      expect(hasCurrentCheck(s, hiddenButton('All changes'))).toBe(false)
      expect(s.all(inChooser(Locator.attr('autofocus'))).map(node => node.attrs?.['data-pr-commit'] ?? 'all')).toEqual([sha2])
      s.click(hiddenButton('Cancel')).expectNone()
      s.expect(chooser).toBeAbsent()
    }),
  )

  it.effect('reads the list again while the chooser is open on all changes, and keeps its focus', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      s.click(chooserButton)
        .expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
        .expectMount(MoveFocusWithArrows({}))
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage())
      expect(s.all(inChooser(Locator.attr('data-pr-commit'))).map(node => node.attrs?.['data-pr-commit'])).toEqual([FIXTURE_HEAD_SHA, sha2, sha1])
      s.expect(hiddenButton('All changes')).toHaveAttribute('autofocus', '')
      detailReadAt(s, pushedDetail, pushedActivity)
      expect(s.current.pending.map(entry => entry.command.name)).toEqual(['pr-cockpit/ReadPullRequestCommits'])
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commitHead, pushedCommit]))
      s.expect(chooser).toExist()
      expect(s.all(inChooser(Locator.attr('data-pr-commit'))).map(node => node.attrs?.['data-pr-commit'])).toEqual([pushedHead, FIXTURE_HEAD_SHA, sha1])
      s.expect(commitChoice(sha2)).toBeAbsent()
      s.expect(hiddenButton('All changes')).toHaveAttribute('aria-current', 'true')
      expect(hasCurrentCheck(s, hiddenButton('All changes'))).toBe(true)
      expect(s.all(inChooser(Locator.attr('autofocus'))).map(node => node.attrs?.['data-pr-commit'] ?? 'all')).toEqual(['all'])
      s.expect(hiddenButton('All changes')).toHaveAttribute('autofocus', '')
      s.click(hiddenButton('Cancel')).expectNone()
      s.expect(chooser).toBeAbsent()
    }),
  )

  it.effect('closes the commit chooser when a detail read answers a page that cannot show the pull request, but not for merged or closed', () =>
    Effect.gen(function* () {
      const signIn = makeDetailOutcomePage({
        _tag: 'SignInRequired',
        host: ForgeHost.make('github.com'),
        forgeName: 'GitHub',
        reason: 'signed-out',
        message: 'Nobody is signed in to GitHub with the GitHub CLI.',
        hint: 'Run `gh auth login --hostname github.com`.',
      })
      const s = yield* filesScene()
      openWithList(s)
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer()).expectExact(
        ReadPullRequestDetail.make({ pullRequest: target }),
      )
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: signIn }))
      s.expect(chooser).toBeAbsent()
      s.expect(HtmlLocator.role('heading', { name: 'Sign in to GitHub' })).toExist()
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer()).expectExact(
        ReadPullRequestDetail.make({ pullRequest: target }),
      )
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      settleActivityIfPending(s, makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }))
      s.expect(chooser).toBeAbsent()
      s.expect(chooserButton).toHaveAttribute('aria-expanded', 'false')
      s.expect(filesSection).toExist()
      s.expect(HtmlLocator.role('heading', { name: 'Sign in to GitHub' })).toBeAbsent()

      const merged = yield* filesScene()
      openWithList(merged)
      merged
        .subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
      merged.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(
            makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: FIXTURE_HEAD_SHA, state: 'merged', mergedAt: '2026-12-13T10:00:00Z' }),
          ),
        }),
      )
      merged.expect(chooser).toExist()
      merged.click(hiddenButton('Cancel'))
      merged.expect(chooser).toBeAbsent()

      const closed = yield* filesScene()
      openWithList(closed)
      closed
        .subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
      closed.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage(
            makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: FIXTURE_HEAD_SHA, state: 'closed', closedAt: '2026-12-13T10:00:00Z' }),
          ),
        }),
      )
      closed.expect(chooser).toExist()
      closed.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      yield* settleCommitFiles(closed, sha2, commitFilesFound(sha2))
      closed.expect(chooser).toBeAbsent()
      closed.expect(chooserButton).toHaveText('2222222 Second commit')
    }),
  )

  it.effect('leaves the chooser open when the chosen commit vanishes or CommitNotFound arrives, reads the notice after closing, and clears it on opening', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2))
      s.click(chooserButton)
        .expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
        .expectMount(MoveFocusWithArrows({}))
      s.expect(commitChoice(sha2)).toExist()
      s.expect(commitChoice(sha2)).toHaveAttribute('autofocus', '')
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commitHead]))
      settleViewedRead(s)
      s.expect(chooser).toExist()
      s.expect(commitChoice(sha2)).toBeAbsent()
      s.expect(hiddenButton('All changes')).toHaveAttribute('aria-current', 'true')
      expect(hasCurrentCheck(s, hiddenButton('All changes'))).toBe(true)
      s.expect(hiddenButton('All changes')).toHaveAttribute('autofocus', '')
      expect(s.all(inChooser(Locator.attr('autofocus'))).map(node => node.attrs?.['data-pr-commit'] ?? 'all')).toEqual(['all'])
      s.expect(status).toBeAbsent()
      s.click(hiddenButton('Cancel'))
      s.expect(chooser).toBeAbsent()
      s.expect(status).toHaveText('Commit 2222222 is no longer part of this pull request: all changes are shown.')

      s.click(chooserButton)
        .expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
        .expectMount(MoveFocusWithArrows({}))
      s.expect(status).toBeAbsent()
      s.resolve(ReadPullRequestCommits, loadedCommitsMessage([commit1, commitHead]))
      s.expect(chooser).toExist()
      s.click(hiddenButton('Cancel'))
      s.expect(status).toBeAbsent()

      const other = yield* filesScene()
      openWithList(other)
      other.click(commitChoice(sha2)).expectExact(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: sha2 }))
      other.click(chooserButton)
      expect(other.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestCommits')).toBe(true)
      other.expectMount(MoveFocusWithArrows({}))
      other.expect(commitChoice(sha2)).toHaveAttribute('autofocus', '')
      other.resolve(ReadPullRequestCommitFiles, loadedCommitFilesMessage(sha2, { _tag: 'CommitNotFound', message: 'raw server words' }))
      settleViewedRead(other)
      other.expect(chooser).toExist()
      other.expect(commitChoice(sha2)).toExist()
      expect(other.all(inChooser(Locator.attr('aria-current', 'true'))).map(node => Locator.textOf(node))).toEqual(['All changes'])
      other.expect(hiddenButton('All changes')).toHaveAttribute('aria-current', 'true')
      expect(hasCurrentCheck(other, hiddenButton('All changes'))).toBe(true)
      expect(hasCurrentCheck(other, commitChoice(sha2))).toBe(false)
      other.expect(hiddenButton('All changes')).toHaveAttribute('autofocus', '')
      expect(other.all(inChooser(Locator.attr('autofocus'))).map(node => node.attrs?.['data-pr-commit'] ?? 'all')).toEqual(['all'])
      other.expect(status).toBeAbsent()
      other.resolve(ReadPullRequestCommits, loadedCommitsMessage())
      other.expect(hiddenButton('All changes')).toHaveAttribute('aria-current', 'true')
      other.expect(hiddenButton('All changes')).toHaveAttribute('autofocus', '')
      other.click(hiddenButton('Cancel'))
      other.expect(status).toHaveText('Commit 2222222 could not be found any more: all changes are shown.')
      other.expect(chooserButton).toHaveText('All changes')
      other.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist()
    }),
  )

  it.effect('keeps the chosen commit across tabs', () =>
    Effect.gen(function* () {
      const s = yield* filesScene()
      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2))
      s.click(button('Summary')).expectNone()
      s.click(button(/^Files changed/u))
      settleActivityRead(s, makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA }))
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: {
            _tag: 'Found',
            files: { headSha: FIXTURE_HEAD_SHA, files: [makePullRequestFile()], truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      )
      s.resolve(
        HighlightPullRequestFiles,
        PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({
          tones: yield* highlightToneSources(toneSourcesOf([makePullRequestFile()])),
        }),
      )
      s.expect(chooserButton).toHaveText('2222222 Second commit')
      s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts')).toExist()
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestCommitFiles')).toBe(false)
    }),
  )

  it.effect('applies the hiding and wrap settings to one commit and keeps them when going back to all changes', () =>
    Effect.gen(function* () {
      const normal = makePullRequestFile({ path: 'src/commit-change.ts' })
      const testFile = makePullRequestFile({ path: 'src/commit-change.test.ts' })
      const s = yield* filesScene({
        diffSettings: { wrapLines: false, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        files: [makePullRequestFile(), makePullRequestFile({ path: 'src/queue.test.ts' })],
      })
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts'))
        .toExist()
        .expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-diff-patch'))
        .toHaveAttribute('data-diff-wrap', 'off')
        .expect(Locator.attr('data-pr-test-files-hidden'))
        .toHaveText(', 1 test file hidden')
      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2, { files: [normal, testFile] }))
      s.expect(Locator.attr('data-diff-file', 'src/commit-change.ts'))
        .toExist()
        .expect(Locator.attr('data-diff-file', 'src/commit-change.test.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-files-listed'))
        .toHaveText('2 files')
        .expect(Locator.attr('data-pr-test-files-hidden'))
        .toHaveText(', 1 test file hidden')
        .expect(Locator.attr('data-diff-patch'))
        .toHaveAttribute('data-diff-wrap', 'off')
      s.click(Locator.attr('data-pr-test-files-show')).expect(Locator.attr('data-diff-file', 'src/commit-change.test.ts')).toExist()
      s.resolve(KeepDiffSettings, Component.noop)
      s.click(button('All changes'))
        .expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }))
        .expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
        .toExist()
      settleViewedRead(s)
    }),
  )

  it.effect('hides and counts a chosen test file on all changes once its choice is no longer visible', () =>
    Effect.gen(function* () {
      const testFile = makePullRequestFile({ path: 'src/queue.test.ts' })
      const s = yield* filesScene({
        diffSettings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        files: [makePullRequestFile(), testFile],
      })
      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2, { files: [makePullRequestFile(), testFile] }))
      s.expect(Locator.attr('data-diff-file', 'src/queue.test.ts')).toExist()
      s.click(Locator.inside(Locator.attr('data-diff-file', 'src/queue.test.ts'), button('Choose line 2'))).resolve(...focused)
      s.subscription(
        'diff-settings-changes',
        PullRequestDetailPanelMessage.ReceivedDiffSettings({
          settings: { wrapLines: true, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        }),
      )
      s.expect(Locator.attr('data-diff-file', 'src/queue.test.ts')).toExist()
      s.click(button('All changes')).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }))
      settleViewedRead(s)
      s.expect(Locator.attr('data-diff-file', 'src/queue.test.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-test-files-hidden'))
        .toHaveText(', 1 test file hidden')
    }),
  )

  it.effect('hides whitespace changes in one commit and reveals them with Show', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch: '@@ -1 +1 @@\n-  const open = false\n+const open = false' })
      const s = yield* filesScene({
        diffSettings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false },
        files: [file],
      })
      const quiet = Locator.attr('data-diff-whitespace-only', 'file')
      s.expect(quiet).toExist()
      openWithList(s)
      yield* pickCommit(s, sha2, commitFilesFound(sha2, { files: [file] }))
      s.expect(Locator.attr('data-diff-file', 'src/queue.ts')).toExist().expect(quiet).toExist().expect(Locator.attr('data-diff-line', 'context')).toBeAbsent()
      s.click(Locator.inside(quiet, HtmlLocator.role('button', { name: 'Show' })))
        .expect(quiet)
        .toBeAbsent()
        .expect(Locator.attr('data-diff-line', 'removed'))
        .toHaveText(/const open = false/)
        .expect(Locator.attr('data-diff-line', 'added'))
        .toHaveText(/const open = false/)
        .resolve(...focused)
      s.click(button('All changes')).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }))
      settleViewedRead(s)
      s.expect(quiet).toExist()
    }),
  )

  it.effect('forgets shown whitespace when new commits load, keeping the hiding setting on', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/queue.ts', patch: '@@ -1 +1 @@\n-  const open = false\n+const open = false' })
      const s = yield* filesScene({
        diffSettings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false },
        files: [file],
      })
      const quiet = Locator.attr('data-diff-whitespace-only', 'file')
      s.expect(quiet).toExist()
      s.click(Locator.inside(quiet, button('Show'))).resolve(...focused)
      s.expect(quiet).toBeAbsent()
      s.expect(Locator.attr('data-diff-line', 'removed')).toHaveText(/const open = false/)
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s, pushedActivity)
      s.click(button('Load new commits')).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: pushedActivity })
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: {
            _tag: 'Found',
            files: { headSha: pushedHead, files: [file], truncated: false },
            fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
          },
        }),
      )
      if (hasPending(s, 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(
          HighlightPullRequestFiles,
          PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(toneSourcesOf([file])) }),
        )
      }
      if (hasPending(s, 'pr-cockpit/ReadPullRequestViewedFiles')) {
        s.resolve(
          ReadPullRequestViewedFiles,
          gotViewedFilesMessage(
            ViewedFilesMessage.LoadedViewedFiles({
              pullRequest: target,
              readSeq: 2,
              afterWrite: 0,
              output: {
                _tag: 'Found',
                viewedFiles: { headSha: pushedHead, states: {}, truncated: false },
                fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
              },
            }),
          ),
        )
      }
      s.expect(quiet).toExist()
      s.expect(Locator.attr('data-diff-line', 'removed')).toBeAbsent()
    }),
  )
})

const emptyFilesNote = () => Locator.attr('data-pr-files-empty')
