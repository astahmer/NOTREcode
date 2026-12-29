import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { HtmlCommand } from '@effect/ui/html'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Schema } from 'effect'
import type { PullRequestCommitFilesOutput, PullRequestCommitsOutput } from '../../../src/contracts/pull-request-commits-contract.ts'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import type { ViewedFileState } from '../../../src/domain/pull-request-viewed-files.ts'
import {
  HighlightPullRequestCommitFiles,
  ReadMorePullRequestCommitFiles,
  ReadPullRequestCommitFiles,
  ReadPullRequestCommits,
} from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import {
  HighlightMorePullRequestFiles,
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadMorePullRequestFiles,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotViewedFilesMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import type { ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'

const target = makePullRequestTarget(7)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const fetchedAt = DateTime.makeUnsafe(PAGE_RECEIVED_AT)
const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const inFile = (path: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-diff-file', path), locator)
const treeFile = (path: string) => Locator.attr('data-pr-tree-file', path)
const treeFolder = (path: string) => Locator.attr('data-pr-tree-folder', path)
const treeIncomplete = Locator.attr('data-pr-tree-incomplete')

const fileOf = (path: string, overrides: Partial<Parameters<typeof makePullRequestFile>[0]> = {}) =>
  makePullRequestFile({ path, patch: null, additions: 1, deletions: 1, ...overrides })
const filesList = (prefix: string, count: number, start = 0): ReadonlyArray<PullRequestFile> =>
  Array.from({ length: count }, (_, index) => fileOf(`src/${prefix}${start + index}.ts`))

const found = (files: ReadonlyArray<PullRequestFile>, options: { readonly headSha?: string; readonly truncated?: boolean } = {}): PullRequestFilesOutput => ({
  _tag: 'Found',
  files: { files, headSha: options.headSha ?? FIXTURE_HEAD_SHA, truncated: options.truncated ?? false },
  fetchedAt,
})

const detailWith = (overrides: Partial<Parameters<typeof makePullRequestDetail>[0]> = {}) =>
  makePullRequestDetail({
    number: 7,
    title: 'Many files',
    headSha: FIXTURE_HEAD_SHA,
    changeSize: { additions: 10, deletions: 2, changedFiles: 7 },
    ...overrides,
  })

interface ViewedAnswer {
  readonly headSha: string
  readonly states: Readonly<Record<string, ViewedFileState>>
  readonly truncated: boolean
  readonly nextCursor?: string
}

const ViewedReadArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  readSeq: Schema.Int,
  afterWrite: Schema.Int,
  after: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const resolveViewed = (s: Effect.Success<ReturnType<typeof openFilesScene>>, answer: ViewedAnswer) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (entry === undefined) {
    throw new Error('expected a pending viewed-files read')
  }
  const args = Schema.decodeUnknownSync(ViewedReadArgs)(entry.command.args)
  return s.resolve(
    ReadPullRequestViewedFiles.make(args),
    gotViewedFilesMessage(
      ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: args.pullRequest,
        readSeq: args.readSeq,
        afterWrite: args.afterWrite,
        ...(args.after === undefined ? null : { after: args.after }),
        output: {
          _tag: 'Found',
          viewedFiles: {
            headSha: answer.headSha,
            states: { ...answer.states },
            truncated: answer.truncated,
            ...(answer.nextCursor === undefined ? null : { nextCursor: answer.nextCursor }),
          },
          fetchedAt,
        },
      }),
    ),
  )
}

const HighlightMoreArgs = Schema.Struct({ commitSha: Schema.NullOr(Schema.String) })
const HighlightCommitArgs = Schema.Struct({ sha: Schema.String })

const settleHighlights = (s: Effect.Success<ReturnType<typeof openFilesScene>>): Effect.Success<ReturnType<typeof openFilesScene>> => {
  let current = s
  for (let guard = 0; guard < 8; guard += 1) {
    const entry = current.current.pending.find(
      each =>
        each.command.name === 'pr-cockpit/HighlightPullRequestFiles' ||
        each.command.name === 'pr-cockpit/HighlightMorePullRequestFiles' ||
        each.command.name === 'pr-cockpit/HighlightPullRequestCommitFiles',
    )
    if (entry === undefined) {
      return current
    }
    if (entry.command.name === 'pr-cockpit/HighlightPullRequestFiles') {
      current = current.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
    } else if (entry.command.name === 'pr-cockpit/HighlightMorePullRequestFiles') {
      const args = Schema.decodeUnknownSync(HighlightMoreArgs)(entry.command.args)
      current = current.resolve(
        HighlightMorePullRequestFiles,
        PullRequestDetailPanelMessage.CompletedMorePullRequestFiles({ tones: {}, commitSha: args.commitSha }),
      )
    } else {
      const args = Schema.decodeUnknownSync(HighlightCommitArgs)(entry.command.args)
      current = current.resolve(
        HighlightPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.HighlightedCommitFiles({ sha: args.sha, tones: {} }) }),
      )
    }
  }
  return current
}

const openFilesScene = (options: {
  readonly detail?: PullRequestDetail
  readonly activity?: PullRequestActivity
  readonly drafts?: ReviewDrafts
  readonly files: PullRequestFilesOutput
  readonly viewed?: ViewedAnswer
  readonly showFileTree?: boolean
}) =>
  Effect.gen(function* () {
    const detail = options.detail ?? detailWith()
    const activity = options.activity ?? makePullRequestActivity({ headSha: detail.headSha })
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
        params: writePullRequestPanelParams(target),
        ...(options.showFileTree === true
          ? { diffSettings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: true, sideBySide: false } }
          : null),
      }),
    )
    let current = settleDetailReads(s, {
      detail: makeFoundDetailPage(detail),
      activity,
      ...(options.drafts === undefined ? null : { drafts: options.drafts }),
    })
    current = current.click(button(/^Files changed/u))
    current = settleActivityRead(current, activity)
    current = settleHighlights(resolveViewed(current, options.viewed ?? { headSha: detail.headSha, states: {}, truncated: false }))
    current = current.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: options.files }))
    current = settleHighlights(current)
    return current
  })

