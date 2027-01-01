import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Schema } from 'effect'
import type { PullRequestCommitFilesOutput, PullRequestCommitsOutput } from '../../../src/contracts/pull-request-commits-contract.ts'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import { PullRequestShownDiff } from '../../../src/contracts/pull-request-shown-diff.ts'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import { RepositoryFilePath } from '../../../src/domain/pull-request-files.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import { PullRequestReviewWrite } from '../../../src/domain/pull-request-review.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import {
  HighlightPullRequestCommitFiles,
  ReadMorePullRequestCommitFiles,
  ReadPullRequestCommitFiles,
  ReadPullRequestCommits,
} from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import type { ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { HighlightLoadedDiff, ReadPullRequestFileDiff } from '../../../src/ui/pull-request-detail/loaded-diff-commands.ts'
import { DiffSpotUnderRef, diffSpotUnderKeyOf, FileHeadRef } from '../../../src/ui/pull-request-detail/diff-focus-refs.ts'
import { HighlightPatchText, ReadPullRequestFileText } from '../../../src/ui/pull-request-detail/patch-expansion-commands.ts'
import { PatchExpansionMessage } from '../../../src/ui/pull-request-detail/patch-expansion-message.ts'
import type { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import { LoadedDiffMessage } from '../../../src/ui/pull-request-detail/loaded-diff-message.ts'
import { highlightToneSources, ToneSource, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import {
  HighlightMorePullRequestFiles,
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadMorePullRequestFiles,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import {
  gotLoadedDiffMessage,
  gotPatchExpansionMessage,
  gotViewedFilesMessage,
  PullRequestDetailPanelMessage,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const anchorAt = (line: number) => ({ path: 'src/big.ts', start: null, end: { side: 'new' as const, line } })
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'

const detail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: FIXTURE_HEAD_SHA,
  changeSize: { additions: 1, deletions: 1, changedFiles: 1 },
})
const pushedDetail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: pushedHead,
  changeSize: { additions: 1, deletions: 1, changedFiles: 1 },
})

const patch = ['@@ -1,2 +1,2 @@ export const queue', ' const a = 1', '-const b = 2', '+const b = 3'].join('\n')

const bigPatch = (count: number) =>
  [
    `@@ -1,${count - 1} +1,${count} @@`,
    ...Array.from({ length: count - 1 }, (_, index) => ` const line${index + 1} = ${index + 1}`),
    '+const extra = true',
  ].join('\n')

const activityAt = (sha = FIXTURE_HEAD_SHA): PullRequestActivity => makePullRequestActivity({ headSha: sha })

const foundFiles = (files: ReadonlyArray<PullRequestFile>, headSha = FIXTURE_HEAD_SHA, truncated = false): PullRequestFilesOutput => ({
  _tag: 'Found',
  files: { files, headSha, truncated },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})

const summaryScene = (options: { readonly drafts?: ReviewDrafts; readonly activity?: PullRequestActivity; readonly diffSettings?: DiffSettings } = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
        params: writePullRequestPanelParams(target),
        ...(options.diffSettings === undefined ? null : { diffSettings: options.diffSettings }),
      }),
    )
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(detail),
      activity: options.activity ?? activityAt(),
      ...(options.drafts === undefined ? null : { drafts: options.drafts }),
    })
  })

type SummaryScene = Effect.Success<ReturnType<typeof summaryScene>>

const settleViewed = (s: SummaryScene, headSha = FIXTURE_HEAD_SHA) =>
  s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
    ? s.resolve(
        ReadPullRequestViewedFiles,
        gotViewedFilesMessage(
          ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: target,
            readSeq: 1,
            afterWrite: 0,
            output: { _tag: 'Found', viewedFiles: { headSha, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
          }),
        ),
      )
    : s

const filesScene = (
  files: ReadonlyArray<PullRequestFile>,
  options: {
    readonly headSha?: string
    readonly drafts?: ReviewDrafts
    readonly activity?: PullRequestActivity
    readonly pendingTones?: boolean
    readonly diffSettings?: DiffSettings
    readonly truncated?: boolean
  } = {},
) =>
  Effect.gen(function* () {
    const headSha = options.headSha ?? FIXTURE_HEAD_SHA
    const s = yield* summaryScene({
      ...(options.drafts === undefined ? null : { drafts: options.drafts }),
      ...(options.activity === undefined ? null : { activity: options.activity }),
      ...(options.diffSettings === undefined ? null : { diffSettings: options.diffSettings }),
    })
    s.click(HtmlLocator.role('button', { name: /^Files changed/u }))
    settleActivityRead(s, options.activity === undefined ? activityAt(headSha) : { ...options.activity, headSha })
    s.resolve(
      ReadPullRequestFiles,
      PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles(files, headSha, options.truncated === true) }),
    )
    const sources = toneSourcesOf(files)
    if (sources.length > 0 && options.pendingTones !== true) {
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
    }

    return settleViewed(s, headSha)
  })

type Scene = Effect.Success<ReturnType<typeof filesScene>>

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const inFile = (path: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-diff-file', path), locator)
const focused = [HtmlCommand.Focus, { found: true }] as const
const settleFocus = (s: Scene) => (s.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus') ? s.resolve(...focused) : s)

const LoadArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  shownDiff: PullRequestShownDiff,
  path: RepositoryFilePath,
  previousPath: Schema.NullOr(RepositoryFilePath),
  status: Schema.Literals(['modified', 'added', 'removed', 'renamed', 'copied', 'unchanged']),
  additions: Schema.Int,
  deletions: Schema.Int,
  diffKey: Schema.String,
})
type LoadArgs = typeof LoadArgs.Type

const pendingDiffReads = (s: Scene): ReadonlyArray<LoadArgs> =>
  s.current.pending.flatMap(entry =>
    entry.command.name === 'pr-cockpit/ReadPullRequestFileDiff' ? [Schema.decodeUnknownSync(LoadArgs)(entry.command.args)] : [],
  )
const pendingDiffRead = (s: Scene, path: string): LoadArgs | null => pendingDiffReads(s).findLast(args => args.path === path) ?? null

const HighlightArgs = Schema.Struct({
  diffKey: Schema.String,
  path: RepositoryFilePath,
  sources: Schema.Array(Schema.Struct({ path: Schema.String, keys: Schema.Array(Schema.String), text: Schema.String })),
})

const settleHighlight = (s: Scene, path: string, diffKey: string) =>
  Effect.gen(function* () {
    const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/HighlightLoadedDiff')
    if (entry === undefined) {
      return s
    }
    const args = yield* Schema.decodeUnknownEffect(HighlightArgs)(entry.command.args)
    const tones = args.sources.length === 0 ? {} : yield* highlightToneSources(args.sources)

    return s.resolve(HighlightLoadedDiff, gotLoadedDiffMessage(LoadedDiffMessage.Highlighted({ diffKey, path, tones })))
  })

const pressLoad = (s: Scene, path: string): LoadArgs => {
  s.click(inFile(path, Locator.attr('data-load-diff')))
  const args = pendingDiffRead(s, path)
  if (args === null) {
    throw new Error(`expected a pending diff read for ${path}`)
  }
  settleFocus(s)
  return args
}

const answerLoadedEffect = (s: Scene, args: LoadArgs, patchText: string) =>
  Effect.gen(function* () {
    const withPatch = s.resolve(
      ReadPullRequestFileDiff.make(args),
      gotLoadedDiffMessage(LoadedDiffMessage.Loaded({ diffKey: args.diffKey, path: args.path, patch: patchText })),
    )
    return yield* settleHighlight(withPatch, args.path, args.diffKey)
  })

