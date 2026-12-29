import '../../support/no-network.ts'
import { Subscription } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Schema } from 'effect'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import type { PullRequestFileViewedOutput, PullRequestViewedFilesOutput } from '../../../src/contracts/pull-request-viewed-files-contract.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import type { PullRequestFileViewedWrite, PullRequestViewedFiles, ViewedFileState } from '../../../src/domain/pull-request-viewed-files.ts'
import { PullRequestTarget, pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
} from '../../support/pull-request-fixtures.ts'
import { ReadPullRequestCommits, ReadPullRequestCommitFiles } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotViewedFilesMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { FocusQuickApprovalIfFree } from '../../../src/ui/pull-request-review/focus-quick-approval.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { QUICK_APPROVAL_GUARD_SUBSCRIPTION } from '../../../src/ui/pull-request-review/quick-approval.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { ReadPullRequestViewedFiles, WritePullRequestFileViewed } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'

const target = makePullRequestTarget(7)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const otherSha = '2222222222222222222222222222222222222222'
const fileA = makePullRequestFile({ path: 'src/a.ts' })
const fileB = makePullRequestFile({ path: 'src/b.ts' })
const largeFile = makePullRequestFile({ path: 'src/large.ts', additions: 5000 })
const detail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: FIXTURE_HEAD_SHA,
  changeSize: { additions: 120, deletions: 8, changedFiles: 3 },
})
const pushedDetail = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: pushedHead })

const activityAt = (head = FIXTURE_HEAD_SHA) => makePullRequestActivity({ headSha: head })
const fetchedAt = DateTime.makeUnsafe(PAGE_RECEIVED_AT)

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const toggle = (path: string) => button(`Mark ${path} as viewed`)
const file = (path: string) => Locator.attr('data-diff-file', path)
const inFile = (path: string, locator: Locator.Locator) => Locator.inside(file(path), locator)
const filesSection = HtmlLocator.role('region', { name: 'Files changed' })
const inFiles = (locator: Locator.Locator) => Locator.inside(filesSection, locator)
const viewedCount = Locator.attr('data-pr-files-viewed')
const readProblem = Locator.attr('data-pr-viewed-read-problem')
const focused = [HtmlCommand.Focus, { found: true }] as const
const quickFocused = [FocusQuickApprovalIfFree, { found: true, focused: true }] as const

interface SceneOptions {
  readonly detail?: PullRequestDetail
  readonly files?: ReadonlyArray<PullRequestFile>
  readonly filesHead?: string
  readonly truncatedFiles?: boolean
}

const filesOutput = (files: ReadonlyArray<PullRequestFile>, head = FIXTURE_HEAD_SHA, truncated = false): PullRequestFilesOutput => ({
  _tag: 'Found',
  files: { headSha: head, files, truncated },
  fetchedAt,
})

const marks = (
  states: Readonly<Record<string, ViewedFileState>>,
  options: { readonly headSha?: string; readonly truncated?: boolean } = {},
): PullRequestViewedFiles => ({
  headSha: options.headSha ?? FIXTURE_HEAD_SHA,
  states,
  truncated: options.truncated ?? false,
})

const summaryScene = (options: SceneOptions = {}) =>
  Effect.gen(function* () {
    const shown = options.detail ?? detail
    const activity = activityAt(shown.headSha)
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(shown), activity })
  })

const settleTones = (s: Effect.Success<ReturnType<typeof summaryScene>>, files: ReadonlyArray<PullRequestFile>) =>
  Effect.gen(function* () {
    const sources = toneSourcesOf(files)
    if (sources.length > 0) {
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
    }
  })

const openFiles = (options: SceneOptions = {}) =>
  Effect.gen(function* () {
    const shown = options.detail ?? detail
    const s = yield* summaryScene(options)
    s.click(button(/^Files changed/u))
    settleActivityRead(s, activityAt(shown.headSha))
    const files = options.files ?? [fileA, fileB]
    s.resolve(
      ReadPullRequestFiles,
      PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
        output: filesOutput(files, options.filesHead ?? shown.headSha, options.truncatedFiles ?? false),
      }),
    )
    yield* settleTones(s, files)

    return s
  })

type Scene = Effect.Success<ReturnType<typeof openFiles>>

const ReadArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  readSeq: Schema.Int,
  afterWrite: Schema.Int,
})

const WriteArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  path: Schema.NonEmptyString,
  viewed: Schema.Boolean,
  expectedHeadSha: Schema.NonEmptyString,
  writeId: Schema.Int,
})

type ReadArgs = typeof ReadArgs.Type
type WriteArgs = typeof WriteArgs.Type

const readArgsOf = (s: Scene): ReadArgs => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (entry === undefined) {
    throw new Error('expected a pending viewed-files read')
  }
  return Schema.decodeUnknownSync(ReadArgs)(entry.command.args)
}