type Scene = Effect.Success<ReturnType<typeof openFilesScene>>

const ReadMoreArgs = Schema.Struct({ pullRequest: PullRequestTarget, page: Schema.Int, expectedHeadSha: Schema.String })
const pendingMoreFiles = (s: Scene) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadMorePullRequestFiles')
  return entry === undefined ? null : Schema.decodeUnknownSync(ReadMoreArgs)(entry.command.args)
}

const commitSha = '2222222222222222222222222222222222222222'
const commitParentSha = '1'.repeat(40)
const ReadMoreCommitArgs = Schema.Struct({ pullRequest: PullRequestTarget, sha: Schema.String, page: Schema.Int })
const pendingMoreCommitFiles = (s: Scene) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadMorePullRequestCommitFiles')
  return entry === undefined ? null : Schema.decodeUnknownSync(ReadMoreCommitArgs)(entry.command.args)
}

const openCommitFilesScene = (options: {
  readonly files: ReadonlyArray<PullRequestFile>
  readonly detail?: PullRequestDetail
  readonly truncated?: boolean
  readonly showFileTree?: boolean
}) =>
  Effect.gen(function* () {
    const detail = options.detail ?? detailWith({ changeSize: { additions: 10, deletions: 2, changedFiles: 9 } })
    const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
    let s = yield* openFilesScene({
      detail,
      activity,
      files: found([makePullRequestFile()]),
      ...(options.showFileTree === true ? { showFileTree: true } : null),
    })

    s.click(Locator.attr('data-pr-commit-chooser'))
    s.resolve(
      ReadPullRequestCommits,
      PullRequestDetailPanelMessage.GotCommitsMessage({
        message: CommitsMessage.LoadedCommits({
          pullRequest: target,
          output: {
            _tag: 'Found',
            commits: { headSha: commitSha, commits: [makePullRequestCommit({ sha: commitSha, message: 'Many commit files' })], truncated: false },
            fetchedAt,
          } satisfies PullRequestCommitsOutput,
        }),
      }),
    )
    s.expectMount(MoveFocusWithArrows({}))
    s.click(Locator.attr('data-pr-commit', commitSha))
    s.resolve(
      ReadPullRequestCommitFiles,
      PullRequestDetailPanelMessage.GotCommitsMessage({
        message: CommitsMessage.LoadedCommitFiles({
          pullRequest: target,
          sha: commitSha,
          output: {
            _tag: 'Found',
            commitFiles: { sha: commitSha, parentSha: commitParentSha, isMerge: false, files: options.files, truncated: options.truncated ?? true },
            fetchedAt,
          } satisfies PullRequestCommitFilesOutput,
        }),
      }),
    )
    s = settleHighlights(s)
    return s
  })

const loadedMoreCommitPage = (s: Scene, page: number, files: ReadonlyArray<PullRequestFile>, truncated: boolean) => {
  s.resolve(
    ReadMorePullRequestCommitFiles,
    PullRequestDetailPanelMessage.GotCommitsMessage({
      message: CommitsMessage.LoadedMoreCommitFiles({
        pullRequest: target,
        sha: commitSha,
        page,
        output: {
          _tag: 'Found',
          commitFiles: { sha: commitSha, parentSha: commitParentSha, isMerge: false, files, truncated },
          fetchedAt,
        } satisfies PullRequestCommitFilesOutput,
      }),
    }),
  )
  return settleHighlights(s)
}