const focusKeyOf = (s: Scene): string | undefined => {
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

const ViewedArgs = Schema.Struct({ pullRequest: PullRequestTarget, readSeq: Schema.Int, afterWrite: Schema.Int })

const settleAllViewed = (s: Scene, headSha = FIXTURE_HEAD_SHA) => {
  for (let guard = 0; guard < 5; guard += 1) {
    const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
    if (entry === undefined) {
      return s
    }
    const args = Schema.decodeUnknownSync(ViewedArgs)(entry.command.args)
    s.resolve(
      ReadPullRequestViewedFiles.make(args),
      gotViewedFilesMessage(
        ViewedFilesMessage.LoadedViewedFiles({
          pullRequest: args.pullRequest,
          readSeq: args.readSeq,
          afterWrite: args.afterWrite,
          output: { _tag: 'Found', viewedFiles: { headSha, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
        }),
      ),
    )
  }
  return s
}

const answerViewedAgain = (s: Scene, readSeq: number, headSha = FIXTURE_HEAD_SHA) =>
  s.resolve(
    ReadPullRequestViewedFiles,
    gotViewedFilesMessage(
      ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: target,
        readSeq,
        afterWrite: 0,
        output: { _tag: 'Found', viewedFiles: { headSha, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
      }),
    ),
  )

const pickCommitScene = (s: Scene, sha: string, files: ReadonlyArray<PullRequestFile>, parentSha = '1'.repeat(40), truncated = false) => {
  const commit = makePullRequestCommit({ sha, message: 'Change the file' })
  s.click(Locator.attr('data-pr-commit-chooser'))
  s.resolve(
    ReadPullRequestCommits,
    PullRequestDetailPanelMessage.GotCommitsMessage({
      message: CommitsMessage.LoadedCommits({
        pullRequest: target,
        output: {
          _tag: 'Found',
          commits: { headSha: sha, commits: [commit], truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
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
          commitFiles: { sha, parentSha, isMerge: false, files, truncated },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        } satisfies PullRequestCommitFilesOutput,
      }),
    }),
  )
  return s
}

const SourcesArgs = Schema.Struct({ sources: Schema.Array(ToneSource), diffKey: Schema.String })
const MoreSourcesArgs = Schema.Struct({ sources: Schema.Array(ToneSource), commitSha: Schema.NullOr(Schema.String), diffKey: Schema.String })
const CommitSourcesArgs = Schema.Struct({ sha: Schema.String, sources: Schema.Array(ToneSource), diffKey: Schema.String })

const resolveMoreHighlight = (s: Scene, commitSha: string | null) =>
  Effect.gen(function* () {
    const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/HighlightMorePullRequestFiles')
    if (entry === undefined) {
      throw new Error('expected a pending more-files highlight')
    }
    const args = yield* Schema.decodeUnknownEffect(MoreSourcesArgs)(entry.command.args)
    if (args.commitSha !== commitSha) {
      throw new Error(`expected a highlight for commit ${String(commitSha)}`)
    }
    const tones = args.sources.length === 0 ? {} : yield* highlightToneSources(args.sources)

    return s.resolve(HighlightMorePullRequestFiles, PullRequestDetailPanelMessage.CompletedMorePullRequestFiles({ tones, commitSha: args.commitSha }))
  })

const resolvePullHighlight = (s: Scene) =>
  Effect.gen(function* () {
    const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/HighlightPullRequestFiles')
    if (entry === undefined) {
      throw new Error('expected a pending files highlight')
    }
    const args = yield* Schema.decodeUnknownEffect(SourcesArgs)(entry.command.args)
    const tones = args.sources.length === 0 ? {} : yield* highlightToneSources(args.sources)

    return s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones, diffKey: args.diffKey }))
  })

const resolveCommitHighlight = (s: Scene, sha: string) =>
  Effect.gen(function* () {
    const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/HighlightPullRequestCommitFiles')
    if (entry === undefined) {
      throw new Error('expected a pending commit-files highlight')
    }
    const args = yield* Schema.decodeUnknownEffect(CommitSourcesArgs)(entry.command.args)
    if (args.sha !== sha) {
      throw new Error('expected a highlight for the chosen commit')
    }
    const tones = args.sources.length === 0 ? {} : yield* highlightToneSources(args.sources)

    return s.resolve(
      HighlightPullRequestCommitFiles,
      PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.HighlightedCommitFiles({ sha, tones, diffKey: args.diffKey }) }),
    )
  })

const WriteArgs = Schema.Struct({ pullRequest: PullRequestTarget, write: PullRequestReviewWrite })

const sendOneComment = (s: Scene, path: string) =>
  Effect.gen(function* () {
    s.click(button('Comment on line 1'))
    settleFocus(s)
    s.type(HtmlLocator.role('textbox', { name: 'Comment on line 1' }), 'Looks good')
    s.click(button('Add to review'))
    settleFocus(s)
    s.click(button('Submit review (1)'))
    s.submit(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form')))
    const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/WritePullRequestReview')
    if (entry === undefined) {
      throw new Error(`expected a pending review write for ${path}`)
    }
    const args = yield* Schema.decodeUnknownEffect(WriteArgs)(entry.command.args)

    s.resolve(
      WritePullRequestReview,
      reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: args.write, output: { _tag: 'NotPermitted', message: 'stop' } })),
    )
    return args.write
  })

const TextReadArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  shownDiff: PullRequestShownDiff,
  path: RepositoryFilePath,
  diffKey: Schema.String,
})

const settlePatchTone = (s: Scene, diffKey: string, path: string) => {
  if (!s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPatchText')) {
    return s
  }
  return s.resolve(HighlightPatchText, gotPatchExpansionMessage(PatchExpansionMessage.Highlighted({ diffKey, path, tones: {} })))
}

const pressGapOpen = (s: Scene, path: string, gapIndex: number, press: string) => {
  s.click(inFile(path, Locator.attr('data-diff-gap-open', JSON.stringify([path, gapIndex, press]))))
  for (let guard = 0; guard < 4 && s.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus'); guard += 1) {
    s.resolve(...focused)
  }
  return s
}

const answerGapText = (s: Scene, path: string, text: string) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestFileText')
  if (entry === undefined) {
    throw new Error(`expected a pending text read for ${path}`)
  }
  const args = Schema.decodeUnknownSync(TextReadArgs)(entry.command.args)
  let next = s.resolve(
    ReadPullRequestFileText.make(args),
    gotPatchExpansionMessage(PatchExpansionMessage.Loaded({ diffKey: args.diffKey, path, output: { _tag: 'Found', text } })),
  )
  for (let guard = 0; guard < 4 && next.current.pending.some(each => each.command.name === 'HtmlCommand.focus'); guard += 1) {
    next = next.resolve(...focused)
  }
  next = settlePatchTone(next, args.diffKey, path)
  return next
}

const gapPatch = () => {
  const path = 'src/big.ts'
  const context: Array<string> = []
  const textLines: Array<string> = Array.from({ length: 100 }, (_, index) => `above line ${index + 1}`)
  textLines.push('const extra = true')
  for (let index = 0; index < 2099; index += 1) {
    const text = `const line${index + 102} = ${index + 102}`
    context.push(` ${text}`)
    textLines.push(text)
  }
  const patchText = ['@@ -101,2099 +101,2100 @@', '+const extra = true', ...context].join('\n')
  return { path, patchText, text: textLines.join('\n'), line: 2090 }
}