const pendingViewedReads = (s: Scene): ReadonlyArray<ReadArgs> =>
  s.current.pending
    .filter(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
    .map(each => Schema.decodeUnknownSync(ReadArgs)(each.command.args))

const writeArgsOf = (s: Scene, path: string): WriteArgs => {
  const entry = s.current.pending.find(each => {
    if (each.command.name !== 'pr-cockpit/WritePullRequestFileViewed') {
      return false
    }
    return Schema.decodeUnknownSync(WriteArgs)(each.command.args).path === path
  })
  if (entry === undefined) {
    throw new Error(`expected a pending viewed-files write for ${path}`)
  }
  return Schema.decodeUnknownSync(WriteArgs)(entry.command.args)
}

const answerRead = (
  s: Scene,
  states: Readonly<Record<string, ViewedFileState>>,
  options: { readonly headSha?: string; readonly truncated?: boolean; readonly args?: ReadArgs; readonly fetchedAt?: DateTime.Utc } = {},
) => {
  const args = options.args ?? readArgsOf(s)
  return s.resolve(
    ReadPullRequestViewedFiles.make(args),
    gotViewedFilesMessage(
      ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: args.pullRequest,
        readSeq: args.readSeq,
        afterWrite: args.afterWrite,
        output: { _tag: 'Found', viewedFiles: marks(states, options), fetchedAt: options.fetchedAt ?? fetchedAt },
      }),
    ),
  )
}

const answerReadOutput = (s: Scene, output: Exclude<PullRequestViewedFilesOutput, { readonly _tag: 'Found' }>, options: { readonly args?: ReadArgs } = {}) => {
  const args = options.args ?? readArgsOf(s)
  return s.resolve(
    ReadPullRequestViewedFiles.make(args),
    gotViewedFilesMessage(
      ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: args.pullRequest,
        readSeq: args.readSeq,
        afterWrite: args.afterWrite,
        output,
      }),
    ),
  )
}

const answerReadFailure = (s: Scene, message: string, options: { readonly args?: ReadArgs } = {}) => {
  const args = options.args ?? readArgsOf(s)
  return s.resolve(
    ReadPullRequestViewedFiles.make(args),
    gotViewedFilesMessage(
      ViewedFilesMessage.FailedReadViewedFiles({
        pullRequest: args.pullRequest,
        readSeq: args.readSeq,
        afterWrite: args.afterWrite,
        message,
      }),
    ),
  )
}

const pressToggle = (s: Scene, path: string) => {
  s.click(toggle(path))
  s.resolve(...focused)
  return writeArgsOf(s, path)
}

const answerWrite = (s: Scene, path: string, output: PullRequestFileViewedOutput) => {
  const args = writeArgsOf(s, path)
  const write: PullRequestFileViewedWrite = { path: args.path, viewed: args.viewed, expectedHeadSha: args.expectedHeadSha }
  return s.resolve(
    WritePullRequestFileViewed.make(args),
    gotViewedFilesMessage(
      ViewedFilesMessage.SucceededWriteFile({
        pullRequest: args.pullRequest,
        write,
        writeId: args.writeId,
        output,
      }),
    ),
  )
}

const failWrite = (s: Scene, path: string, message: string) => {
  const args = writeArgsOf(s, path)
  const write: PullRequestFileViewedWrite = { path: args.path, viewed: args.viewed, expectedHeadSha: args.expectedHeadSha }
  return s.resolve(
    WritePullRequestFileViewed.make(args),
    gotViewedFilesMessage(
      ViewedFilesMessage.FailedWriteFile({
        pullRequest: args.pullRequest,
        write,
        writeId: args.writeId,
        message,
      }),
    ),
  )
}

const guardKey = (commit = FIXTURE_HEAD_SHA) => Subscription.keyOf(QUICK_APPROVAL_GUARD_SUBSCRIPTION, [pullRequestTargetKey(target), commit])

const settleAcceptedReview = (s: Scene, files: ReadonlyArray<PullRequestFile>) =>
  Effect.gen(function* () {
    settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt(FIXTURE_HEAD_SHA) })
    s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput(files) }))
    yield* settleTones(s, files)
  })