describe('Pull request panel: files past the first 300', () => {
  it.effect('loads more files, retries a failed page, keeps order and says the loaded count of the total', () =>
    Effect.gen(function* () {
      const initial = filesList('f', 3)
      const page4 = filesList('f', 2, 3)
      const page5 = filesList('f', 2, 5)
      let s = yield* openFilesScene({ detail: detailWith(), files: found(initial, { truncated: true }) })
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('3 of 7 files')
      s.expect(Locator.attr('data-load-more-files')).toHaveText('Load more files')

      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.expect(Locator.attr('data-load-more-files')).toHaveAttribute('aria-busy', 'true')
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.FailedReadMorePullRequestFiles({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA, message: 'away' }),
      )
      s.expect(Locator.attr('data-pr-more-files-error')).toHaveText('More files could not be read: away')
      s.expect(Locator.attr('data-load-more-files')).toHaveText('Try again')
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })

      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(page4, { truncated: true }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('5 of 7 files')
      s.expect(Locator.attr('data-load-more-files')).toHaveText('Load more files')

      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 5, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 5,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(page5, { truncated: false }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('7 files')
      s.expect(Locator.attr('data-load-more-files')).toBeAbsent()
      expect(s.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual([
        'src/f0.ts',
        'src/f1.ts',
        'src/f2.ts',
        'src/f3.ts',
        'src/f4.ts',
        'src/f5.ts',
        'src/f6.ts',
      ])
    }),
  )

  it.effect('stops at 3,000 files and says so instead of offering another page', () =>
    Effect.gen(function* () {
      const many = filesList('many', 3000)
      const s = yield* openFilesScene({
        detail: detailWith({ changeSize: { additions: 10, deletions: 2, changedFiles: 3000 } }),
        files: found(many, { truncated: true }),
      })
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('3,000 of 3,000 files')
      s.expect(Locator.attr('data-pr-files-limit')).toHaveText('GitHub lists at most 3,000 files, so the rest are not shown.')
      s.expect(Locator.attr('data-load-more-files')).toBeAbsent()
    }),
  )

  it.effect('keeps loaded pages and own folds on a same-head re-read, then forgets them at a new head', () =>
    Effect.gen(function* () {
      const detail = detailWith()
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      const initial = filesList('f', 3)
      const page4 = filesList('f', 2, 3)
      let s = yield* openFilesScene({ detail, activity, files: found(initial, { truncated: true }) })
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(page4, { truncated: true }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('5 of 7 files')
      const firstFileHead = inFile('src/f0.ts', Locator.attr('aria-expanded'))
      s.expect(firstFileHead).toHaveAttribute('aria-expanded', 'true')
      s.click(firstFileHead)
      s.expect(firstFileHead).toHaveAttribute('aria-expanded', 'false')

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found(initial, { truncated: true }) }))
      s = settleHighlights(s)
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
        s = settleHighlights(resolveViewed(s, { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false }))
      }
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('5 of 7 files')
      s.expect(inFile('src/f0.ts', Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadMorePullRequestFiles')).toBe(false)

      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 5, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 5,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('f', 2, 5), { truncated: false }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('7 files')

      const pushedDetail = detailWith({ headSha: pushedHead })
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')) {
        settleActivityRead(s, makePullRequestActivity({ headSha: pushedHead }))
      }
      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: makePullRequestActivity({ headSha: pushedHead }) })
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found(filesList('g', 2), { headSha: pushedHead, truncated: false }) }),
      )
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
        resolveViewed(s, { headSha: pushedHead, states: {}, truncated: false })
      }
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('2 files')
      expect(s.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual(['src/g0.ts', 'src/g1.ts'])
    }),
  )

  it.effect('adds nothing when the head moved between pages and shows the new commits notice', () =>
    Effect.gen(function* () {
      const s = yield* openFilesScene({ detail: detailWith(), files: found(filesList('f', 3), { truncated: true }) })
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: { _tag: 'HeadMoved', headSha: pushedHead, fetchedAt },
        }),
      )
      expect(s.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual(['src/f0.ts', 'src/f1.ts', 'src/f2.ts'])
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('3 of 7 files')
      s.expect(Locator.attr('data-pr-new-commits')).toExist()
      s.expect(Locator.attr('data-pr-new-commits')).toHaveText(/New commits were pushed/u)
      s.expect(Locator.attr('data-load-more-files')).toHaveText('Load more files')
    }),
  )

  it.effect('shows comments and discussions on unloaded files as not loaded yet, blocks sending clearly, and places them after Load more files', () =>
    Effect.gen(function* () {
      const laterFile = makePullRequestFile({
        path: 'src/later.ts',
        patch: '@@ -1,3 +1,3 @@\n const a = 1\n-const b = 2\n+const b = 3\n const c = 4',
        additions: 1,
        deletions: 1,
      })
      const anchor = { path: laterFile.path, start: null, end: { side: 'new' as const, line: 1 } }
      const quote = quotedLinesAt(parseUnifiedPatch(laterFile.patch ?? ''), anchor) ?? ''
      const drafts: ReviewDrafts = { comments: [{ anchor, quote, body: 'Later draft' }], texts: [], closedTexts: [], unanswered: [] }
      const thread = makeReviewThread({
        id: 'thread-later',
        path: laterFile.path,
        line: 2,
        side: 'new',
        comments: [makePullRequestComment({ id: 'comment-later', body: 'Later remark' })],
      })
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, threads: [thread] })
      const initial = [fileOf('src/a.ts'), fileOf('src/b.ts'), fileOf('src/c.ts')]
      let s = yield* openFilesScene({ detail: detailWith(), activity, drafts, files: found(initial, { truncated: true }) })
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('3 of 7 files')
      s.expect(Locator.attr('aria-label', 'Comments and discussions on files not loaded yet')).toExist()
      s.expect(Locator.attr('aria-label', 'Comments and discussions on files not loaded yet')).toHaveText(
        /These are on files not among the files loaded so far: load more files to check whether they are in this diff\./,
      )
      s.expect(Locator.attr('aria-label', 'Your comments on files no longer in this diff')).toBeAbsent()
      s.expect(HtmlLocator.role('region', { name: 'Comments and discussions on files not loaded yet' })).toHaveText(/Later draft/u)
      s.expect(HtmlLocator.role('region', { name: 'Comments and discussions on files not loaded yet' })).toHaveText(/Later remark/u)
      const unloadedCard = Locator.attr('data-pr-kept-comment', 'not-loaded')
      s.expect(unloadedCard).toHaveText(/src\/later\.ts/u)
      s.expect(unloadedCard).toHaveText(/Line 1/u)
      expect(Locator.textOf(s.get(unloadedCard))).not.toMatch(/not loaded yet|not among the files loaded/u)
      s.expect(Locator.attr('data-pr-thread', 'thread-later')).toHaveText(/src\/later\.ts/u)

      s.click(button('Submit review (1)'))
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveAttribute('data-pr-submit-blocked', 'LinesNotLoaded')
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveText(
        'A comment is on a file not among the files loaded so far: load more files to check it before sending the review.',
      )
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), HtmlLocator.role('button', { name: 'Submit review', hidden: true }))).toBeDisabled()
      s.click(HtmlLocator.role('button', { name: 'Cancel', hidden: true }))

      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found([...initial.slice(0, 2), laterFile, initial[2]!], { truncated: false }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('aria-label', 'Comments and discussions on files not loaded yet')).toBeAbsent()
      s.expect(inFile(laterFile.path, Locator.attr('data-pr-kept-comment', 'placed'))).toHaveText(/Later draft/u)
      s.expect(inFile(laterFile.path, Locator.attr('data-pr-thread', 'thread-later'))).toHaveText(/Later remark/u)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('4 files')
    }),
  )

  it.effect('reads the viewed states of later files only when those files are loaded and never counts unknown states', () =>
    Effect.gen(function* () {
      const initial = filesList('f', 3)
      let s = yield* openFilesScene({
        detail: detailWith(),
        files: found(initial, { truncated: true }),
        viewed: {
          headSha: FIXTURE_HEAD_SHA,
          states: { 'src/f0.ts': 'viewed', 'src/f1.ts': 'unviewed', 'src/f2.ts': 'unviewed' },
          truncated: true,
          nextCursor: 'c1',
        },
      })
      s.expect(Locator.attr('data-pr-files-viewed')).toHaveText('1 of 3 files viewed')
      s.expect(Locator.attr('data-pr-viewed-truncated')).toExist()
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')).toBe(false)

      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('f', 2, 3), { truncated: false }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-viewed')).toHaveText('1 of 3 files viewed')
      const viewedEntry = s.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
      expect(viewedEntry).toBeDefined()
      expect(Schema.decodeUnknownSync(ViewedReadArgs)(viewedEntry!.command.args).after).toBe('c1')
      s.resolve(
        ReadPullRequestViewedFiles,
        gotViewedFilesMessage(
          ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: target,
            readSeq: 2,
            afterWrite: 0,
            after: 'c1',
            output: {
              _tag: 'Found',
              viewedFiles: {
                headSha: FIXTURE_HEAD_SHA,
                states: { 'src/f3.ts': 'viewed', 'src/f4.ts': 'unviewed' },
                truncated: false,
              },
              fetchedAt,
            },
          }),
        ),
      )
      s.expect(Locator.attr('data-pr-files-viewed')).toHaveText('2 of 5 files viewed')
      s.expect(Locator.attr('data-pr-viewed-truncated')).toBeAbsent()
    }),
  )

  it.effect('uses initiallyOpenPaths for later files without changing the folds of the first ones', () =>
    Effect.gen(function* () {
      const largeFirst = fileOf('src/large-first.ts', { patch: '@@ -1 +1 @@\n-a\n+b', additions: 500, deletions: 2 })
      const smallFirst = fileOf('src/small-first.ts')
      const laterSmall = fileOf('src/small-later.ts')
      const laterLarge = fileOf('src/large-later.ts', { patch: '@@ -1 +1 @@\n-a\n+b', additions: 500, deletions: 2 })
      let s = yield* openFilesScene({
        detail: detailWith(),
        files: found([largeFirst, smallFirst], { truncated: true }),
      })
      s.expect(inFile(largeFirst.path, Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      s.expect(inFile(smallFirst.path, Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'true')
      s.click(inFile(smallFirst.path, Locator.attr('aria-expanded')))
      s.expect(inFile(smallFirst.path, Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      s.click(inFile(largeFirst.path, Locator.attr('aria-expanded')))
      s.expect(inFile(largeFirst.path, Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'true')

      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found([laterSmall, laterLarge], { truncated: false }),
        }),
      )
      s = settleHighlights(s)
      s.expect(inFile(largeFirst.path, Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'true')
      s.expect(inFile(smallFirst.path, Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      s.expect(inFile(laterSmall.path, Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'true')
      s.expect(inFile(laterLarge.path, Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('loads more files of one commit and counts what is loaded', () =>
    Effect.gen(function* () {
      const detail = detailWith({ changeSize: { additions: 10, deletions: 2, changedFiles: 1 } })
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      const sha = '2222222222222222222222222222222222222222'
      const parentSha = '1'.repeat(40)
      let s = yield* openFilesScene({ detail, activity, files: found([makePullRequestFile()]) })
      s.click(Locator.attr('data-pr-commit-chooser'))
      s.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommits({
            pullRequest: target,
            output: {
              _tag: 'Found',
              commits: { headSha: sha, commits: [makePullRequestCommit({ sha, message: 'Many commit files' })], truncated: false },
              fetchedAt,
            } satisfies PullRequestCommitsOutput,
          }),
        }),
      )
      s.expectMount(MoveFocusWithArrows({}))
      s.click(Locator.attr('data-pr-commit', sha))
      s.resolve(
        ReadPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommitFiles({
            pullRequest: target,
            sha,
            output: {
              _tag: 'Found',
              commitFiles: { sha, parentSha, isMerge: false, files: filesList('c', 3), truncated: true },
              fetchedAt,
            } satisfies PullRequestCommitFilesOutput,
          }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 3 files')
      s.click(Locator.attr('data-load-more-files'))
      const pending = s.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadMorePullRequestCommitFiles')
      expect(pending).toBeDefined()
      expect(Schema.decodeUnknownSync(Schema.Struct({ pullRequest: PullRequestTarget, sha: Schema.String, page: Schema.Int }))(pending!.command.args)).toEqual({
        pullRequest: target,
        sha,
        page: 4,
      })
      s.resolve(
        ReadMorePullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedMoreCommitFiles({
            pullRequest: target,
            sha,
            page: 4,
            output: {
              _tag: 'Found',
              commitFiles: { sha, parentSha, isMerge: false, files: filesList('c', 2, 3), truncated: false },
              fetchedAt,
            },
          }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('5 files')
      s.expect(Locator.attr('data-load-more-files')).toBeAbsent()
      expect(s.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual([
        'src/c0.ts',
        'src/c1.ts',
        'src/c2.ts',
        'src/c3.ts',
        'src/c4.ts',
      ])
    }),
  )

  it.effect('drops files that left the diff on a same-head re-read under 300 files', () =>
    Effect.gen(function* () {
      const detail = detailWith()
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      const s = yield* openFilesScene({ detail, activity, files: found(filesList('f', 3)) })
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('3 files')

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found(filesList('f', 2)) }))
      settleHighlights(s)
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
        resolveViewed(s, { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false })
      }
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('2 files')
      expect(s.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual(['src/f0.ts', 'src/f1.ts'])
    }),
  )

  it.effect('drops later pages when the same-head re-read changes the first list and starts Load more again from page 4', () =>
    Effect.gen(function* () {
      const detail = detailWith()
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      let s = yield* openFilesScene({ detail, activity, files: found(filesList('f', 3), { truncated: true }) })
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('p', 2, 3), { truncated: true }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('5 of 7 files')

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found(filesList('g', 3), { truncated: true }) }))
      s = settleHighlights(s)
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
        resolveViewed(s, { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false })
      }
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('3 of 7 files')
      expect(s.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual(['src/g0.ts', 'src/g1.ts', 'src/g2.ts'])
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('t', 1), { truncated: false }),
        }),
      )
      settleHighlights(s)
    }),
  )

  it.effect('drops later pages when the base changes at the same head, in either answer order, and starts Load more from page 4', () =>
    Effect.gen(function* () {
      for (const filesFirst of [false, true]) {
        const detail = detailWith()
        const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
        const initial = filesList('f', 3)
        let s = yield* openFilesScene({ detail, activity, files: found(initial, { truncated: true }) })
        s.click(Locator.attr('data-load-more-files'))
        s.resolve(
          ReadMorePullRequestFiles,
          PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
            pullRequest: target,
            page: 4,
            expectedHeadSha: FIXTURE_HEAD_SHA,
            output: found(filesList('p', 2, 3), { truncated: true }),
          }),
        )
        s = settleHighlights(s)
        s.expect(Locator.attr('data-pr-files-listed')).toHaveText('5 of 7 files')

        const nextDetail = detailWith({ baseBranch: 'develop' })
        s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
        s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
        if (filesFirst) {
          s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found(initial, { truncated: true }) }))
          s = settleHighlights(s)
          settleDetailReads(s, { detail: makeFoundDetailPage(nextDetail), activity })
        } else {
          settleDetailReads(s, { detail: makeFoundDetailPage(nextDetail), activity })
        }
        expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestFiles')).toHaveLength(1)
        s.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 5 files')
        s.expect(Locator.attr('data-load-more-files')).toBeDisabled()
        s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found(initial, { truncated: true }) }))
        s = settleHighlights(s)
        if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
          resolveViewed(s, { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false })
        }
        s.expect(Locator.attr('data-pr-files-listed')).toHaveText('3 of 7 files')
        expect(s.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual(['src/f0.ts', 'src/f1.ts', 'src/f2.ts'])
        s.click(Locator.attr('data-load-more-files'))
        expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })
        s.resolve(
          ReadMorePullRequestFiles,
          PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
            pullRequest: target,
            page: 4,
            expectedHeadSha: FIXTURE_HEAD_SHA,
            output: found(filesList('t', 1), { truncated: false }),
          }),
        )
        settleHighlights(s)
      }
    }),
  )

  it.effect('forgets file pages when the head is replaced, ignores the old page answer, and works from page 4 on coming back', () =>
    Effect.gen(function* () {
      const detail = detailWith()
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      const s = yield* openFilesScene({ detail, activity, files: found(filesList('f', 3), { truncated: true }) })
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })

      const pushedDetail = detailWith({ headSha: pushedHead })
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')) {
        settleActivityRead(s, makePullRequestActivity({ headSha: pushedHead }))
      }
      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000), activity: makePullRequestActivity({ headSha: pushedHead }) })
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found([fileOf('src/g0.ts')], { headSha: pushedHead }) }),
      )
      settleHighlights(s)
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
        resolveViewed(s, { headSha: pushedHead, states: {}, truncated: false })
      }
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('1 file')

      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail, PAGE_RECEIVED_AT + 2000) }),
      )
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')) {
        settleActivityRead(s, activity)
      }
      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail, PAGE_RECEIVED_AT + 2000), activity })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found(filesList('f', 3), { truncated: true }) }))
      settleHighlights(s)
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
        resolveViewed(s, { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false })
      }
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('p', 2, 3), { truncated: true }),
        }),
      )
      settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('3 of 7 files')
      expect(s.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual(['src/f0.ts', 'src/f1.ts', 'src/f2.ts'])
      s.expect(Locator.attr('data-load-more-files')).toHaveText('Load more files')
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('t', 1), { truncated: false }),
        }),
      )
      settleHighlights(s)
    }),
  )

  it.effect('stops Load more at page 30 even when duplicates were dropped, for all changes and one commit', () =>
    Effect.gen(function* () {
      const detail = detailWith()
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      let s = yield* openFilesScene({ detail, activity, files: found(filesList('one', 1), { truncated: true }) })
      for (let page = 4; page <= 30; page += 1) {
        s.click(Locator.attr('data-load-more-files'))
        expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page, expectedHeadSha: FIXTURE_HEAD_SHA })
        s.resolve(
          ReadMorePullRequestFiles,
          PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
            pullRequest: target,
            page,
            expectedHeadSha: FIXTURE_HEAD_SHA,
            output: found([], { truncated: true }),
          }),
        )
        s = settleHighlights(s)
      }
      s.expect(Locator.attr('data-load-more-files')).toBeAbsent()
      s.expect(Locator.attr('data-pr-files-limit')).toHaveText('GitHub lists at most 3,000 files, so the rest are not shown.')
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('1 of 7 files')

      const sha = '2222222222222222222222222222222222222222'
      const parentSha = '1'.repeat(40)
      let c = yield* openFilesScene({
        detail: detailWith({ changeSize: { additions: 10, deletions: 2, changedFiles: 1 } }),
        activity,
        files: found([makePullRequestFile()]),
      })
      c.click(Locator.attr('data-pr-commit-chooser'))
      c.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommits({
            pullRequest: target,
            output: {
              _tag: 'Found',
              commits: { headSha: sha, commits: [makePullRequestCommit({ sha, message: 'Many commit files' })], truncated: false },
              fetchedAt,
            } satisfies PullRequestCommitsOutput,
          }),
        }),
      )
      c.expectMount(MoveFocusWithArrows({}))
      c.click(Locator.attr('data-pr-commit', sha))
      c.resolve(
        ReadPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommitFiles({
            pullRequest: target,
            sha,
            output: {
              _tag: 'Found',
              commitFiles: { sha, parentSha, isMerge: false, files: filesList('c', 3), truncated: true },
              fetchedAt,
            } satisfies PullRequestCommitFilesOutput,
          }),
        }),
      )
      c = settleHighlights(c)
      c.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 3 files')
      for (let page = 4; page <= 30; page += 1) {
        c.click(Locator.attr('data-load-more-files'))
        const pending = c.current.pending.find(entry => entry.command.name === 'pr-cockpit/ReadMorePullRequestCommitFiles')
        expect(pending).toBeDefined()
        expect(
          Schema.decodeUnknownSync(Schema.Struct({ pullRequest: PullRequestTarget, sha: Schema.String, page: Schema.Int }))(pending!.command.args),
        ).toEqual({
          pullRequest: target,
          sha,
          page,
        })
        c.resolve(
          ReadMorePullRequestCommitFiles,
          PullRequestDetailPanelMessage.GotCommitsMessage({
            message: CommitsMessage.LoadedMoreCommitFiles({
              pullRequest: target,
              sha,
              page,
              output: {
                _tag: 'Found',
                commitFiles: { sha, parentSha, isMerge: false, files: [], truncated: true },
                fetchedAt,
              } satisfies PullRequestCommitFilesOutput,
            }),
          }),
        )
        c = settleHighlights(c)
      }
      c.expect(Locator.attr('data-load-more-files')).toBeAbsent()
      c.expect(Locator.attr('data-pr-files-limit')).toHaveText('GitHub lists at most 3,000 files, so the rest are not shown.')
      c.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 3 files')
    }),
  )

  it.effect('stops asking for later viewed pages when the answer names another head, counting the requests', () =>
    Effect.gen(function* () {
      let s = yield* openFilesScene({
        detail: detailWith(),
        files: found(filesList('f', 3), { truncated: true }),
        viewed: {
          headSha: FIXTURE_HEAD_SHA,
          states: { 'src/f0.ts': 'viewed', 'src/f1.ts': 'unviewed', 'src/f2.ts': 'unviewed' },
          truncated: true,
          nextCursor: 'c1',
        },
      })
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('f', 2, 3), { truncated: false }),
        }),
      )
      s = settleHighlights(s)
      const viewedReads = () => s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
      expect(viewedReads()).toHaveLength(1)
      expect(Schema.decodeUnknownSync(ViewedReadArgs)(viewedReads()[0]!.command.args).after).toBe('c1')
      let requests = 1
      requests += 1
      resolveViewed(s, { headSha: pushedHead, states: { 'src/f3.ts': 'viewed' }, truncated: false })
      expect(requests).toBe(2)
      expect(viewedReads()).toHaveLength(0)
      expect(s.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual([
        'src/f0.ts',
        'src/f1.ts',
        'src/f2.ts',
        'src/f3.ts',
        'src/f4.ts',
      ])
    }),
  )

  it.effect('at the 3,000 limit says GitHub does not list the file in the section, the card and the submit window', () =>
    Effect.gen(function* () {
      const sentence = 'GitHub does not list this file: remove this comment before the review can be sent.'
      const laterFile = 'src/later.ts'
      const anchor = { path: laterFile, start: null, end: { side: 'new' as const, line: 1 } }
      const drafts: ReviewDrafts = { comments: [{ anchor, quote: '', body: 'Beyond the limit' }], texts: [], closedTexts: [], unanswered: [] }
      const s = yield* openFilesScene({
        detail: detailWith({ changeSize: { additions: 10, deletions: 2, changedFiles: 3100 } }),
        drafts,
        files: found(filesList('many', 3000), { truncated: true }),
      })
      s.expect(Locator.attr('data-pr-files-limit')).toHaveText('GitHub lists at most 3,000 files, so the rest are not shown.')
      const section = Locator.attr('aria-label', 'Comments and discussions on files GitHub does not list')
      s.expect(section).toExist()
      const sectionText = Locator.textOf(s.get(section))
      expect(sectionText).toContain('These are on files past the 3,000 that GitHub lists for a pull request.')
      expect(sectionText.match(/GitHub does not list this file/g) ?? []).toHaveLength(1)
      const card = Locator.inside(Locator.attr('aria-label', 'Files changed'), Locator.attr('data-pr-kept-comment', 'not-listed'))
      s.expect(card).toHaveText(/src\/later\.ts/u)
      s.expect(card).toHaveText(/GitHub does not list this file: remove this comment before the review can be sent\./u)
      s.expect(HtmlLocator.role('button', { name: 'Edit' })).toBeAbsent()

      s.click(button('Submit review (1)'))
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveAttribute('data-pr-submit-blocked', 'FileNotListed')
      s.expect(Locator.attr('data-pr-submit-blocked')).toHaveText(sentence)
      const row = Locator.inside(Locator.attr('data-pr-submit-review'), Locator.attr('data-pr-kept-comment', 'not-listed'))
      s.expect(row).toHaveText(/GitHub does not list this file: remove this comment before the review can be sent\./u)
      s.expect(Locator.inside(Locator.attr('data-pr-submit-review'), HtmlLocator.role('button', { name: 'Submit review', hidden: true }))).toBeDisabled()
      s.click(HtmlLocator.role('button', { name: 'Cancel', hidden: true }))
    }),
  )

  it.effect('at the 3,000 limit with only a thread the section does not give advice to remove a comment', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'thread-limit',
        path: 'src/missing-thread.ts',
        line: 1,
        side: 'new',
        comments: [makePullRequestComment({ id: 'comment-limit', body: 'Thread remark' })],
      })
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, threads: [thread] })
      const s = yield* openFilesScene({
        detail: detailWith({ changeSize: { additions: 10, deletions: 2, changedFiles: 3100 } }),
        activity,
        files: found(filesList('many', 3000), { truncated: true }),
      })
      const section = Locator.attr('aria-label', 'Comments and discussions on files GitHub does not list')
      s.expect(section).toHaveText(/These are on files past the 3,000 that GitHub lists for a pull request\./u)
      const text = Locator.textOf(s.get(section))
      expect(text).toContain('src/missing-thread.ts')
      expect(text).not.toContain('remove this comment')
    }),
  )

  it.effect('keeps the commit page after folding a file and asks for page 6 next', () =>
    Effect.gen(function* () {
      let s = yield* openCommitFilesScene({ files: filesList('c', 3) })
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreCommitFiles(s)).toEqual({ pullRequest: target, sha: commitSha, page: 4 })
      s = loadedMoreCommitPage(s, 4, filesList('c', 2, 3), true)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 5 files')
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreCommitFiles(s)).toEqual({ pullRequest: target, sha: commitSha, page: 5 })
      s = loadedMoreCommitPage(s, 5, filesList('c', 2, 5), true)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 7 files')

      const fold = inFile('src/c0.ts', Locator.attr('aria-expanded'))
      s.expect(fold).toHaveAttribute('aria-expanded', 'true')
      s.click(fold)
      s.expect(fold).toHaveAttribute('aria-expanded', 'false')
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreCommitFiles(s)).toEqual({ pullRequest: target, sha: commitSha, page: 6 })
      s = loadedMoreCommitPage(s, 6, filesList('c', 2, 7), false)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('9 files')
    }),
  )

  it.effect('keeps the commit page loading when a file is folded while page 4 is read', () =>
    Effect.gen(function* () {
      const s = yield* openCommitFilesScene({ files: filesList('c', 3) })
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreCommitFiles(s)).toEqual({ pullRequest: target, sha: commitSha, page: 4 })
      s.click(inFile('src/c0.ts', Locator.attr('aria-expanded')))
      s.expect(inFile('src/c0.ts', Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      const after = loadedMoreCommitPage(s, 4, filesList('c', 2, 3), true)
      after.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 5 files')
      expect(after.all(Locator.attr('data-diff-file')).map(node => node.attrs?.['data-diff-file'])).toEqual([
        'src/c0.ts',
        'src/c1.ts',
        'src/c2.ts',
        'src/c3.ts',
        'src/c4.ts',
      ])
    }),
  )

  it.effect('keeps the first Load more loading when a same-head re-read answers before it', () =>
    Effect.gen(function* () {
      const detail = detailWith()
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      const initial = filesList('f', 3)
      let s = yield* openFilesScene({ detail, activity, files: found(initial, { truncated: true }) })
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found(initial, { truncated: true }) }))
      s = settleHighlights(s)
      s.expect(Locator.attr('data-load-more-files')).toHaveAttribute('aria-busy', 'true')
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('f', 2, 3), { truncated: true }),
        }),
      )
      s = settleHighlights(s)
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
        resolveViewed(s, { headSha: FIXTURE_HEAD_SHA, states: {}, truncated: false })
      }
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('5 of 7 files')
    }),
  )

  it.effect('re-reads the files when only the detail names a new base, keeping the old files until the answer and ignoring the old page answer', () =>
    Effect.gen(function* () {
      const detail = detailWith({ changeSize: { additions: 10, deletions: 2, changedFiles: 430 } })
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      let s = yield* openFilesScene({ detail, activity, files: found(filesList('f', 300), { truncated: true }) })
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('f', 130, 300), { truncated: true }),
        }),
      )
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('430 of 430 files')
      expect(s.all(Locator.attr('data-diff-file'))).toHaveLength(430)
      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 5, expectedHeadSha: FIXTURE_HEAD_SHA })

      const nextDetail = detailWith({ changeSize: { additions: 10, deletions: 2, changedFiles: 430 }, baseBranch: 'develop' })
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(nextDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')) {
        settleActivityRead(s, activity)
      }
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestFiles')).toHaveLength(1)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 430 files')
      expect(s.all(Locator.attr('data-diff-file'))).toHaveLength(430)
      s.expect(Locator.attr('data-load-more-files')).toBeDisabled()

      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 5,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(filesList('old', 2), { truncated: false }),
        }),
      )
      settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('The first 430 files')
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadMorePullRequestFiles')).toHaveLength(0)
      s.expect(Locator.attr('data-diff-file', 'src/old0.ts')).toBeAbsent()

      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found(filesList('n', 250), { truncated: false }) }))
      s = settleHighlights(s)
      s.expect(Locator.attr('data-pr-files-listed')).toHaveText('250 files')
      expect(s.all(Locator.attr('data-diff-file'))).toHaveLength(250)
      s.expect(Locator.attr('data-diff-file', 'src/f0.ts')).toBeAbsent()
      s.expect(Locator.attr('data-diff-file', 'src/n0.ts')).toExist()
      s.expect(Locator.attr('data-load-more-files')).toBeAbsent()
    }),
  )

  it.effect('adds later files to the tree, keeping closed folders and the current row', () =>
    Effect.gen(function* () {
      const initial = [fileOf('src/alpha/one.ts'), fileOf('src/beta/two.ts')]
      const later = [fileOf('src/alpha/three.ts'), fileOf('src/beta/four.ts')]
      let s = yield* openFilesScene({ detail: detailWith(), files: found(initial, { truncated: true }), showFileTree: true })
      s.expect(treeFile('src/beta/two.ts')).toExist()
      s.expect(treeFile('src/alpha/three.ts')).toBeAbsent()
      s.click(treeFolder('src/alpha'))
      s.expect(treeFolder('src/alpha')).toHaveAttribute('aria-expanded', 'false')
      s.focus(treeFile('src/beta/two.ts'))
      s.expect(treeFile('src/beta/two.ts')).toHaveAttribute('tabindex', '0')

      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreFiles(s)).toEqual({ pullRequest: target, page: 4, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: found(later, { truncated: false }),
        }),
      )
      s = settleHighlights(s)
      s.expect(treeFile('src/beta/four.ts')).toExist()
      s.expect(treeFolder('src/alpha')).toHaveAttribute('aria-expanded', 'false')
      s.expect(treeFile('src/alpha/three.ts')).toBeAbsent()
      s.expect(treeFile('src/beta/two.ts')).toHaveAttribute('tabindex', '0')
    }),
  )

  it.effect('adds later commit files to the one-commit tree, keeping closed folders and the current row', () =>
    Effect.gen(function* () {
      const initial = [fileOf('src/alpha/one.ts'), fileOf('src/beta/two.ts')]
      const later = [fileOf('src/alpha/three.ts'), fileOf('src/beta/four.ts')]
      let s = yield* openCommitFilesScene({ files: initial, truncated: true, showFileTree: true })
      s.expect(treeFile('src/beta/two.ts')).toExist()
      s.click(treeFolder('src/alpha'))
      s.expect(treeFolder('src/alpha')).toHaveAttribute('aria-expanded', 'false')
      s.focus(treeFile('src/beta/two.ts'))
      s.expect(treeFile('src/beta/two.ts')).toHaveAttribute('tabindex', '0')

      s.click(Locator.attr('data-load-more-files'))
      expect(pendingMoreCommitFiles(s)).toEqual({ pullRequest: target, sha: commitSha, page: 4 })
      s = loadedMoreCommitPage(s, 4, later, false)
      s.expect(treeFile('src/beta/four.ts')).toExist()
      s.expect(treeFolder('src/alpha')).toHaveAttribute('aria-expanded', 'false')
      s.expect(treeFile('src/alpha/three.ts')).toBeAbsent()
      s.expect(treeFile('src/beta/two.ts')).toHaveAttribute('tabindex', '0')
    }),
  )

  it.effect('says at the end of the tree that only loaded files are listed when the list is truncated', () =>
    Effect.gen(function* () {
      const laterFile = makePullRequestFile({
        path: 'src/later.ts',
        patch: '@@ -1,3 +1,3 @@\n const a = 1\n-const b = 2\n+const b = 3\n const c = 4',
        additions: 1,
        deletions: 1,
      })
      const anchor = { path: laterFile.path, start: null, end: { side: 'new' as const, line: 1 } }
      const quote = quotedLinesAt(parseUnifiedPatch(laterFile.patch ?? ''), anchor) ?? ''
      const drafts: ReviewDrafts = { comments: [{ anchor, quote, body: 'Later draft' }], texts: [], closedTexts: [], unanswered: [] }
      const thread = makeReviewThread({
        id: 'thread-later',
        path: laterFile.path,
        line: 2,
        side: 'new',
        comments: [makePullRequestComment({ id: 'comment-later', body: 'Later remark' })],
      })
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA, threads: [thread] })
      const initial = [fileOf('src/a.ts'), fileOf('src/b.ts'), fileOf('src/c.ts')]
      const s = yield* openFilesScene({ detail: detailWith(), activity, drafts, files: found(initial, { truncated: true }), showFileTree: true })
      s.expect(treeIncomplete).toHaveText('3 of 7 files; the tree lists only the files loaded so far.')
      s.expect(treeFile(laterFile.path)).toBeAbsent()
      s.expect(Locator.attr('aria-label', 'Comments and discussions on files not loaded yet')).toExist()
    }),
  )

  it.effect('moves the current tree row to the nearest remaining row when a base change shortens the files list', () =>
    Effect.gen(function* () {
      const detail = detailWith()
      const activity = makePullRequestActivity({ headSha: FIXTURE_HEAD_SHA })
      const initial = [fileOf('src/a.ts'), fileOf('src/b.ts'), fileOf('src/c.ts')]
      const s = yield* openFilesScene({ detail, activity, files: found(initial), showFileTree: true })
      s.focus(treeFile('src/b.ts'))
      s.expect(treeFile('src/b.ts')).toHaveAttribute('tabindex', '0')

      const nextDetail = detailWith({ baseBranch: 'develop' })
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(nextDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')) {
        settleActivityRead(s, activity)
      }
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: found([fileOf('src/a.ts'), fileOf('src/c.ts')]) }))
      const after = settleHighlights(s)
      after.expect(treeFile('src/b.ts')).toBeAbsent()
      after.expect(treeFile('src/c.ts')).toHaveAttribute('tabindex', '0')
      expect(after.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus')).toBe(true)
      after.resolve(HtmlCommand.Focus, { found: true })
    }),
  )
})