const whitespacePairPatch = () => {
  const context = Array.from({ length: 1997 }, (_, index) => ` const line${index + 1} = ${index + 1}`)
  return ['@@ -1,1999 +1,1999 @@', '-const oldName = 1', '+const newName = 1', ...context, '-const a = 1', '+const  a = 1'].join('\n')
}

describe('Pull request panel: loading a diff too large to show', () => {
  it.effect('reads nothing before Load diff, shows loading, then the diff in place and sends a comment as usual', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      expect(pendingDiffReads(s)).toEqual([])
      s.expect(inFile(file.path, Locator.attr('data-diff-missing', 'too-large'))).toHaveText(
        'This diff is too large to show here. Open the pull request on its forge to read it.',
      )
      s.expect(inFile(file.path, Locator.attr('data-load-diff'))).toHaveText('Load diff')

      const args = pressLoad(s, file.path)
      expect(args).toEqual({
        pullRequest: target,
        shownDiff: { _tag: 'AllChanges', headSha: FIXTURE_HEAD_SHA },
        path: file.path,
        previousPath: null,
        status: 'modified',
        additions: 1,
        deletions: 1,
        diffKey: `github.com/octo-org/octo-repo#7|main|all:${FIXTURE_HEAD_SHA}`,
      })
      s.expect(inFile(file.path, Locator.attr('data-diff-loading', file.path))).toHaveAttribute('aria-busy', 'true')
      s.expect(inFile(file.path, Locator.attr('data-diff-loading', file.path))).toHaveAttribute('aria-label', 'Reading the changes…')
      s.expect(inFile(file.path, Locator.attr('data-load-diff'))).toBeAbsent()

      const loaded = yield* answerLoadedEffect(s, args, patch)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-diff-missing'))).toBeAbsent()
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line'))).map(Locator.textOf)).toEqual(['11const a = 1', '2−const b = 2', '2+const b = 3'])
      const withComment = loaded.click(button('Comment on line 1'))
      settleFocus(withComment)
      withComment.type(HtmlLocator.role('textbox', { name: 'Comment on line 1' }), 'Looks good')
      withComment.click(button('Add to review'))
      settleFocus(withComment)
      withComment.click(button('Submit review (1)'))
      withComment.submit(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form')))
      const writeEntry = withComment.current.pending.find(each => each.command.name === 'pr-cockpit/WritePullRequestReview')
      if (writeEntry === undefined) {
        throw new Error('expected a pending review write')
      }
      const write = (yield* Schema.decodeUnknownEffect(WriteArgs)(writeEntry.command.args)).write

      const plain = yield* filesScene([makePullRequestFile({ path: 'src/big.ts', patch, additions: 1, deletions: 1 })])
      const plainWrite = yield* sendOneComment(plain, 'src/big.ts')
      expect(write).toEqual(plainWrite)
      withComment.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'NotPermitted', message: 'stop' } })),
      )
    }),
  )

  it.effect('shows a failure sentence, offers Try again when it can help, and for 406 shows the sentence and forge link without retry', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      s.resolve(
        ReadPullRequestFileDiff.make(args),
        gotLoadedDiffMessage(LoadedDiffMessage.Unavailable({ diffKey: args.diffKey, path: file.path, reason: 'time' })),
      )
      s.expect(inFile(file.path, Locator.attr('data-diff-load-error', file.path))).toHaveText('Reading this diff took too long.')
      s.expect(inFile(file.path, Locator.attr('data-retry-diff'))).toHaveText('Retry')
      s.click(inFile(file.path, Locator.attr('data-retry-diff')))
      settleFocus(s)
      const retried = pendingDiffRead(s, file.path)
      expect(retried).not.toBeNull()
      const loaded = yield* answerLoadedEffect(s, retried!, patch)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
      void loaded

      const blockedFile = makePullRequestFile({ path: 'src/other.ts', patch: null, additions: 1, deletions: 1 })
      const blocked = yield* filesScene([blockedFile])
      const blockedArgs = pressLoad(blocked, blockedFile.path)
      blocked.resolve(
        ReadPullRequestFileDiff.make(blockedArgs),
        gotLoadedDiffMessage(LoadedDiffMessage.Unavailable({ diffKey: blockedArgs.diffKey, path: blockedFile.path, reason: 'no-diff' })),
      )
      blocked.expect(inFile(blockedFile.path, Locator.attr('data-diff-load-error'))).toHaveText('GitHub does not give the diff of this file.')
      blocked.expect(inFile(blockedFile.path, Locator.attr('data-retry-diff'))).toBeAbsent()
      blocked.expect(inFile(blockedFile.path, Locator.attr('data-diff-forge-link'))).toHaveAttribute('href', `${detail.url}/files`)
    }),
  )

  it.effect('places a kept draft again once its patch is loaded', () =>
    Effect.gen(function* () {
      const basePatch = parseUnifiedPatch(patch)
      const anchor = { path: 'src/big.ts', start: null, end: { side: 'new' as const, line: 1 } }
      const quote = quotedLinesAt(basePatch, anchor) ?? ''
      const drafts: ReviewDrafts = { comments: [{ anchor, quote, body: 'Keep this' }], texts: [], closedTexts: [], unanswered: [] }
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file], { drafts })
      s.expect(inFile(file.path, Locator.attr('data-pr-kept-comment', 'missing'))).toExist()
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patch)
      s.expect(inFile(file.path, Locator.attr('data-pr-kept-comment', 'placed'))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-pr-kept-comment', 'missing'))).toBeAbsent()
    }),
  )

  it.effect('keeps the loaded patch through a refresh at the same head, and forgets it with a new head and a late old answer', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patch)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt() })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles([file], FIXTURE_HEAD_SHA) }))
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      settleViewed(s)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
      expect(pendingDiffReads(s)).toEqual([])

      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s, activityAt(pushedHead))
      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: activityAt(pushedHead) })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles([file], pushedHead) }))
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      settleViewed(s, pushedHead)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-load-diff'))).toExist()
      const newArgs = pressLoad(s, file.path)
      expect(newArgs.diffKey).not.toBe(args.diffKey)
      s.expect(inFile(file.path, Locator.attr('data-diff-loading', file.path))).toHaveAttribute('aria-busy', 'true')
      yield* answerLoadedEffect(s, newArgs, patch)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
    }),
  )

  it.effect('ignores the late answer of a read started in an old diff', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const oldArgs = pressLoad(s, file.path)
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s, activityAt(pushedHead))
      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: activityAt(pushedHead) })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles([file], pushedHead) }))
      settleViewed(s, pushedHead)
      const newArgs = pressLoad(s, file.path)
      expect(newArgs.diffKey).not.toBe(oldArgs.diffKey)
      expect(pendingDiffReads(s).map(read => read.path)).toEqual([file.path, file.path])
      s.resolve(ReadPullRequestFileDiff.make(oldArgs), gotLoadedDiffMessage(LoadedDiffMessage.Loaded({ diffKey: oldArgs.diffKey, path: file.path, patch })))
      s.expect(inFile(file.path, Locator.attr('data-diff-loading', file.path))).toHaveAttribute('aria-busy', 'true')
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toBeAbsent()
      yield* answerLoadedEffect(s, newArgs, patch)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
    }),
  )

  it.effect('loads a one-commit diff against that commit', () =>
    Effect.gen(function* () {
      const commitSha = '2222222222222222222222222222222222222222'
      const parentSha = '1111111111111111111111111111111111111111'
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([makePullRequestFile({ path: 'README.md' })])
      const commit = makePullRequestCommit({ sha: commitSha, message: 'Load the big diff' })
      s.click(Locator.attr('data-pr-commit-chooser'))
      s.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommits({
            pullRequest: target,
            output: {
              _tag: 'Found',
              commits: { headSha: commitSha, commits: [commit], truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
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
              commitFiles: { sha: commitSha, parentSha, isMerge: false, files: [file], truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            } satisfies PullRequestCommitFilesOutput,
          }),
        }),
      )
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestCommitFiles')) {
        s.resolve(
          HighlightPullRequestCommitFiles,
          PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.HighlightedCommitFiles({ sha: commitSha, tones: {} }) }),
        )
      }
      const args = pressLoad(s, file.path)
      expect(args.shownDiff).toEqual({ _tag: 'OneCommit', sha: commitSha, parentSha })
      expect(args.diffKey).toContain(`commit:${commitSha}:${parentSha}`)
      yield* answerLoadedEffect(s, args, patch)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
    }),
  )

  it.effect('draws 2,000 lines at first with how many are below, and shows the rest on Show 2,000 more lines', () =>
    Effect.gen(function* () {
      const big = bigPatch(2100)
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 0 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, big)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      s.expect(Locator.attr('data-diff-lines-below')).toHaveText('100 more lines below')
      s.expect(Locator.attr('data-show-more-lines')).toHaveText('Show 100 more lines')
      s.click(Locator.attr('data-show-more-lines'))
      expect(focusKeyOf(s)).toBe(FileHeadRef.at(file.path).key)
      settleFocus(s)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2100)
      s.expect(Locator.attr('data-show-more-lines')).toBeAbsent()
    }),
  )

  it.effect('keeps the 2,000-row limit with a thread, a kept draft or an open box further down, and Show the next one draws through it', () =>
    Effect.gen(function* () {
      const big = bigPatch(2100)
      const hunks = parseUnifiedPatch(big)
      const quoteAt = (line: number) => quotedLinesAt(hunks, anchorAt(line)) ?? ''
      const drafts: ReviewDrafts = {
        comments: [{ anchor: anchorAt(2050), quote: quoteAt(2050), body: 'Far down' }],
        texts: [{ field: { _tag: 'Line', anchor: anchorAt(2060), quote: quoteAt(2060) }, text: 'Open box far down' }],
        closedTexts: [],
        unanswered: [],
      }
      const thread = makeReviewThread({
        id: 'thread-far',
        path: 'src/big.ts',
        line: 2070,
        side: 'new',
        comments: [],
      })
      const activity: PullRequestActivity = { ...activityAt(), threads: [thread] }
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 0 })
      const s = yield* filesScene([file], { drafts, activity })
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, big)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      s.expect(Locator.attr('data-diff-lines-below')).toHaveText('100 more lines below, with 1 discussion, 1 kept comment and 1 open box')
      s.expect(Locator.attr('data-show-more-lines')).toHaveText('Show 100 more lines')
      s.expect(Locator.attr('data-show-next-line')).toHaveText('Show the next one')
      s.expect(inFile(file.path, Locator.attr('data-pr-thread', 'thread-far'))).toBeAbsent()
      s.click(Locator.attr('data-show-next-line'))
      expect(focusKeyOf(s)).toBe(DiffSpotUnderRef.at(diffSpotUnderKeyOf(file.path, 0, 2049)).key)
      settleFocus(s)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2100)
      s.expect(Locator.attr('data-diff-more-lines')).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-pr-kept-comment', 'placed'))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-pr-thread', 'thread-far'))).toExist()
      s.expect(inFile(file.path, HtmlLocator.role('textbox', { name: 'Comment on line 2060' }))).toHaveValue('Open box far down')
    }),
  )

  it.effect('draws a line over 1,000 characters cut with how many characters remain, while the quote keeps it whole', () =>
    Effect.gen(function* () {
      const long = 'x'.repeat(5200)
      const longPatch = `@@ -1 +1 @@\n-old\n+${long}`
      const file = makePullRequestFile({ path: 'src/long.ts', patch: longPatch, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const added = inFile(file.path, Locator.attr('data-diff-line', 'added'))
      const addedNode = s.all(added)[0]
      if (addedNode === undefined) {
        throw new Error('expected an added row')
      }
      expect(Locator.textOf(addedNode)).toBe(`1+${'x'.repeat(1000)} … 4,200 more characters`)
      const hunk = parseUnifiedPatch(longPatch)[0]
      if (hunk === undefined) {
        throw new Error('expected a hunk')
      }
      const quoted = quotedLinesAt([hunk], { path: file.path, start: null, end: { side: 'new', line: 1 } })
      expect(quoted?.lines[0]).toBe(long)
      s.click(inFile(file.path, Locator.inside(Locator.attr('data-diff-line', 'added'), Locator.attr('data-pr-line-button'))))
      settleFocus(s)
      s.expect(HtmlLocator.role('textbox', { name: 'Comment on line 1' })).toExist()
    }),
  )

  it.effect('keeps keyboard focus in the file when Load diff and Try again replace the button', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      s.click(inFile(file.path, Locator.attr('data-load-diff')))
      expect(focusKeyOf(s)).toBe(FileHeadRef.at(file.path).key)
      const args = pendingDiffRead(s, file.path)
      expect(args).not.toBeNull()
      settleFocus(s)
      s.resolve(
        ReadPullRequestFileDiff.make(args!),
        gotLoadedDiffMessage(LoadedDiffMessage.Unavailable({ diffKey: args!.diffKey, path: file.path, reason: 'time' })),
      )
      s.click(inFile(file.path, Locator.attr('data-retry-diff')))
      expect(focusKeyOf(s)).toBe(FileHeadRef.at(file.path).key)
      const retried = pendingDiffRead(s, file.path)
      expect(retried).not.toBeNull()
      settleFocus(s)
      s.resolve(
        ReadPullRequestFileDiff.make(retried!),
        gotLoadedDiffMessage(LoadedDiffMessage.Unavailable({ diffKey: retried!.diffKey, path: file.path, reason: 'no-diff' })),
      )
    }),
  )

  it.effect('comments on the last drawn line with the full hunk, keeping its quote after and its comment placed and sent', () =>
    Effect.gen(function* () {
      const big = bigPatch(2100)
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 0 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, big)
      s.click(inFile(file.path, HtmlLocator.role('button', { name: 'Comment on line 2000' })))
      settleFocus(s)
      s.type(inFile(file.path, HtmlLocator.role('textbox', { name: 'Comment on line 2000' })), 'On the last drawn line')
      s.click(button('Add to review'))
      settleFocus(s)
      s.expect(inFile(file.path, Locator.attr('data-pr-kept-comment', 'placed'))).toExist()
      s.click(button('Submit review (1)'))
      s.submit(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form')))
      const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/WritePullRequestReview')
      if (entry === undefined) {
        throw new Error('expected a pending review write')
      }
      const write = (yield* Schema.decodeUnknownEffect(WriteArgs)(entry.command.args)).write
      expect(write).toEqual({
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: '',
        comments: [{ anchor: { path: file.path, start: null, end: { side: 'new', line: 2000 } }, body: 'On the last drawn line' }],
        expectedHeadSha: FIXTURE_HEAD_SHA,
      })
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'NotPermitted', message: 'stop' } })),
      )
    }),
  )

  it.effect('draws the gap after the last hunk when exactly 2,000 rows are drawn', () =>
    Effect.gen(function* () {
      const patchOfContext = [
        '@@ -1,1999 +1,1999 @@',
        ...Array.from({ length: 1000 }, (_, index) => ` line${index + 1}`),
        '-const old = 1',
        '+const old = 2',
        ...Array.from({ length: 998 }, (_, index) => ` line${index + 1002}`),
      ].join('\n')
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patchOfContext)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      s.expect(inFile(file.path, Locator.attr('data-diff-gap'))).toExist()
      s.expect(Locator.attr('data-diff-more-lines')).toBeAbsent()
    }),
  )

  it.effect('keeps a 5,000-line file open once its patch arrives and leaves the default folds of the others as they were', () =>
    Effect.gen(function* () {
      const big = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 5000, deletions: 0 })
      const other = makePullRequestFile({ path: 'src/other.ts' })
      const s = yield* filesScene([big, other])
      const bigHead = inFile(big.path, Locator.attr('aria-expanded'))
      const otherHead = inFile(other.path, Locator.attr('aria-expanded'))
      s.expect(bigHead).toHaveAttribute('aria-expanded', 'true')
      s.expect(otherHead).toHaveAttribute('aria-expanded', 'true')
      const args = pressLoad(s, big.path)
      const many = ['@@ -0,0 +1,5000 @@', ...Array.from({ length: 5000 }, (_, index) => `+const line${index + 1} = ${index + 1}`)].join('\n')
      yield* answerLoadedEffect(s, args, many)
      s.expect(bigHead).toHaveAttribute('aria-expanded', 'true')
      s.expect(otherHead).toHaveAttribute('aria-expanded', 'true')
      s.expect(inFile(big.path, Locator.attr('data-diff-patch'))).toExist()
      s.expect(Locator.attr('data-diff-lines-below')).toHaveText('3,000 more lines below')
    }),
  )

  it.effect('forgets a loaded patch when a later read at the same head gives different line counts, and offers Load diff again', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patch)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt() })
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: foundFiles([makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 2, deletions: 1 })], FIXTURE_HEAD_SHA),
        }),
      )
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      settleViewed(s)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-load-diff'))).toExist()
      expect(pendingDiffReads(s)).toEqual([])
    }),
  )

  it.effect('keeps loaded patches by their own diff key: a commit patch never draws in all changes, and both are kept when switching back', () =>
    Effect.gen(function* () {
      const commitSha = '2222222222222222222222222222222222222222'
      const parentSha = '1'.repeat(40)
      const allFile = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const commitFile = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([allFile])
      pickCommitScene(s, commitSha, [commitFile], parentSha)
      const commitArgs = pressLoad(s, commitFile.path)
      expect(commitArgs.shownDiff).toEqual({ _tag: 'OneCommit', sha: commitSha, parentSha })
      const commitPatch = '@@ -1 +1 @@\n-old commit\n+new commit'
      yield* answerLoadedEffect(s, commitArgs, commitPatch)
      s.expect(inFile(commitFile.path, Locator.attr('data-diff-patch'))).toExist()

      s.click(button('All changes'))
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
        answerViewedAgain(s, 2)
      }
      s.expect(inFile(allFile.path, Locator.attr('data-diff-patch'))).toBeAbsent()
      s.expect(inFile(allFile.path, Locator.attr('data-load-diff'))).toExist()

      const allArgs = pressLoad(s, allFile.path)
      expect(allArgs.shownDiff).toEqual({ _tag: 'AllChanges', headSha: FIXTURE_HEAD_SHA })
      const allPatch = '@@ -1 +1 @@\n-old all\n+new all'
      yield* answerLoadedEffect(s, allArgs, allPatch)
      s.expect(inFile(allFile.path, Locator.attr('data-diff-patch'))).toHaveText(/new all/u)

      pickCommitScene(s, commitSha, [commitFile], parentSha)
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestCommitFiles')) {
        s.resolve(
          HighlightPullRequestCommitFiles,
          PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.HighlightedCommitFiles({ sha: commitSha, tones: {} }) }),
        )
      }
      s.expect(inFile(commitFile.path, Locator.attr('data-diff-patch'))).toHaveText(/new commit/u)

      const otherCommitSha = '3333333333333333333333333333333333333333'
      pickCommitScene(s, otherCommitSha, [commitFile], parentSha)
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestCommitFiles')) {
        s.resolve(
          HighlightPullRequestCommitFiles,
          PullRequestDetailPanelMessage.GotCommitsMessage({ message: CommitsMessage.HighlightedCommitFiles({ sha: otherCommitSha, tones: {} }) }),
        )
      }
      s.expect(inFile(commitFile.path, Locator.attr('data-diff-patch'))).toBeAbsent()
      s.expect(inFile(commitFile.path, Locator.attr('data-load-diff'))).toExist()
      settleAllViewed(s)
    }),
  )

  it.effect('keeps the colours of a loaded file when the list colouring arrives after it', () =>
    Effect.gen(function* () {
      const tonePatch = '@@ -1 +1 @@\n-const a = 1\n+const a = 2'
      const plain = makePullRequestFile({ path: 'src/plain.ts', patch: tonePatch, additions: 1, deletions: 1 })
      const big = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([plain, big])
      const args = pressLoad(s, big.path)
      yield* answerLoadedEffect(s, args, tonePatch)
      s.expect(inFile(big.path, Locator.attr('data-tone'))).toExist()
      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt() })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles([plain, big], FIXTURE_HEAD_SHA) }))
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      settleViewed(s)
      s.expect(inFile(big.path, Locator.attr('data-tone'))).toExist()
    }),
  )

  it.effect('draws through a hidden draft’s line first when Go to the comment sends the panel there', () =>
    Effect.gen(function* () {
      const big = bigPatch(2100)
      const hunks = parseUnifiedPatch(big)
      const anchor = anchorAt(2050)
      const quote = quotedLinesAt(hunks, anchor) ?? ''
      const drafts: ReviewDrafts = {
        comments: [{ anchor, quote, body: 'Written earlier' }],
        texts: [{ field: { _tag: 'Line', anchor, quote }, text: 'Changed text' }],
        closedTexts: [],
        unanswered: [],
      }
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 0 })
      const s = yield* filesScene([file], { drafts })
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, big)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      s.click(button('Submit review (1)'))
      s.click(Locator.inside(Locator.attr('data-pr-submit-review'), HtmlLocator.role('button', { name: 'Go to the comment', hidden: true })))
      settleFocus(s)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2100)
      s.expect(inFile(file.path, HtmlLocator.role('textbox', { name: 'Comment on line 2050' }))).toHaveValue('Changed text')
    }),
  )
  it.effect('loads two pressed files one after the other and gives both their answer', () =>
    Effect.gen(function* () {
      const first = makePullRequestFile({ path: 'src/one.ts', patch: null, additions: 1, deletions: 1 })
      const second = makePullRequestFile({ path: 'src/two.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([first, second])
      const firstArgs = pressLoad(s, first.path)
      s.click(inFile(second.path, Locator.attr('data-load-diff')))
      for (let guard = 0; guard < 4 && s.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus'); guard += 1) {
        s.resolve(...focused)
      }
      s.expect(inFile(second.path, Locator.attr('data-diff-loading', second.path))).toExist()
      let withFirst = s.resolve(
        ReadPullRequestFileDiff.make(firstArgs),
        gotLoadedDiffMessage(LoadedDiffMessage.Loaded({ diffKey: firstArgs.diffKey, path: first.path, patch })),
      )
      withFirst = yield* settleHighlight(withFirst, first.path, firstArgs.diffKey)
      const secondArgs = pendingDiffRead(withFirst, second.path)
      expect(secondArgs).not.toBeNull()
      const withSecond = withFirst.resolve(
        ReadPullRequestFileDiff.make(secondArgs!),
        gotLoadedDiffMessage(LoadedDiffMessage.Loaded({ diffKey: secondArgs!.diffKey, path: second.path, patch })),
      )
      yield* settleHighlight(withSecond, second.path, secondArgs!.diffKey)
      s.expect(inFile(first.path, Locator.attr('data-diff-patch'))).toExist()
      s.expect(inFile(second.path, Locator.attr('data-diff-patch'))).toExist()
    }),
  )

  it.effect('refuses a loaded patch whose counts do not match the file listed now and offers Load diff again', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      const bad = '@@ -1,2 +1,3 @@\n-const a = 1\n+const a = 2\n+const b = 3'
      s.resolve(ReadPullRequestFileDiff.make(args), gotLoadedDiffMessage(LoadedDiffMessage.Loaded({ diffKey: args.diffKey, path: file.path, patch: bad })))
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-load-diff'))).toExist()
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightLoadedDiff')).toBe(false)
    }),
  )

  it.effect('keeps a file closed when the person closed it while its diff was loading', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      const head = inFile(file.path, Locator.attr('aria-expanded'))
      s.expect(head).toHaveAttribute('aria-expanded', 'true')
      s.click(head)
      s.expect(head).toHaveAttribute('aria-expanded', 'false')
      yield* answerLoadedEffect(s, args, patch)
      s.expect(head).toHaveAttribute('aria-expanded', 'false')
      s.click(head)
      s.expect(head).toHaveAttribute('aria-expanded', 'true')
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
    }),
  )

  it.effect('colours a loaded diff that arrives while a commit is shown and keeps the colours when All changes returns', () =>
    Effect.gen(function* () {
      const tonePatch = '@@ -1 +1 @@\n-const a = 1\n+const a = 2'
      const big = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const commitSha = '2222222222222222222222222222222222222222'
      const commitFile = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([big])
      const args = pressLoad(s, big.path)
      pickCommitScene(s, commitSha, [commitFile], '1'.repeat(40))
      let withPatch = s.resolve(
        ReadPullRequestFileDiff.make(args),
        gotLoadedDiffMessage(LoadedDiffMessage.Loaded({ diffKey: args.diffKey, path: big.path, patch: tonePatch })),
      )
      withPatch = yield* settleHighlight(withPatch, big.path, args.diffKey)
      withPatch.click(button('All changes'))
      settleAllViewed(withPatch)
      withPatch.expect(inFile(big.path, Locator.attr('data-tone'))).toExist()
    }),
  )

  it.effect('takes loaded patches of the old base branch out of the files and forgets their key when the base branch changes', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patch)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
      const newBaseDetail = makePullRequestDetail({
        number: 7,
        title: 'Add the merge queue',
        headSha: FIXTURE_HEAD_SHA,
        baseBranch: 'develop',
        changeSize: { additions: 1, deletions: 1, changedFiles: 1 },
      })
      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(newBaseDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')) {
        settleActivityRead(s, activityAt())
      }
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles([file], FIXTURE_HEAD_SHA) }))
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      settleViewed(s)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-load-diff'))).toExist()
      const newArgs = pressLoad(s, file.path)
      expect(newArgs.diffKey).not.toBe(args.diffKey)
      expect(newArgs.diffKey).toContain('|develop|')
      let loaded = s.resolve(
        ReadPullRequestFileDiff.make(newArgs),
        gotLoadedDiffMessage(LoadedDiffMessage.Loaded({ diffKey: newArgs.diffKey, path: file.path, patch })),
      )
      loaded = yield* settleHighlight(loaded, file.path, newArgs.diffKey)
      loaded.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
    }),
  )

  it.effect('keeps an open box on the 1,990th hunk line when a gap of 100 lines is opened above it', () =>
    Effect.gen(function* () {
      const { path, patchText, text, line } = gapPatch()
      const anchor = { path, start: null, end: { side: 'new' as const, line } }
      const hunks = parseUnifiedPatch(patchText)
      const quote = quotedLinesAt(hunks, anchor) ?? ''
      const drafts: ReviewDrafts = {
        comments: [],
        texts: [{ field: { _tag: 'Line', anchor, quote }, text: 'Open box far down' }],
        closedTexts: [],
        unanswered: [],
      }
      const file = makePullRequestFile({ path, patch: null, additions: 1, deletions: 0 })
      const s = yield* filesScene([file], { drafts })
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patchText)
      s.expect(inFile(path, HtmlLocator.role('textbox', { name: `Comment on line ${line}` }))).toHaveValue('Open box far down')
      pressGapOpen(s, path, 0, 'all')
      answerGapText(s, path, text)
      expect(s.all(inFile(path, Locator.attr('data-diff-opened-lines'))).length).toBeGreaterThan(0)
      s.expect(inFile(path, HtmlLocator.role('textbox', { name: `Comment on line ${line}` }))).toHaveValue('Open box far down')
    }),
  )

  it.effect('reaches a kept draft on the 1,990th hunk line with 100 opened lines above when Go to the comment is pressed', () =>
    Effect.gen(function* () {
      const { path, patchText, text, line } = gapPatch()
      const anchor = { path, start: null, end: { side: 'new' as const, line } }
      const hunks = parseUnifiedPatch(patchText)
      const quote = quotedLinesAt(hunks, anchor) ?? ''
      const drafts: ReviewDrafts = {
        comments: [{ anchor, quote, body: 'Written earlier' }],
        texts: [{ field: { _tag: 'Line', anchor, quote }, text: 'Changed text' }],
        closedTexts: [],
        unanswered: [],
      }
      const file = makePullRequestFile({ path, patch: null, additions: 1, deletions: 0 })
      const s = yield* filesScene([file], { drafts })
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patchText)
      pressGapOpen(s, path, 0, 'all')
      answerGapText(s, path, text)
      s.click(button('Submit review (1)'))
      s.click(Locator.inside(Locator.attr('data-pr-submit-review'), HtmlLocator.role('button', { name: 'Go to the comment', hidden: true })))
      settleFocus(s)
      s.expect(inFile(path, HtmlLocator.role('textbox', { name: `Comment on line ${line}` }))).toHaveValue('Changed text')
    }),
  )

  it.effect('counts the same 2,000 hunk lines with whitespace hidden and shown and never splits a matched pair', () =>
    Effect.gen(function* () {
      const patchText = whitespacePairPatch()
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 2, deletions: 2 })
      const visit = (hideWhitespaceChanges: boolean) =>
        Effect.gen(function* () {
          const s = yield* filesScene([file], {
            diffSettings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges, showFileTree: false, sideBySide: false },
          })
          const args = pressLoad(s, file.path)
          yield* answerLoadedEffect(s, args, patchText)

          return s
        })
      const shown = yield* visit(false)
      expect(shown.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      shown.expect(Locator.attr('data-diff-lines-below')).toHaveText('1 more line below')
      shown.expect(Locator.attr('data-show-more-lines')).toHaveText('Show 1 more line')
      const hidden = yield* visit(true)
      expect(hidden.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      hidden.expect(Locator.attr('data-diff-lines-below')).toHaveText('1 more line below')
      hidden.expect(Locator.attr('data-show-more-lines')).toHaveText('Show 1 more line')
      hidden.expect(inFile(file.path, HtmlLocator.role('button', { name: 'Show' }))).toBeAbsent()
    }),
  )

  it.effect('hides the footer while a wholly quiet loaded file shows only its quiet row, then draws lines and footer after Show', () =>
    Effect.gen(function* () {
      const count = 1001
      const patchText = [
        `@@ -1,${count} +1,${count} @@`,
        ...Array.from({ length: count }, (_, index) => `-const  line${index + 1} = ${index + 1}`),
        ...Array.from({ length: count }, (_, index) => `+const line${index + 1} = ${index + 1}`),
      ].join('\n')
      const file = makePullRequestFile({ path: 'src/quiet.ts', patch: null, additions: count, deletions: count })
      const s = yield* filesScene([file], {
        diffSettings: { wrapLines: true, hideTestFiles: false, showFileTree: false, hideWhitespaceChanges: true, sideBySide: false },
      })
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patchText)
      s.expect(inFile(file.path, Locator.attr('data-diff-whitespace-only', 'file'))).toExist()
      s.expect(Locator.attr('data-diff-more-lines')).toBeAbsent()
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(0)
      s.click(inFile(file.path, button('Show')))
      settleFocus(s)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      s.expect(Locator.attr('data-diff-lines-below')).toHaveText('2 more lines below')
      s.expect(Locator.attr('data-show-more-lines')).toHaveText('Show 2 more lines')
    }),
  )

  it.effect('focuses the block under the line when Show the next one is pressed by someone who cannot comment', () =>
    Effect.gen(function* () {
      const big = bigPatch(2100)
      const thread = makeReviewThread({ id: 'thread-far', path: 'src/big.ts', line: 2050, side: 'new', comments: [] })
      const noReviewRights = makePullRequestActivity({
        permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false },
        threads: [thread],
      })
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 0 })
      const s = yield* filesScene([file], { activity: noReviewRights })
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, big)
      s.expect(Locator.attr('data-show-next-line')).toHaveText('Show the next one')
      s.click(Locator.attr('data-show-next-line'))
      expect(focusKeyOf(s)).toBe(DiffSpotUnderRef.at(diffSpotUnderKeyOf(file.path, 0, 2049)).key)
      settleFocus(s)
      s.expect(inFile(file.path, Locator.attr('data-pr-thread', 'thread-far'))).toExist()
    }),
  )

  it.effect('keeps focus on the file head only when Show more lines makes the button disappear', () =>
    Effect.gen(function* () {
      const big = bigPatch(5000)
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 0 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, big)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      s.click(Locator.attr('data-show-more-lines'))
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(4000)
      expect(s.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus')).toBe(false)
      s.expect(Locator.attr('data-diff-lines-below')).toHaveText('1,000 more lines below')
      s.click(Locator.attr('data-show-more-lines'))
      expect(focusKeyOf(s)).toBe(FileHeadRef.at(file.path).key)
      settleFocus(s)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(5000)
      s.expect(Locator.attr('data-show-more-lines')).toBeAbsent()
    }),
  )

  it.effect('stretches chosen lines with Line below past the last drawn line and keeps the bar and its actions', () =>
    Effect.gen(function* () {
      const big = bigPatch(2100)
      const noReviewRights = makePullRequestActivity({
        permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false },
      })
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 0 })
      const s = yield* filesScene([file], { activity: noReviewRights })
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, big)
      s.expect(Locator.attr('data-pr-choose-lines-hint')).toExist()
      s.click(button('Choose line 2000'))
      settleFocus(s)
      const bar = Locator.attr('data-pr-chosen-lines-bar')
      s.expect(bar).toExist()
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      s.click(Locator.inside(bar, button('Line below')))
      settleFocus(s)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2100)
      s.expect(bar).toExist()
      s.expect(Locator.inside(bar, Locator.attr('data-pr-add-lines', 'bar'))).toExist()
      s.expect(Locator.inside(bar, button('Line above'))).toExist()
      s.expect(Locator.inside(bar, button('Line below'))).toExist()
      s.expect(Locator.inside(bar, button('Clear'))).toExist()
    }),
  )

  it.effect('colours both pages when two Load more answers arrive before the first page colours finish', () =>
    Effect.gen(function* () {
      const tonePatch = '@@ -1 +1 @@\n-const a = 1\n+const a = 2'
      const first = makePullRequestFile({ path: 'src/first.ts', patch: tonePatch, additions: 1, deletions: 1 })
      const page4 = makePullRequestFile({ path: 'src/page4.ts', patch: tonePatch, additions: 1, deletions: 1 })
      const page5 = makePullRequestFile({ path: 'src/page5.ts', patch: tonePatch, additions: 1, deletions: 1 })
      let s = yield* filesScene([first], { truncated: true })

      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: foundFiles([page4], FIXTURE_HEAD_SHA, true),
        }),
      )
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 5,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: foundFiles([page5], FIXTURE_HEAD_SHA, false),
        }),
      )
      s = yield* resolveMoreHighlight(s, null)
      s = yield* resolveMoreHighlight(s, null)
      expect(s.all(inFile(page4.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
      expect(s.all(inFile(page5.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
    }),
  )

  it.effect('keeps later page colours when the first files finish colouring afterwards', () =>
    Effect.gen(function* () {
      const tonePatch = '@@ -1 +1 @@\n-const a = 1\n+const a = 2'
      const first = makePullRequestFile({ path: 'src/first.ts', patch: tonePatch, additions: 1, deletions: 1 })
      const later = makePullRequestFile({ path: 'src/later.ts', patch: tonePatch, additions: 1, deletions: 1 })
      let s = yield* filesScene([first], { truncated: true, pendingTones: true })
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: foundFiles([later], FIXTURE_HEAD_SHA, false),
        }),
      )
      s = yield* resolveMoreHighlight(s, null)
      expect(s.all(inFile(later.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
      s = yield* resolvePullHighlight(s)
      expect(s.all(inFile(first.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
      expect(s.all(inFile(later.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
    }),
  )

  it.effect('keeps later page colours of one commit when its first files finish colouring afterwards', () =>
    Effect.gen(function* () {
      const commitSha = '2222222222222222222222222222222222222222'
      const parentSha = '1'.repeat(40)
      const tonePatch = '@@ -1 +1 @@\n-const a = 1\n+const a = 2'
      const first = makePullRequestFile({ path: 'src/first.ts', patch: tonePatch, additions: 1, deletions: 1 })
      const later = makePullRequestFile({ path: 'src/later.ts', patch: tonePatch, additions: 1, deletions: 1 })
      let s = yield* filesScene([makePullRequestFile({ path: 'README.md' })])
      pickCommitScene(s, commitSha, [first], parentSha, true)
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedMoreCommitFiles({
            pullRequest: target,
            sha: commitSha,
            page: 4,
            output: {
              _tag: 'Found',
              commitFiles: { sha: commitSha, parentSha, isMerge: false, files: [later], truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            } satisfies PullRequestCommitFilesOutput,
          }),
        }),
      )
      s = yield* resolveMoreHighlight(s, commitSha)
      expect(s.all(inFile(later.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
      s = yield* resolveCommitHighlight(s, commitSha)
      expect(s.all(inFile(first.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
      expect(s.all(inFile(later.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
    }),
  )

  it.effect('keeps a loaded diff of a later page loaded and coloured after a same-head re-read dropped it from the first list', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const other = makePullRequestFile({ path: 'src/other.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([file])
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patch)
      s.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt() })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles([other], FIXTURE_HEAD_SHA, true) }))
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      settleViewed(s)
      s.expect(inFile(file.path, Locator.attr('data-diff-file'))).toBeAbsent()

      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: foundFiles([file], FIXTURE_HEAD_SHA, false),
        }),
      )
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightMorePullRequestFiles')).toBe(true)
      const withTones = yield* resolveMoreHighlight(s, null)
      withTones.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
      expect(withTones.all(inFile(file.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
    }),
  )

  it.effect('keeps a commit loaded diff loaded and coloured when a later commit page carries it plain', () =>
    Effect.gen(function* () {
      const commitSha = '2222222222222222222222222222222222222222'
      const parentSha = '1'.repeat(40)
      const file = makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })
      const laterFile = makePullRequestFile({ path: 'src/other.ts', patch: null, additions: 1, deletions: 1 })
      const s = yield* filesScene([makePullRequestFile({ path: 'README.md' })])
      pickCommitScene(s, commitSha, [file], parentSha, true)
      const args = pressLoad(s, file.path)
      yield* answerLoadedEffect(s, args, patch)
      s.click(button('All changes'))
      settleAllViewed(s)

      pickCommitScene(s, commitSha, [laterFile], parentSha, true)
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedMoreCommitFiles({
            pullRequest: target,
            sha: commitSha,
            page: 4,
            output: {
              _tag: 'Found',
              commitFiles: { sha: commitSha, parentSha, isMerge: false, files: [file], truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            } satisfies PullRequestCommitFilesOutput,
          }),
        }),
      )
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightMorePullRequestFiles')).toBe(true)
      const withTones = yield* resolveMoreHighlight(s, commitSha)
      withTones.expect(inFile(file.path, Locator.attr('data-diff-patch'))).toExist()
      expect(withTones.all(inFile(file.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
    }),
  )

  it.effect('keeps later pages and the loaded diff after a same-head re-read compares the first list without loaded patches', () =>
    Effect.gen(function* () {
      const first = Array.from({ length: 300 }, (_, index) =>
        makePullRequestFile({
          path: `src/f${index}.ts`,
          patch: null,
          additions: index === 0 ? 1 : 0,
          deletions: index === 0 ? 1 : 0,
        }),
      )
      const loaded = first[0]!
      const page4 = Array.from({ length: 100 }, (_, index) => makePullRequestFile({ path: `src/g${index}.ts`, patch: null, additions: 0, deletions: 0 }))
      const s = yield* filesScene(first, { truncated: true })
      const args = pressLoad(s, loaded.path)
      yield* answerLoadedEffect(s, args, patch)
      s.expect(inFile(loaded.path, Locator.attr('data-diff-patch'))).toExist()
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: foundFiles(page4, FIXTURE_HEAD_SHA, true),
        }),
      )
      expect(s.all(Locator.attr('data-diff-file'))).toHaveLength(400)

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt() })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles(first, FIXTURE_HEAD_SHA, true) }))
      if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/HighlightPullRequestFiles')) {
        s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: {} }))
      }
      settleViewed(s)
      expect(s.all(Locator.attr('data-diff-file'))).toHaveLength(400)
      expect(s.all(inFile(loaded.path, Locator.attr('data-diff-patch')))).toHaveLength(1)
      expect(s.all(inFile(loaded.path, Locator.attr('data-tone'))).length).toBeGreaterThan(0)
    }),
  )

  it.effect('ignores a first files highlight result for another diff key', () =>
    Effect.gen(function* () {
      const tonePatch = '@@ -1 +1 @@\n-const a = 1\n+const a = 2'
      const file = makePullRequestFile({ path: 'src/tone.ts', patch: tonePatch, additions: 1, deletions: 1 })
      const s = yield* filesScene([file], { pendingTones: true })
      const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/HighlightPullRequestFiles')
      expect(entry).toBeDefined()
      const args = yield* Schema.decodeUnknownEffect(SourcesArgs)(entry!.command.args)
      const tones = yield* highlightToneSources(args.sources)
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones, diffKey: 'another-key' }))
      expect(s.all(inFile(file.path, Locator.attr('data-tone')))).toHaveLength(0)
    }),
  )

  it.effect('ignores later all-changes highlight results for another diff key', () =>
    Effect.gen(function* () {
      const tonePatch = '@@ -1 +1 @@\n-const a = 1\n+const a = 2'
      const first = makePullRequestFile({ path: 'src/first.ts', patch: null, additions: 0, deletions: 0 })
      const later = makePullRequestFile({ path: 'src/later.ts', patch: tonePatch, additions: 1, deletions: 1 })
      const s = yield* filesScene([first], { truncated: true })
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({
          pullRequest: target,
          page: 4,
          expectedHeadSha: FIXTURE_HEAD_SHA,
          output: foundFiles([later], FIXTURE_HEAD_SHA, false),
        }),
      )
      const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/HighlightMorePullRequestFiles')
      expect(entry).toBeDefined()
      const args = yield* Schema.decodeUnknownEffect(MoreSourcesArgs)(entry!.command.args)
      const tones = yield* highlightToneSources(args.sources)
      s.resolve(HighlightMorePullRequestFiles, PullRequestDetailPanelMessage.CompletedMorePullRequestFiles({ tones, commitSha: null, diffKey: 'another-key' }))
      expect(s.all(inFile(later.path, Locator.attr('data-tone')))).toHaveLength(0)
    }),
  )

  it.effect('ignores a commit first highlight result for another diff key', () =>
    Effect.gen(function* () {
      const commitSha = '2222222222222222222222222222222222222222'
      const tonePatch = '@@ -1 +1 @@\n-const a = 1\n+const a = 2'
      const file = makePullRequestFile({ path: 'src/tone.ts', patch: tonePatch, additions: 1, deletions: 1 })
      const s = yield* filesScene([makePullRequestFile({ path: 'README.md' })])
      pickCommitScene(s, commitSha, [file], '1'.repeat(40))
      const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/HighlightPullRequestCommitFiles')
      expect(entry).toBeDefined()
      const args = yield* Schema.decodeUnknownEffect(CommitSourcesArgs)(entry!.command.args)
      const tones = yield* highlightToneSources(args.sources)
      s.resolve(
        HighlightPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.HighlightedCommitFiles({ sha: commitSha, tones, diffKey: 'another-key' }),
        }),
      )
      expect(s.all(inFile(file.path, Locator.attr('data-tone')))).toHaveLength(0)
    }),
  )

  it.effect('ignores later one-commit highlight results for another diff key', () =>
    Effect.gen(function* () {
      const commitSha = '2222222222222222222222222222222222222222'
      const parentSha = '1'.repeat(40)
      const tonePatch = '@@ -1 +1 @@\n-const a = 1\n+const a = 2'
      const initial = makePullRequestFile({ path: 'src/initial.ts', patch: null, additions: 0, deletions: 0 })
      const later = makePullRequestFile({ path: 'src/later.ts', patch: tonePatch, additions: 1, deletions: 1 })
      const s = yield* filesScene([makePullRequestFile({ path: 'README.md' })])
      pickCommitScene(s, commitSha, [initial], parentSha, true)
      s.click(Locator.attr('data-load-more-files'))
      s.resolve(
        ReadMorePullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedMoreCommitFiles({
            pullRequest: target,
            sha: commitSha,
            page: 4,
            output: {
              _tag: 'Found',
              commitFiles: { sha: commitSha, parentSha, isMerge: false, files: [later], truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            } satisfies PullRequestCommitFilesOutput,
          }),
        }),
      )
      const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/HighlightMorePullRequestFiles')
      expect(entry).toBeDefined()
      const args = yield* Schema.decodeUnknownEffect(MoreSourcesArgs)(entry!.command.args)
      const tones = yield* highlightToneSources(args.sources)
      s.resolve(HighlightMorePullRequestFiles, PullRequestDetailPanelMessage.CompletedMorePullRequestFiles({ tones, commitSha, diffKey: 'another-key' }))
      expect(s.all(inFile(later.path, Locator.attr('data-tone')))).toHaveLength(0)
    }),
  )
})