describe('Pull request panel: files marked as viewed', () => {
  it.effect('reads the marks only when Files changed opens, and claims nothing before the answer', () =>
    Effect.gen(function* () {
      const s = yield* summaryScene()
      s.expectNone()
      s.click(button(/^Files changed/u)).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 1, afterWrite: 0 }))
      settleActivityRead(s)
      const files = [fileA, fileB]
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput(files) }))
      yield* settleTones(s, files)

      expect(readArgsOf(s)).toEqual({ pullRequest: target, readSeq: 1, afterWrite: 0 })
      s.expect(viewedCount).toBeAbsent()
      s.expect(toggle('src/a.ts')).toBeAbsent()
      s.expect(Locator.attr('data-pr-viewed-changed')).toBeAbsent()
      s.expect(inFile('src/a.ts', Locator.attr('data-diff-patch'))).toExist()

      answerRead(s, { 'src/a.ts': 'viewed' })
      s.expect(viewedCount).toHaveText('1 of 2 files viewed')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      s.expect(toggle('src/b.ts')).toHaveAttribute('aria-pressed', 'false')
    }),
  )

  it.effect('counts viewed files, leaves changed-since-viewed unmarked and uncounted, and folds viewed files on the first read unless folded by hand', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA, fileB, largeFile] })
      const largeHead = inFile('src/large.ts', Locator.attr('aria-expanded'))
      s.expect(largeHead).toHaveAttribute('aria-expanded', 'false')
      s.click(largeHead)
      s.expect(largeHead).toHaveAttribute('aria-expanded', 'true')

      answerRead(s, { 'src/a.ts': 'viewed', 'src/b.ts': 'changed-since-viewed', 'src/large.ts': 'viewed' })

      s.expect(viewedCount).toHaveText('2 of 3 files viewed')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      s.expect(inFile('src/a.ts', Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      s.expect(inFile('src/a.ts', Locator.attr('data-diff-patch'))).toBeAbsent()
      s.expect(toggle('src/large.ts')).toHaveAttribute('aria-pressed', 'true')
      s.expect(largeHead).toHaveAttribute('aria-expanded', 'true')
      s.expect(toggle('src/b.ts')).toHaveAttribute('aria-pressed', 'false')
      s.expect(inFile('src/b.ts', Locator.attr('data-pr-viewed-changed'))).toHaveText('Changed since you viewed it')
      s.expect(inFile('src/b.ts', Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'true')
    }),
  )

  it.effect('marks a file only when Done comes back, shows busy, folds on marking, opens on unmarking and keeps focus on the toggle', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      const head = inFile('src/a.ts', Locator.attr('aria-expanded'))
      s.expect(viewedCount).toHaveText('0 of 1 files viewed')
      s.expect(head).toHaveAttribute('aria-expanded', 'true')
      s.expect(inFile('src/a.ts', Locator.attr('data-diff-patch'))).toExist()

      const mark = pressToggle(s, 'src/a.ts')
      expect(mark).toMatchObject({ path: 'src/a.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-busy', 'true')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-disabled', 'true')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')
      s.expect(toggle('src/a.ts')).toHaveText('Saving…')
      s.expect(viewedCount).toHaveText('0 of 1 files viewed')
      s.expect(head).toHaveAttribute('aria-expanded', 'true')
      s.expect(inFile('src/a.ts', Locator.attr('data-diff-patch'))).toExist()

      answerWrite(s, 'src/a.ts', { _tag: 'Done' })
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-busy', 'false')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-disabled', 'false')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      s.expect(toggle('src/a.ts')).toHaveText('Viewed')
      s.expect(viewedCount).toHaveText('1 of 1 files viewed')
      s.expect(head).toHaveAttribute('aria-expanded', 'false')
      s.expect(inFile('src/a.ts', Locator.attr('data-diff-patch'))).toBeAbsent()

      const unmark = pressToggle(s, 'src/a.ts')
      expect(unmark).toMatchObject({ path: 'src/a.ts', viewed: false, expectedHeadSha: FIXTURE_HEAD_SHA })
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-busy', 'true')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      s.expect(viewedCount).toHaveText('1 of 1 files viewed')
      s.expect(head).toHaveAttribute('aria-expanded', 'false')

      answerWrite(s, 'src/a.ts', { _tag: 'Done' })
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-busy', 'false')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')
      s.expect(viewedCount).toHaveText('0 of 1 files viewed')
      s.expect(head).toHaveAttribute('aria-expanded', 'true')
      s.expect(inFile('src/a.ts', Locator.attr('data-diff-patch'))).toExist()
    }),
  )

  it.effect('writes two files pressed one right after the other, and settles their answers in either order', () =>
    Effect.gen(function* () {
      for (const order of [
        ['src/a.ts', 'src/b.ts'],
        ['src/b.ts', 'src/a.ts'],
      ] as const) {
        const s = yield* openFiles({ files: [fileA, fileB] })
        answerRead(s, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' })

        const first = pressToggle(s, 'src/a.ts')
        const second = pressToggle(s, 'src/b.ts')
        expect(first).toMatchObject({ path: 'src/a.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA })
        expect(second).toMatchObject({ path: 'src/b.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA })
        expect(
          s.current.pending
            .filter(entry => entry.command.name === 'pr-cockpit/WritePullRequestFileViewed')
            .map(entry => Schema.decodeUnknownSync(WriteArgs)(entry.command.args).path),
        ).toEqual(['src/a.ts', 'src/b.ts'])

        for (const path of order) {
          answerWrite(s, path, { _tag: 'Done' })
        }

        s.expect(viewedCount).toHaveText('2 of 2 files viewed')
        s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
        s.expect(toggle('src/b.ts')).toHaveAttribute('aria-pressed', 'true')
        s.expect(inFile('src/a.ts', Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
        s.expect(inFile('src/b.ts', Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
      }
    }),
  )

  it.effect('does nothing on a second press on a busy file', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      pressToggle(s, 'src/a.ts')
      expect(s.current.pending.map(entry => entry.command.name)).toEqual(['pr-cockpit/WritePullRequestFileViewed'])

      s.click(toggle('src/a.ts'))
      expect(s.current.pending.map(entry => entry.command.name)).toEqual(['pr-cockpit/WritePullRequestFileViewed'])

      answerWrite(s, 'src/a.ts', { _tag: 'Done' })
      s.expect(viewedCount).toHaveText('1 of 1 files viewed')
    }),
  )

  it.effect('keeps each refusal and failure off the mark, shows its reason on the file even folded, and clears it at the next press', () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<{
        readonly name: string
        readonly output?: PullRequestFileViewedOutput
        readonly failed?: string
        readonly message: RegExp
      }> = [
        {
          name: 'HeadMoved',
          output: { _tag: 'HeadMoved', headSha: pushedHead },
          message: /New commits were pushed since you read this file/u,
        },
        {
          name: 'NotPermitted',
          output: { _tag: 'NotPermitted', message: 'Your permissions do not let you mark it.' },
          message: /Your permissions do not let you mark it/u,
        },
        { name: 'Blocked', output: { _tag: 'Blocked', message: 'GitHub blocked the write.' }, message: /GitHub blocked the write/u },
        {
          name: 'ForgeRequestFailed',
          output: { _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' },
          message: /GitHub could not be read: answered 502/u,
        },
      ]

      for (const each of cases) {
        const s = yield* openFiles({ files: [fileA] })
        answerRead(s, { 'src/a.ts': 'unviewed' })
        const head = inFile('src/a.ts', Locator.attr('aria-expanded'))
        s.click(head)
        s.expect(head).toHaveAttribute('aria-expanded', 'false')

        pressToggle(s, 'src/a.ts')
        if (each.failed !== undefined) {
          failWrite(s, 'src/a.ts', each.failed)
        } else {
          answerWrite(s, 'src/a.ts', each.output!)
        }

        s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toHaveAttribute('role', 'alert')
        s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toHaveText(each.message)
        s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')
        s.expect(viewedCount).toHaveText('0 of 1 files viewed')
        s.expect(head).toHaveAttribute('aria-expanded', 'false')

        if (each.name === 'HeadMoved') {
          s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()
          s.expect(button('Load new commits')).toExist()
        }
        if (each.name === 'NotPermitted') {
          pressToggle(s, 'src/a.ts')
          s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toBeAbsent()
          answerWrite(s, 'src/a.ts', { _tag: 'Done' })
          s.expect(viewedCount).toHaveText('1 of 1 files viewed')
        }
      }
    }),
  )

  it.effect('when GitHub did not confirm, says so and reads the marks again, and the toggle shows what that read says', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      pressToggle(s, 'src/a.ts')
      answerWrite(s, 'src/a.ts', {
        _tag: 'Unconfirmed',
        message: 'GitHub did not answer the request to mark src/a.ts as viewed within 30 seconds; the change may have happened.',
      })

      s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toHaveAttribute('role', 'alert')
      s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toHaveText(/GitHub did not confirm the change/u)
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')
      s.expect(viewedCount).toHaveText('0 of 1 files viewed')
      expect(readArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 2 })

      answerRead(s, { 'src/a.ts': 'viewed' })
      s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toBeAbsent()
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      s.expect(viewedCount).toHaveText('1 of 1 files viewed')
    }),
  )

  it.effect('on HeadMoved loads new commits and reads the marks again, then shows the file changed since it was viewed', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      pressToggle(s, 'src/a.ts')
      answerWrite(s, 'src/a.ts', { _tag: 'HeadMoved', headSha: pushedHead })
      s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toHaveText(/New commits were pushed since you read this file/u)
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()

      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: activityAt(pushedHead) })
      const pushedFiles = [fileA]
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput(pushedFiles, pushedHead) }))
      yield* settleTones(s, pushedFiles)

      expect(readArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 2 })
      answerRead(s, { 'src/a.ts': 'changed-since-viewed' }, { headSha: pushedHead })

      s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-changed'))).toHaveText('Changed since you viewed it')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')
      s.expect(viewedCount).toHaveText('0 of 1 files viewed')
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toBeAbsent()
      s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toBeAbsent()
    }),
  )

  it.effect('drops a read started before a press when it answers after it, and reads again after the write', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt(FIXTURE_HEAD_SHA) })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([fileA]) }))
      yield* settleTones(s, [fileA])
      const stale = readArgsOf(s)
      expect(stale).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 0 })

      pressToggle(s, 'src/a.ts')
      answerRead(s, { 'src/a.ts': 'unviewed' }, { args: stale })
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')
      s.expect(viewedCount).toHaveText('0 of 1 files viewed')

      answerWrite(s, 'src/a.ts', { _tag: 'Done' })
      s.expect(viewedCount).toHaveText('1 of 1 files viewed')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      expect(readArgsOf(s)).toEqual({ pullRequest: target, readSeq: 3, afterWrite: 2 })

      answerRead(s, { 'src/a.ts': 'viewed' })
      s.expect(viewedCount).toHaveText('1 of 1 files viewed')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('does not show marks from another head as viewed for the diff on screen, and leaves the new-commits notice to say why', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: activityAt(pushedHead) })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([fileA], pushedHead) }))
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()

      answerRead(s, { 'src/a.ts': 'viewed' }, { headSha: pushedHead })
      s.expect(toggle('src/a.ts')).toBeAbsent()
      s.expect(viewedCount).toBeAbsent()
      s.expect(inFile('src/a.ts', Locator.attr('data-diff-patch'))).toExist()
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()
      s.expect(button('Load new commits')).toExist()
    }),
  )

  it.effect('says GitHub marks were only read for part of the files, leaves a file without a state unknown and counts only known files', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA, fileB, makePullRequestFile({ path: 'src/c.ts' })] })
      answerRead(s, { 'src/a.ts': 'viewed', 'src/b.ts': 'unviewed' }, { truncated: true })

      s.expect(Locator.attr('data-pr-viewed-truncated')).toHaveText(/only read for part of the files/u)
      s.expect(viewedCount).toHaveText('1 of 2 files viewed')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      s.expect(toggle('src/b.ts')).toHaveAttribute('aria-pressed', 'false')
      s.expect(toggle('src/c.ts')).toBeAbsent()
      s.expect(inFile('src/c.ts', Locator.attr('aria-expanded'))).toExist()
    }),
  )

  it.effect('keeps the files usable when reading the marks fails, offers Try again, and keeps marks already read when a new read fails', () =>
    Effect.gen(function* () {
      const failed = yield* openFiles({ files: [fileA] })
      answerReadFailure(failed, 'GitHub did not answer')
      failed.expect(readProblem).toHaveText(/The marks could not be read: GitHub did not answer/u)
      failed.expect(Locator.inside(readProblem, button('Try again'))).toExist()
      failed.expect(viewedCount).toBeAbsent()
      failed.expect(toggle('src/a.ts')).toBeAbsent()
      const failedHead = inFile('src/a.ts', Locator.attr('aria-expanded'))
      failed.click(failedHead)
      failed.expect(failedHead).toHaveAttribute('aria-expanded', 'false')
      failed.click(failedHead)
      failed.expect(failedHead).toHaveAttribute('aria-expanded', 'true')

      failed.click(button('Try again')).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }))
      answerRead(failed, { 'src/a.ts': 'viewed' })
      failed.expect(readProblem).toBeAbsent()
      failed.expect(viewedCount).toHaveText('1 of 1 files viewed')
      failed.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')

      const kept = yield* openFiles({ files: [fileA] })
      answerRead(kept, { 'src/a.ts': 'viewed' })
      kept.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      kept.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(kept, { detail: makeFoundDetailPage(detail), activity: activityAt(FIXTURE_HEAD_SHA) })
      kept.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([fileA]) }))
      yield* settleTones(kept, [fileA])
      answerReadOutput(kept, { _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' })
      kept.expect(readProblem).toHaveText(/could not be read again: GitHub could not be read: answered 502/u)
      kept.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      kept.expect(viewedCount).toHaveText('1 of 1 files viewed')

      kept.click(button('Try again')).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 3, afterWrite: 0 }))
      answerRead(kept, { 'src/a.ts': 'unviewed' })
      kept.expect(readProblem).toBeAbsent()
      kept.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')
      kept.expect(viewedCount).toHaveText('0 of 1 files viewed')
    }),
  )

  it.effect('hides every toggle, count and message on one commit, and brings them back when returning to all changes', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA, fileB] })
      answerRead(s, { 'src/a.ts': 'viewed', 'src/b.ts': 'unviewed' })
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      s.expect(viewedCount).toHaveText('1 of 2 files viewed')

      const commit = makePullRequestCommit({ sha: otherSha, message: 'Earlier commit', author: 'ada' })
      const chooser = Locator.attr('data-pr-commit-chooser')
      s.click(chooser).expectHas(ReadPullRequestCommits.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommits({
            pullRequest: target,
            output: { _tag: 'Found', commits: { headSha: FIXTURE_HEAD_SHA, commits: [commit], truncated: false }, fetchedAt },
          }),
        }),
      ).expectMount(MoveFocusWithArrows({}))

      s.click(Locator.attr('data-pr-commit', otherSha)).expectHas(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: otherSha }))
      s.resolve(
        ReadPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommitFiles({
            pullRequest: target,
            sha: otherSha,
            output: {
              _tag: 'Found',
              commitFiles: {
                sha: otherSha,
                parentSha: FIXTURE_HEAD_SHA,
                isMerge: false,
                files: [makePullRequestFile({ path: 'src/a.ts', patch: null, additions: 0, deletions: 0 })],
                truncated: false,
              },
              fetchedAt,
            },
          }),
        }),
      )

      s.expect(inFile('src/a.ts', Locator.attr('aria-expanded'))).toExist()
      s.expect(toggle('src/a.ts')).toBeAbsent()
      s.expect(viewedCount).toBeAbsent()
      s.expect(readProblem).toBeAbsent()
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')).toBe(false)

      s.click(button('All changes')).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }))
      s.expect(viewedCount).toHaveText('1 of 2 files viewed')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')

      answerRead(s, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' })
      s.expect(viewedCount).toHaveText('0 of 2 files viewed')
      s.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')
    }),
  )

  it.effect('repeated Enter sends one write, also when the answer comes while the key is still held; Tab is not cancelled', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      const control = toggle('src/a.ts')
      s.expect(control).toHaveAttribute('type', 'button')
      s.expect(control).toHaveAttribute('aria-pressed', 'false')
      s.expect(inFile('src/a.ts', Locator.tag('button'))).toExist()

      s.keydown(control, 'Tab').expectIgnored()
      expect(s.current.defaultPrevented).toBe(false)
      s.keydown(control, 'Enter').expectIgnored()
      expect(s.current.defaultPrevented).toBe(false)
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestFileViewed')).toBe(false)
      s.click(control)
      s.resolve(...focused)
      expect(writeArgsOf(s, 'src/a.ts')).toMatchObject({ path: 'src/a.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA })
      answerWrite(s, 'src/a.ts', { _tag: 'Done' })
      s.expect(control).toHaveAttribute('aria-pressed', 'true')

      s.keydown(control, 'Enter', { repeat: true }).expectDefaultPrevented(true)
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestFileViewed')).toBe(false)
      s.expect(control).toHaveAttribute('aria-pressed', 'true')

      s.keydown(control, ' ').expectIgnored()
      expect(s.current.defaultPrevented).toBe(false)
      s.click(control)
      s.resolve(...focused)
      expect(writeArgsOf(s, 'src/a.ts')).toMatchObject({ path: 'src/a.ts', viewed: false, expectedHeadSha: FIXTURE_HEAD_SHA })
      answerWrite(s, 'src/a.ts', { _tag: 'Done' })
      s.expect(control).toHaveAttribute('aria-pressed', 'false')
    }),
  )

  it.effect('quick approval and Submit review go to the head of the diff on screen after the file was marked', () =>
    Effect.gen(function* () {
      const quick = yield* openFiles({ files: [fileA] })
      answerRead(quick, { 'src/a.ts': 'unviewed' })
      pressToggle(quick, 'src/a.ts')
      answerWrite(quick, 'src/a.ts', { _tag: 'Done' })

      quick.click(button('Approve')).expectNone()
      quick.expect(button('Confirm approve?')).toExist()
      quick.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      quick.click(button('Confirm approve?'))
      const approval = quick.current.pending.find(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')
      expect(approval?.command.args).toEqual({
        pullRequest: target,
        write: { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA },
      })
      const write = { _tag: 'SubmitReview' as const, verdict: 'approve' as const, body: '', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA }
      quick
        .resolve(WritePullRequestReview, reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })))
        .resolve(...quickFocused)
      yield* settleAcceptedReview(quick, [fileA])

      const submit = yield* openFiles({ files: [fileA] })
      answerRead(submit, { 'src/a.ts': 'unviewed' })
      pressToggle(submit, 'src/a.ts')
      answerWrite(submit, 'src/a.ts', { _tag: 'Done' })
      submit.click(button('Submit review'))
      submit.change(Locator.attr('value', 'approve'), { checked: true })
      submit.submit(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form')))
      const review = submit.current.pending.find(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')
      expect(review?.command.args).toEqual({
        pullRequest: target,
        write: { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: FIXTURE_HEAD_SHA },
      })
      submit.resolve(WritePullRequestReview, reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })))
      if (submit.current.pending.some(entry => entry.command.name === '@effect/ui/html/HtmlCommand/Focus')) {
        submit.resolve(...focused)
      }
      if (submit.current.pending.some(entry => entry.command.name === 'pr-cockpit/FocusQuickApprovalIfFree')) {
        submit.resolve(...quickFocused)
      }
      yield* settleAcceptedReview(submit, [fileA])
    }),
  )

  it.effect('shows the new-commits notice when the marks read after Unconfirmed first names another head', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      pressToggle(s, 'src/a.ts')
      answerWrite(s, 'src/a.ts', {
        _tag: 'Unconfirmed',
        message: 'GitHub did not answer the request to mark src/a.ts as viewed within 30 seconds; the change may have happened.',
      })
      expect(readArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 2 })

      answerRead(s, { 'src/a.ts': 'viewed' }, { headSha: pushedHead })
      s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toHaveText(/GitHub did not confirm the change/u)
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()
      s.expect(inFiles(button('Load new commits'))).toExist()
      s.expect(toggle('src/a.ts')).toBeAbsent()
      s.expect(viewedCount).toBeAbsent()
    }),
  )

  it.effect('shows the new-commits notice when the marks read first names another head after returning from one commit', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      const commit = makePullRequestCommit({ sha: otherSha, message: 'Earlier commit', author: 'ada' })
      s.click(Locator.attr('data-pr-commit-chooser')).expectHas(ReadPullRequestCommits.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommits({
            pullRequest: target,
            output: { _tag: 'Found', commits: { headSha: FIXTURE_HEAD_SHA, commits: [commit], truncated: false }, fetchedAt },
          }),
        }),
      ).expectMount(MoveFocusWithArrows({}))
      s.click(Locator.attr('data-pr-commit', otherSha)).expectHas(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: otherSha }))
      s.resolve(
        ReadPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommitFiles({
            pullRequest: target,
            sha: otherSha,
            output: {
              _tag: 'Found',
              commitFiles: {
                sha: otherSha,
                parentSha: FIXTURE_HEAD_SHA,
                isMerge: false,
                files: [makePullRequestFile({ path: 'src/a.ts', patch: null, additions: 0, deletions: 0 })],
                truncated: false,
              },
              fetchedAt,
            },
          }),
        }),
      )

      s.click(button('All changes')).expectHas(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }))
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toBeAbsent()
      answerRead(s, { 'src/a.ts': 'viewed' }, { headSha: pushedHead })
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()
      s.expect(inFiles(button('Load new commits'))).toExist()
      s.expect(toggle('src/a.ts')).toBeAbsent()
      s.expect(viewedCount).toBeAbsent()
    }),
  )

  it.effect('cancels a quick approval confirmation on head A when the marks answer names head B, and requires a new confirmation', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      s.click(button('Approve'))
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.expect(button('Confirm approve?')).toExist()
      s.expect(button('Confirm approve?')).toHaveAttribute('aria-disabled', 'false')

      answerRead(s, { 'src/a.ts': 'viewed' }, { headSha: pushedHead })
      s.expect(button('Confirm approve?')).toBeAbsent()
      s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'true')
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)

      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail, PAGE_RECEIVED_AT + 2000) }),
      )
      s.expect(button('Confirm approve?')).toBeAbsent()
      s.expect(button('Approve')).toExist()
      s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
      s.click(button('Approve')).expectNone()
      s.expect(button('Confirm approve?')).toExist()
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
    }),
  )

  it.effect('does not let an older marks answer move the newest head back', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' }, { headSha: pushedHead, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT + 2000) })
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()
      s.expect(inFiles(button('Load new commits'))).toExist()

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detail, PAGE_RECEIVED_AT + 1000),
        activity: activityAt(FIXTURE_HEAD_SHA),
      })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([fileA], FIXTURE_HEAD_SHA) }))
      yield* settleTones(s, [fileA])
      expect(readArgsOf(s)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 0 })
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()

      answerRead(s, { 'src/a.ts': 'viewed' }, { headSha: FIXTURE_HEAD_SHA, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT - 1000) })
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()
      s.expect(inFiles(button('Load new commits'))).toExist()
      s.expect(viewedCount).toHaveText('1 of 1 files viewed')
    }),
  )

  it.effect('shows no false alert, right count and can mark a file named constructor', () =>
    Effect.gen(function* () {
      const named = makePullRequestFile({ path: 'constructor' })
      const s = yield* openFiles({ files: [named] })
      answerRead(s, {})
      s.expect(Locator.attr('data-pr-viewed-problem', 'constructor')).toBeAbsent()
      s.expect(Locator.attr('data-pr-viewed-changed')).toBeAbsent()
      s.expect(viewedCount).toHaveText('0 of 1 files viewed')
      s.expect(toggle('constructor')).toHaveAttribute('aria-pressed', 'false')

      pressToggle(s, 'constructor')
      s.expect(toggle('constructor')).toHaveAttribute('aria-busy', 'true')
      answerWrite(s, 'constructor', { _tag: 'Done' })
      s.expect(Locator.attr('data-pr-viewed-problem', 'constructor')).toBeAbsent()
      s.expect(viewedCount).toHaveText('1 of 1 files viewed')
      s.expect(toggle('constructor')).toHaveAttribute('aria-pressed', 'true')
      s.expect(inFile('constructor', Locator.attr('aria-expanded'))).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('reads the marks of the head on screen once after files and marks answer for different heads, in either order', () =>
    Effect.gen(function* () {
      const filesFirst = yield* summaryScene({ detail: pushedDetail })
      filesFirst.click(button(/^Files changed/u))
      settleActivityRead(filesFirst, activityAt(pushedHead))
      filesFirst.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([fileA], pushedHead) }))
      yield* settleTones(filesFirst, [fileA])
      expect(pendingViewedReads(filesFirst)).toEqual([{ pullRequest: target, readSeq: 1, afterWrite: 0 }])
      answerRead(filesFirst, { 'src/a.ts': 'unviewed' }, { headSha: FIXTURE_HEAD_SHA, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT - 1000) })
      expect(pendingViewedReads(filesFirst)).toEqual([{ pullRequest: target, readSeq: 2, afterWrite: 0 }])
      answerRead(filesFirst, { 'src/a.ts': 'viewed' }, { headSha: pushedHead })
      expect(pendingViewedReads(filesFirst)).toEqual([])
      filesFirst.expect(viewedCount).toHaveText('1 of 1 files viewed')
      filesFirst.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      filesFirst.expect(inFiles(Locator.attr('data-pr-new-commits'))).toBeAbsent()

      const marksFirst = yield* summaryScene({ detail: pushedDetail })
      marksFirst.click(button(/^Files changed/u))
      settleActivityRead(marksFirst, activityAt(pushedHead))
      answerRead(marksFirst, { 'src/a.ts': 'unviewed' }, { headSha: FIXTURE_HEAD_SHA })
      expect(pendingViewedReads(marksFirst)).toEqual([])
      marksFirst.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([fileA], pushedHead) }))
      yield* settleTones(marksFirst, [fileA])
      expect(pendingViewedReads(marksFirst)).toEqual([{ pullRequest: target, readSeq: 2, afterWrite: 0 }])
      answerRead(marksFirst, { 'src/a.ts': 'viewed' }, { headSha: pushedHead })
      expect(pendingViewedReads(marksFirst)).toEqual([])
      marksFirst.expect(viewedCount).toHaveText('1 of 1 files viewed')
      marksFirst.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      marksFirst.expect(inFiles(Locator.attr('data-pr-new-commits'))).toBeAbsent()
    }),
  )

  it.effect('reads the marks once more for a stale answer and stops after one extra read for the head on screen', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ detail: pushedDetail, files: [fileA], filesHead: pushedHead })
      answerRead(s, { 'src/a.ts': 'unviewed' }, { headSha: FIXTURE_HEAD_SHA, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT - 1000) })
      expect(pendingViewedReads(s)).toEqual([{ pullRequest: target, readSeq: 2, afterWrite: 0 }])
      answerRead(s, { 'src/a.ts': 'viewed' }, { headSha: FIXTURE_HEAD_SHA, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT - 1000) })
      expect(pendingViewedReads(s)).toEqual([])
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toBeAbsent()
      s.expect(toggle('src/a.ts')).toBeAbsent()
      s.expect(viewedCount).toBeAbsent()
    }),
  )

  it.effect('makes one marks read on a normal opening, whichever answer comes first, when both name the head on screen', () =>
    Effect.gen(function* () {
      const filesFirst = yield* openFiles({ files: [fileA] })
      expect(pendingViewedReads(filesFirst)).toEqual([{ pullRequest: target, readSeq: 1, afterWrite: 0 }])
      answerRead(filesFirst, { 'src/a.ts': 'viewed' })
      expect(pendingViewedReads(filesFirst)).toEqual([])
      filesFirst.expect(viewedCount).toHaveText('1 of 1 files viewed')

      const marksFirst = yield* summaryScene()
      marksFirst.click(button(/^Files changed/u))
      settleActivityRead(marksFirst)
      answerRead(marksFirst, { 'src/a.ts': 'viewed' })
      marksFirst.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([fileA], FIXTURE_HEAD_SHA) }))
      yield* settleTones(marksFirst, [fileA])
      expect(pendingViewedReads(marksFirst)).toEqual([])
      marksFirst.expect(viewedCount).toHaveText('1 of 1 files viewed')
      marksFirst.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('treats a failed write call as Unconfirmed and clears the reason only when the read shows the mark was taken', () =>
    Effect.gen(function* () {
      const taken = yield* openFiles({ files: [fileA] })
      answerRead(taken, { 'src/a.ts': 'unviewed' })
      pressToggle(taken, 'src/a.ts')
      failWrite(taken, 'src/a.ts', 'Lost the connection to NOTREcode')
      const problem = inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))
      taken.expect(problem).toHaveAttribute('role', 'alert')
      taken.expect(problem).toHaveAttribute('data-pr-viewed-write', 'Unconfirmed')
      taken.expect(problem).toHaveText(/GitHub did not confirm the change\. Lost the connection to NOTREcode/u)
      expect(readArgsOf(taken)).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 2 })
      answerRead(taken, { 'src/a.ts': 'viewed' })
      taken.expect(problem).toBeAbsent()
      taken.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      taken.expect(viewedCount).toHaveText('1 of 1 files viewed')

      const kept = yield* openFiles({ files: [fileA] })
      answerRead(kept, { 'src/a.ts': 'unviewed' })
      pressToggle(kept, 'src/a.ts')
      failWrite(kept, 'src/a.ts', 'Lost the connection to NOTREcode')
      answerRead(kept, { 'src/a.ts': 'unviewed' })
      kept.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toHaveAttribute('data-pr-viewed-write', 'Unconfirmed')
      kept.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toHaveText(/GitHub did not confirm the change/u)
      kept.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'false')
      pressToggle(kept, 'src/a.ts')
      kept.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toBeAbsent()
      answerWrite(kept, 'src/a.ts', { _tag: 'Done' })
      kept.expect(toggle('src/a.ts')).toHaveAttribute('aria-pressed', 'true')
      kept.expect(viewedCount).toHaveText('1 of 1 files viewed')
    }),
  )

  it.effect('ignores a late HeadMoved after a load for another or the loaded head, without a notice, message or quick approval block', () =>
    Effect.gen(function* () {
      for (const refusedHead of ['c0ffee0000000000000000000000000000000000', pushedHead]) {
        const s = yield* openFiles({ files: [fileA] })
        answerRead(s, { 'src/a.ts': 'unviewed' })
        const write = pressToggle(s, 'src/a.ts')
        s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
        )
        s.click(inFiles(button('Load new commits'))).expectHas(RefreshPullRequest.make({ pullRequest: target }))
        s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
        settleDetailReads(s, {
          detail: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000),
          activity: activityAt(pushedHead),
        })
        s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([fileA], pushedHead) }))
        yield* settleTones(s, [fileA])
        expect(pendingViewedReads(s)).toEqual([])
        s.resolve(
          WritePullRequestFileViewed.make(write),
          gotViewedFilesMessage(
            ViewedFilesMessage.SucceededWriteFile({
              pullRequest: write.pullRequest,
              write: { path: write.path, viewed: write.viewed, expectedHeadSha: write.expectedHeadSha },
              writeId: write.writeId,
              output: { _tag: 'HeadMoved', headSha: refusedHead },
            }),
          ),
        )
        expect(pendingViewedReads(s)).toEqual([{ pullRequest: target, readSeq: 2, afterWrite: 2 }])
        s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toBeAbsent()
        s.expect(inFile('src/a.ts', Locator.attr('data-pr-viewed-problem', 'src/a.ts'))).toBeAbsent()
        s.expect(button('Approve')).toExist()
        s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'false')
        s.expect(button('Confirm approve?')).toBeAbsent()
        answerRead(s, { 'src/a.ts': 'unviewed' }, { headSha: pushedHead })
      }
    }),
  )

  it.effect('keeps the new-commits notice when a late read of the old head follows HeadMoved', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      pressToggle(s, 'src/a.ts')
      answerWrite(s, 'src/a.ts', { _tag: 'HeadMoved', headSha: pushedHead })
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()
      s.expect(inFiles(button('Load new commits'))).toExist()

      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail, PAGE_RECEIVED_AT + 2000) }),
      )
      s.expect(inFiles(Locator.attr('data-pr-new-commits'))).toExist()
      s.expect(inFiles(button('Load new commits'))).toExist()
    }),
  )

  it.effect('clears an armed approval for head A when a mark is refused with head B, sending nothing and asking for a new confirmation', () =>
    Effect.gen(function* () {
      const s = yield* openFiles({ files: [fileA] })
      answerRead(s, { 'src/a.ts': 'unviewed' })
      s.click(button('Approve'))
      s.subscription(guardKey(), reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: FIXTURE_HEAD_SHA })))
      s.expect(button('Confirm approve?')).toHaveAttribute('aria-disabled', 'false')
      pressToggle(s, 'src/a.ts')
      answerWrite(s, 'src/a.ts', { _tag: 'HeadMoved', headSha: pushedHead })
      s.expect(button('Confirm approve?')).toBeAbsent()
      s.expect(button('Approve')).toHaveAttribute('aria-disabled', 'true')
      s.click(button('Approve'))
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      s.expect(button('Confirm approve?')).toBeAbsent()
    }),
  )
})
