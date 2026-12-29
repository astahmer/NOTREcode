import '../../support/no-network.ts'
import { Component } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Schema } from 'effect'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { PullRequestReviewWrite } from '../../../src/domain/pull-request-review.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import {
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
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { KeepDiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-commands.ts'
import { FilesChanged } from '../../../src/ui/pull-request-detail/pull-request-files-view.ts'
import { changedImagesKeyOf } from '../../../src/ui/pull-request-detail/changed-images-state.ts'
import type { PatchExpansionState } from '../../../src/ui/pull-request-detail/patch-expansion-state.ts'
import { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestFiles,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { ReadPullRequestCommitFiles, ReadPullRequestCommits } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import type { ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { initialChosenLinesState } from '../../../src/ui/pull-request-handoff/chosen-lines-state.ts'
import { initialReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { noReviewPermissions, reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import type { ReviewContext } from '../../../src/ui/pull-request-review/review-context.ts'
import { initialReactorsState } from '../../../src/ui/pull-request-reactors/reactor-state.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'

const target = makePullRequestTarget(7)
const head = '1111111111111111111111111111111111111111'
const detail = makePullRequestDetail({ number: 7, changeSize: { additions: 4, deletions: 3, changedFiles: 1 }, headSha: head })
const mixedPath = 'src/mixed.ts'
const mixedPatch = [
  '@@ -1,7 +1,8 @@',
  ' export const queue = {',
  '-  retries: 3,',
  '-  timeout: 1000,',
  '+  retries: 5,',
  '+  timeout: 2000,',
  "+  policy: 'exponential',",
  "   name: 'queue',",
  '   enabled: true,',
  '-  legacy: true,',
  '+  legacy: false,',
  ' }',
].join('\n')
const mixedFile = makePullRequestFile({ path: mixedPath, patch: mixedPatch, additions: 4, deletions: 3 })
const pairPatch =
  '@@ -1,6 +1,7 @@\n const top = 1\n-old two\n-old three\n+new two\n+new three\n+new four\n const middle = 1\n-  spaced old\n+spaced old\n const end = 1'
const commitSha = '2222222222222222222222222222222222222222'
const commitParentSha = '3333333333333333333333333333333333333333'
const queueMerges: LinkedThread = { threadId: ThreadId.make('t1'), title: 'Queue merges', linkedAt: DateTime.makeUnsafe('2026-12-13T09:00:00Z') }

const foundFiles = (files: ReadonlyArray<PullRequestFile>, truncated = false): PullRequestFilesOutput => ({
  _tag: 'Found',
  files: { headSha: head, files, truncated },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})

interface SceneReads {
  readonly detail?: PullRequestDetail | undefined
  readonly activity?: ReturnType<typeof makePullRequestActivity> | undefined
  readonly drafts?: ReviewDrafts | undefined
  readonly linkedThreads?: ReadonlyArray<LinkedThread> | undefined
}

const summarySceneWith = (diffSettings?: DiffSettings, reads: SceneReads = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
        params: writePullRequestPanelParams(target),
        ...(diffSettings === undefined ? null : { diffSettings }),
      }),
    )
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(reads.detail ?? detail),
      ...(reads.activity === undefined ? null : { activity: reads.activity }),
      ...(reads.drafts === undefined ? null : { drafts: reads.drafts }),
      ...(reads.linkedThreads === undefined ? null : { linkedThreads: reads.linkedThreads }),
    })
  })

const ReadArgs = Schema.Struct({ pullRequest: PullRequestTarget, readSeq: Schema.Int, afterWrite: Schema.Int })

const settleViewed = (s: Effect.Success<ReturnType<typeof summarySceneWith>>) => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')
  if (entry === undefined) {
    return s
  }
  const args = Schema.decodeUnknownSync(ReadArgs)(entry.command.args)
  return s.resolve(
    ReadPullRequestViewedFiles.make(args),
    PullRequestDetailPanelMessage.GotViewedFilesMessage({
      message: ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: args.pullRequest,
        readSeq: args.readSeq,
        afterWrite: args.afterWrite,
        output: { _tag: 'Found', viewedFiles: { headSha: head, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
      }),
    }),
  )
}

const tonedFiles = (files: ReadonlyArray<PullRequestFile>) =>
  Effect.map(highlightToneSources(toneSourcesOf(files)), tones => PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones }))

const filesSceneWith = (diffSettings: DiffSettings | undefined, files: ReadonlyArray<PullRequestFile>, reads: SceneReads = {}) =>
  Effect.gen(function* () {
    const opening = yield* summarySceneWith(diffSettings, reads)

    const activity = reads.activity ?? makePullRequestActivity({ headSha: head })
    const listed = settleActivityRead(opening.click(HtmlLocator.role('button', { name: /^Files changed/u })), activity)
    const viewed = settleViewed(listed)
    const read = viewed.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: foundFiles(files) }))
    return toneSourcesOf(files).length === 0 ? read : read.resolve(HighlightPullRequestFiles, yield* tonedFiles(files))
  })

const sideBySideSettings = (overrides: Partial<DiffSettings> = {}): DiffSettings => ({
  wrapLines: true,
  hideTestFiles: false,
  hideWhitespaceChanges: false,
  showFileTree: false,
  sideBySide: true,
  ...overrides,
})
const unifiedSettings = (overrides: Partial<DiffSettings> = {}): DiffSettings => ({ ...sideBySideSettings(overrides), sideBySide: false })

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const textbox = (name: string | RegExp) => HtmlLocator.role('textbox', { name })
const inFile = (path: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-diff-file', path), locator)
const focused = [HtmlCommand.Focus, { found: true }] as const
const shiftClick = { button: 0, x: 0, y: 0, shift: true, ctrl: false, alt: false, meta: false, pointerType: 'mouse' } as const
const mouseDown = { ...shiftClick, shift: false }
const dragKeyOf = (path: string, ref: { readonly side: 'old' | 'new'; readonly line: number }) =>
  `line-drag:${JSON.stringify(path)},${JSON.stringify(ref.side)},${ref.line}`
const dragNewRef = (line: number) => ({ side: 'new' as const, line })
const dragOldRef = (line: number) => ({ side: 'old' as const, line })

type Scene = Effect.Success<ReturnType<typeof filesSceneWith>>

const cellSummary = (s: Scene, path: string) =>
  s.all(inFile(path, Locator.attr('data-diff-sbs-cell'))).map(node => ({
    column: node.attrs?.['data-diff-sbs-side'],
    visual: node.attrs?.['data-diff-line'],
    empty: node.attrs?.['data-diff-sbs-empty'] === '',
    rowSide: node.attrs?.['data-diff-row-side'],
    rowLine: node.attrs?.['data-diff-row-line'],
    commented: node.attrs?.['data-diff-commented'] === '',
    text: Locator.textOf(node),
  }))

const WriteReviewArgs = Schema.Struct({ pullRequest: PullRequestTarget, write: PullRequestReviewWrite })

const settleReviewWrite = (s: Scene, write: PullRequestReviewWrite) =>
  s.resolve(
    WritePullRequestReview,
    PullRequestDetailPanelMessage.GotReviewMessage({
      message: ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'Not confirmed' } }),
    }),
  )

const submitReview = (s: Scene) => {
  s.click(button('Add to review'))
  s.click(button(/^Submit review \(1\)$/u))
  s.submit(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form')))
  const entry = s.current.pending.find(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')
  if (entry === undefined) {
    return undefined
  }
  const args = Schema.decodeUnknownSync(WriteReviewArgs)(entry.command.args)
  settleReviewWrite(s, args.write)
  return args
}

const commentOn = (label: string) => (s: Scene) => {
  s.click(button(label)).resolve(...focused)
  s.type(textbox(label), 'Same words')
}

const lineAnchor = (side: 'old' | 'new', line: number) => ({ path: mixedPath, start: null, end: { side, line } })

const submittedComment = (sideBySide: boolean, action: (s: Scene) => void, patch: string = mixedPatch, hideWhitespaceChanges = false) =>
  Effect.gen(function* () {
    const file = makePullRequestFile({ path: mixedPath, patch, additions: 4, deletions: 3 })
    const s = yield* filesSceneWith((sideBySide ? sideBySideSettings : unifiedSettings)({ hideWhitespaceChanges }), [file])

    action(s)
    return submitReview(s)
  })

const dragRange = (
  s: Scene,
  options: {
    readonly path?: string
    readonly fromLabel: string
    readonly from: { readonly side: 'old' | 'new'; readonly line: number }
    readonly to: { readonly side: 'old' | 'new'; readonly line: number }
    readonly label: string
    readonly body: string
  },
) => {
  const path = options.path ?? mixedPath
  s.fire(button(options.fromLabel), 'pointerdown', mouseDown)
  s.subscription(dragKeyOf(path, options.from), reviewing(ReviewMessage.MovedLineDrag({ ref: options.to })))
    .subscription(dragKeyOf(path, options.from), reviewing(ReviewMessage.ReleasedLineDrag({ to: options.to, overPressedButton: false })))
    .resolve(...focused)
  s.type(textbox(options.label), options.body)
}

const inBar = (locator: Locator.Locator) => Locator.inside(Locator.attr('data-pr-chosen-lines-bar'), locator)

const settleFocus = (s: Scene) => {
  while (s.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus')) {
    s.resolve(...focused)
  }
  return s
}

const anchorAt = (line: number) => ({ path: 'src/big.ts', start: null, end: { side: 'new' as const, line } })
const bigContextPatch = (count: number) =>
  [
    `@@ -1,${count - 1} +1,${count} @@`,
    ...Array.from({ length: count - 1 }, (_, index) => ` const line${index + 1} = ${index + 1}`),
    '+const extra = true',
  ].join('\n')

const chooseCommit = (s: Scene, files: ReadonlyArray<PullRequestFile>, sha: string = commitSha) => {
  s.click(Locator.attr('data-pr-commit-chooser'))
    .expectExact(ReadPullRequestCommits.make({ pullRequest: target }))
    .resolve(
      ReadPullRequestCommits,
      PullRequestDetailPanelMessage.GotCommitsMessage({
        message: CommitsMessage.LoadedCommits({
          pullRequest: target,
          output: {
            _tag: 'Found',
            commits: { headSha: head, commits: [makePullRequestCommit({ sha, message: 'Mixed commit' })], truncated: false },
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
          commitFiles: { sha, parentSha: commitParentSha, isMerge: false, files, truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      }),
    }),
  )
}

const chooseLine = (s: Scene, label: string, shift = false) => {
  if (shift) {
    s.fire(button(label), 'click', shiftClick)
  } else {
    s.click(button(label))
  }
  if (s.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus')) {
    s.resolve(...focused)
  }
}

const handedOff = (sideBySide: boolean, hideWhitespaceChanges: boolean, pick: (s: Scene) => void) =>
  Effect.gen(function* () {
    const commitFile = makePullRequestFile({ path: 'NOTES', patch: pairPatch, additions: 4, deletions: 3 })
    const s = yield* filesSceneWith((sideBySide ? sideBySideSettings : unifiedSettings)({ hideWhitespaceChanges }), [makePullRequestFile()], {
      linkedThreads: [queueMerges],
    })

    chooseCommit(s, [commitFile])
    pick(s)
    s.click(inBar(button(/^Add (?:line|lines) to thread$/u))).expectExact(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
    s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [queueMerges] } }))
    const events = [...s.current.emitted]
    const first = events[0]
    if (first === undefined) {
      throw new Error('expected a handoff event')
    }
    s.emitted(first, ...events.slice(1))
    return events
  })

const harnessActivity = {
  _tag: 'Found' as const,
  activity: makePullRequestActivity({ headSha: head }),
  receivedAtMillis: PAGE_RECEIVED_AT,
  refetchFailure: null,
}

const harnessContext = (settings: DiffSettings): ReviewContext => ({
  handoffView: null,
  reactors: initialReactorsState,
  review: initialReviewState,
  facts: {
    headSha: head,
    shownHeadSha: head,
    newestHeadSha: head,
    detailHeadSha: head,
    detailReading: false,
    pullRequestOpen: true,
    dialogOpen: false,
    loadingNewCommits: false,
    viewerApproved: false,
    diffOnScreen: true,
    verdicts: [],
    diff: { _tag: 'Read', files: [mixedFile] },
    filesTruncated: false,
    filesAtLimit: false,
    newCommits: 'none',
  },
  shownDiff: { _tag: 'AllChanges', headSha: head },
  chosenLines: initialChosenLinesState,
  diffSettings: settings,
  revealedWhitespace: [],
  pullRequest: target,
  pullRequestUrl: 'https://github.com/octo-org/octo-repo/pull/7',
  newCommits: 'none',
  newestHeadSha: head,
  permissions: noReviewPermissions,
  nowMillis: PAGE_RECEIVED_AT,
  reviewRightsFailure: null,
  loadFailure: null,
  diffFailure: null,
  refusalNamesLoadedCommit: false,
})

const LayoutHarness = (initial: DiffSettings, narrow = false) =>
  Html.component({
    name: 'SideBySideLayoutHarness',
    model: Schema.Struct({ settings: DiffSettings, narrow: Schema.Boolean }),
    message: PullRequestDetailPanelMessage,
  }).make({
    init: () => ({ settings: initial, narrow }),
    update: ($, message) => {
      switch (message._tag) {
        case 'ChangedDiffSettings':
          return $.evolve({ settings: message.settings })
        case 'MeasuredFileTreeLayout':
          return message.diffNarrow === undefined ? $.evolve({}) : $.evolve({ narrow: message.diffNarrow })
        default:
          return $.evolve({})
      }
    },
    view: (h, model) =>
      h.div.children(
        h.div.children(
          h.button
            .attr('type', 'button')
            .attr('data-test-layout-narrow', '')
            .on('click', PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: false, diffNarrow: true }))
            .children('Narrow diff column'),
          h.button
            .attr('type', 'button')
            .attr('data-test-layout-wide', '')
            .on('click', PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact: false, diffNarrow: false }))
            .children('Wide diff column'),
        ),
        FilesChanged(h, {
          display: { _tag: 'Found', files: { files: [mixedFile], truncated: false }, refetchFailure: null },
          folds: {},
          tones: {},
          diffSettings: model.settings,
          revealedFiles: [],
          revealedWhitespace: [],
          activity: harnessActivity,
          context: harnessContext(model.settings),
          toggleFile: (path, open) => PullRequestDetailPanelMessage.ToggledFile({ path, open }),
          toggleAllFiles: (open, paths) => PullRequestDetailPanelMessage.ToggledAllFiles({ open, ...(paths === undefined ? null : { paths }) }),
          showReview: false,
          layoutNarrow: model.narrow,
        }),
      ),
  })

const CapturingFiles = (settings: DiffSettings) =>
  Html.component({
    name: 'SideBySideCapturingFiles',
    model: Schema.Struct({ captured: Schema.String }),
    message: PullRequestDetailPanelMessage,
  }).make({
    init: () => ({ captured: '' }),
    update: ($, message) => (message._tag === 'GotReviewMessage' ? $.evolve({ captured: JSON.stringify(message.message) }) : $.evolve({})),
    view: (h, model) =>
      h.div.children(
        h.pre.attr('data-test-captured', '').children(model.captured),
        FilesChanged(h, {
          display: { _tag: 'Found', files: { files: [mixedFile], truncated: false }, refetchFailure: null },
          folds: {},
          tones: {},
          diffSettings: settings,
          revealedFiles: [],
          revealedWhitespace: [],
          activity: harnessActivity,
          context: {
            ...harnessContext(settings),
            permissions: { comment: true, verdicts: ['comment'], requestReviewers: false, approvalCounts: false },
          },
          toggleFile: (path, open) => PullRequestDetailPanelMessage.ToggledFile({ path, open }),
          toggleAllFiles: (open, paths) => PullRequestDetailPanelMessage.ToggledAllFiles({ open, ...(paths === undefined ? null : { paths }) }),
          showReview: true,
        }),
      ),
  })

const expandedFile = makePullRequestFile({
  path: 'src/expanded.ts',
  patch: '@@ -11,2 +11,3 @@\n const same = 11\n-const oldChanged = 12\n+const changed = 12\n+const extra = 13',
  additions: 2,
  deletions: 1,
})
const expandedText = [
  ...Array.from({ length: 10 }, (_, index) => `const line${index + 1} = ${index + 1}`),
  'const same = 11',
  'const changed = 12',
  'const extra = 13',
].join('\n')
const expandedDiffKey = changedImagesKeyOf(target, { _tag: 'AllChanges', headSha: head }, null)
const expandedState: PatchExpansionState = {
  diffKey: expandedDiffKey,
  files: { [expandedFile.path]: { _tag: 'Ready', text: expandedText, openings: { '0': { top: 0, bottom: 0, all: true } }, tones: {} } },
}

const ExpandedFiles = (settings: DiffSettings) =>
  Html.component({
    name: 'SideBySideExpandedFiles',
    model: Schema.Null,
    message: PullRequestDetailPanelMessage,
  }).make({
    init: () => null,
    update: $ => $.model,
    view: h =>
      FilesChanged(h, {
        display: { _tag: 'Found', files: { files: [expandedFile], truncated: false }, refetchFailure: null },
        folds: {},
        tones: {},
        diffSettings: settings,
        diffOptionsOpen: false,
        revealedFiles: [],
        revealedWhitespace: [],
        activity: harnessActivity,
        context: harnessContext(settings),
        patchExpansion: expandedState,
        toggleFile: (path, open) => PullRequestDetailPanelMessage.ToggledFile({ path, open }),
        toggleAllFiles: (open, paths) => PullRequestDetailPanelMessage.ToggledAllFiles({ open, ...(paths === undefined ? null : { paths }) }),
        showReview: false,
      }),
  })

const opened = (sideBySide: boolean, label: string, side: 'old' | 'new', line: number) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CapturingFiles(sideBySide ? sideBySideSettings() : unifiedSettings()), {})

    s.click(button(label))
    const captured = Locator.textOf(s.get(Locator.attr('data-test-captured')))
    const raw: unknown = JSON.parse(captured)
    const message = Schema.decodeUnknownSync(ReviewMessage)(raw)
    expect(message._tag).toBe('OpenedField')
    if (message._tag !== 'OpenedField' || message.field._tag !== 'Line') {
      throw new Error('expected an opened line field')
    }
    const anchor = { path: mixedPath, start: null, end: { side, line } }
    expect(message.field.anchor).toEqual(anchor)
    const hunk = parseUnifiedPatch(mixedPatch)[0]
    if (hunk === undefined) {
      throw new Error('expected a hunk')
    }
    expect(message.field.quote).toEqual(quotedLinesAt([hunk], anchor))
    return { anchor: message.field.anchor, quote: message.field.quote }
  })

describe('Pull request panel: side by side diffs', () => {
  it.effect('draws unchanged lines on both sides, pairs removed and added lines, and hatches an empty leftover', () =>
    Effect.gen(function* () {
      const s = yield* filesSceneWith(sideBySideSettings(), [mixedFile])
      s.expect(inFile(mixedPath, Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-layout', 'side-by-side')
      s.expect(inFile(mixedPath, Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-wrap', 'on')
      expect(s.all(inFile(mixedPath, Locator.attr('data-diff-sbs-row')))).toHaveLength(8)
      const cells = cellSummary(s, mixedPath)
      expect(cells).toHaveLength(16)
      expect(cells[0]).toMatchObject({ column: 'old', visual: 'context', rowSide: 'new', rowLine: '1', text: '1export const queue = {' })
      expect(cells[1]).toMatchObject({ column: 'new', visual: 'context', rowSide: 'new', rowLine: '1', text: '1export const queue = {' })
      expect(cells[2]).toMatchObject({ column: 'old', visual: 'removed', rowSide: 'old', rowLine: '2', text: '2−  retries: 3,' })
      expect(cells[3]).toMatchObject({ column: 'new', visual: 'added', rowSide: 'new', rowLine: '2', text: '2+  retries: 5,' })
      expect(cells[6]).toMatchObject({ column: 'old', empty: true })
      expect(cells[7]).toMatchObject({ column: 'new', visual: 'added', rowSide: 'new', rowLine: '4' })
      expect(cells[8]).toMatchObject({ column: 'old', visual: 'context', rowSide: 'new', rowLine: '5', text: "4  name: 'queue'," })
      expect(cells[9]).toMatchObject({ column: 'new', visual: 'context', rowSide: 'new', rowLine: '5', text: "5  name: 'queue'," })
    }),
  )

  it.effect('gives really blank changed and unchanged lines both cells and their comment buttons in both wrap modes', () =>
    Effect.gen(function* () {
      const blankPatch = [
        '@@ -1,8 +1,8 @@',
        ' const before = 1',
        ' ',
        '-const gone = 1',
        '-',
        '+const fresh = 1',
        ' const kept = 2',
        ' ',
        '-const changed = 1',
        '+const changed = 2',
        '+',
        ' const tail = 3',
      ].join('\n')
      const file = makePullRequestFile({ path: mixedPath, patch: blankPatch, additions: 3, deletions: 3 })
      for (const wrapLines of [true, false]) {
        const s = yield* filesSceneWith(sideBySideSettings({ wrapLines }), [file])
        expect(s.all(inFile(mixedPath, Locator.attr('data-diff-sbs-row')))).toHaveLength(9)
        const cells = cellSummary(s, mixedPath)
        expect(cells).toHaveLength(18)
        expect(cells.filter(cell => cell.rowLine === '2' && !cell.empty && cell.text === '2')).toHaveLength(2)
        expect(cells.some(cell => cell.column === 'old' && cell.visual === 'removed' && cell.rowLine === '4' && cell.text === '4−')).toBe(true)
        expect(cells.some(cell => cell.column === 'new' && cell.visual === 'added' && cell.rowLine === '7' && cell.text === '7+')).toBe(true)
        expect(cells.some(cell => cell.column === 'new' && cell.empty)).toBe(true)
        expect(cells.some(cell => cell.column === 'old' && cell.empty)).toBe(true)
        const tabStops = s.all(inFile(mixedPath, Locator.attr('data-diff-sbs-cell'))).map(node => node.attrs?.['tabindex'] ?? null)
        expect(tabStops.every(tabIndex => tabIndex === (wrapLines ? null : '-1'))).toBe(true)
        s.expect(button('Comment on removed line 4')).toExist()
        s.expect(button('Comment on line 7')).toExist()
      }
    }),
  )

  it.effect('uses one full width column for a file with only added or only removed lines', () =>
    Effect.gen(function* () {
      const added = makePullRequestFile({
        path: 'src/new.ts',
        status: 'added',
        patch: '@@ -0,0 +1,2 @@\n+export const fresh = true\n+export const ready = true',
        additions: 2,
        deletions: 0,
      })
      const removed = makePullRequestFile({
        path: 'src/old.ts',
        status: 'removed',
        patch: '@@ -1,2 +0,0 @@\n-export const old = true\n-export const gone = true',
        additions: 0,
        deletions: 2,
      })
      const s = yield* filesSceneWith(sideBySideSettings(), [added, removed])
      expect(s.all(inFile('src/new.ts', Locator.attr('data-diff-sbs-row'))).map(node => node.attrs?.['data-diff-sbs-single'])).toEqual(['new', 'new'])
      s.expect(inFile('src/new.ts', Locator.attr('data-diff-sbs-side', 'old'))).toBeAbsent()
      expect(
        s.all(inFile('src/new.ts', Locator.attr('data-diff-sbs-cell'))).map(node => [node.attrs?.['data-diff-sbs-side'], node.attrs?.['data-diff-line']]),
      ).toEqual([
        ['new', 'added'],
        ['new', 'added'],
      ])
      expect(s.all(inFile('src/old.ts', Locator.attr('data-diff-sbs-row'))).map(node => node.attrs?.['data-diff-sbs-single'])).toEqual(['old', 'old'])
      s.expect(inFile('src/old.ts', Locator.attr('data-diff-sbs-side', 'new'))).toBeAbsent()
      expect(
        s.all(inFile('src/old.ts', Locator.attr('data-diff-sbs-cell'))).map(node => [node.attrs?.['data-diff-sbs-side'], node.attrs?.['data-diff-line']]),
      ).toEqual([
        ['old', 'removed'],
        ['old', 'removed'],
      ])
    }),
  )

  it.effect('cuts a line over 1,000 characters on each side and keeps its comment quote whole', () =>
    Effect.gen(function* () {
      const longOld = `const old = '${'a'.repeat(5200)}'`
      const longNew = `const next = '${'b'.repeat(5200)}'`
      const patch = `@@ -1 +1 @@\n-${longOld}\n+${longNew}`
      const file = makePullRequestFile({ path: 'src/long.ts', patch, additions: 1, deletions: 1 })
      const s = yield* filesSceneWith(sideBySideSettings(), [file])
      const cells = cellSummary(s, file.path)
      expect(cells[0]?.text).toContain('… 4,214 more characters')
      expect(cells[1]?.text).toContain('… 4,215 more characters')
      s.click(button('Comment on removed line 1')).resolve(...focused)
      const hunk = parseUnifiedPatch(patch)[0]
      if (hunk === undefined) {
        throw new Error('expected hunk')
      }
      const quoted = quotedLinesAt([hunk], { path: file.path, start: null, end: { side: 'old', line: 1 } })
      expect(quoted?.lines[0]).toBe(longOld)
      s.type(textbox('Comment on removed line 1'), 'Is this cut?')
      const args = submitReview(s)
      expect(args).toMatchObject({
        write: {
          _tag: 'SubmitReview',
          comments: [{ anchor: { path: file.path, start: null, end: { side: 'old', line: 1 } }, body: 'Is this cut?' }],
        },
      })
    }),
  )

  it.effect('switches layout from the toolbar with a click, remembers it, and follows another panel', () =>
    Effect.gen(function* () {
      const s = yield* filesSceneWith(unifiedSettings(), [mixedFile])
      const group = Locator.attr('data-pr-diff-layout-switch')
      s.expect(group).toHaveAttribute('role', 'group')
      s.expect(group).toHaveAttribute('aria-label', 'Diff layout')
      s.expect(button('Unified')).toHaveAttribute('aria-pressed', 'true')
      s.expect(button('Side by side')).toHaveAttribute('aria-pressed', 'false')
      s.expect(button('Side by side')).toHaveAttribute('data-tip', 'Side by side')
      s.expect(button('Unified')).toHaveAttribute('data-tip', 'Unified')
      s.expect(inFile(mixedPath, Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-layout', 'unified')

      s.click(button('Side by side')).expectExact(
        KeepDiffSettings.make({
          settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: true },
        }),
      )
      s.expect(inFile(mixedPath, Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-layout', 'side-by-side')
      s.expect(button('Side by side')).toHaveAttribute('aria-pressed', 'true')
      s.resolve(KeepDiffSettings, Component.noop)

      s.click(button('Unified')).expectExact(
        KeepDiffSettings.make({
          settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        }),
      )
      s.expect(inFile(mixedPath, Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-layout', 'unified')
      s.resolve(KeepDiffSettings, Component.noop)

      s.subscription(
        'diff-settings-changes',
        PullRequestDetailPanelMessage.ReceivedDiffSettings({
          settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: true },
        }),
      )
      s.expect(inFile(mixedPath, Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-layout', 'side-by-side')
      expect(s.current.pending.some(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings')).toBe(false)
    }),
  )

  it.effect('sends the same review comment for an added, removed or unchanged line in both layouts', () =>
    Effect.gen(function* () {
      for (const [label, side, line] of [
        ['Comment on line 2', 'new', 2],
        ['Comment on removed line 2', 'old', 2],
        ['Comment on line 1', 'new', 1],
      ] as const) {
        const unified = yield* submittedComment(false, commentOn(label))
        const sideBySide = yield* submittedComment(true, commentOn(label))
        expect(sideBySide).toEqual(unified)
        expect(sideBySide).toMatchObject({
          write: { _tag: 'SubmitReview', comments: [{ anchor: { path: mixedPath, start: null, end: { side, line } } }] },
        })
      }
    }),
  )

  it.effect('sends the same review comment for ranges inside the right column, from left to right, across an unequal run and across hidden whitespace', () =>
    Effect.gen(function* () {
      const cases = [
        {
          hideWhitespaceChanges: false,
          run: (s: Scene) =>
            dragRange(s, {
              fromLabel: 'Comment on line 2',
              from: dragNewRef(2),
              to: dragNewRef(3),
              label: 'Comment on lines 2 to 3',
              body: 'Right column range',
            }),
        },
        {
          hideWhitespaceChanges: false,
          run: (s: Scene) =>
            dragRange(s, {
              fromLabel: 'Comment on removed line 2',
              from: dragOldRef(2),
              to: dragNewRef(3),
              label: 'Comment on lines removed 2 to 3',
              body: 'Left to right range',
            }),
        },
        {
          hideWhitespaceChanges: false,
          run: (s: Scene) =>
            dragRange(s, {
              fromLabel: 'Comment on removed line 2',
              from: dragOldRef(2),
              to: dragNewRef(4),
              label: 'Comment on lines removed 2 to 4',
              body: 'Unequal run range',
            }),
        },
        {
          hideWhitespaceChanges: true,
          run: (s: Scene) =>
            dragRange(s, {
              fromLabel: 'Comment on line 2',
              from: dragNewRef(2),
              to: dragNewRef(7),
              label: 'Comment on lines 2 to 7',
              body: 'Hidden whitespace range',
            }),
        },
      ]
      for (const trial of cases) {
        const unified = yield* submittedComment(false, trial.run, pairPatch, trial.hideWhitespaceChanges)
        const sideBySide = yield* submittedComment(true, trial.run, pairPatch, trial.hideWhitespaceChanges)
        expect(sideBySide).toEqual(unified)
      }
    }),
  )

  it.effect('marks both columns for a range across a hidden whitespace pair', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: mixedPath, patch: pairPatch, additions: 4, deletions: 3 })
      const s = yield* filesSceneWith(sideBySideSettings({ hideWhitespaceChanges: true }), [file])
      const rows = cellSummary(s, mixedPath)
      expect(rows.filter(cell => cell.visual === 'context').length).toBeGreaterThan(0)
      s.fire(button('Comment on line 2'), 'pointerdown', mouseDown)
      s.subscription(dragKeyOf(mixedPath, dragNewRef(2)), reviewing(ReviewMessage.MovedLineDrag({ ref: dragNewRef(7) })))
      const during = cellSummary(s, mixedPath)
      const matched = during.filter(cell => cell.visual === 'context' && cell.rowLine === '6')
      expect(matched).toHaveLength(2)
      expect(matched.every(cell => cell.commented)).toBe(true)
      s.subscription(dragKeyOf(mixedPath, dragNewRef(2)), reviewing(ReviewMessage.ReleasedLineDrag({ to: dragNewRef(7), overPressedButton: false }))).resolve(
        ...focused,
      )
      s.type(textbox('Comment on lines 2 to 7'), 'Across hidden')
      s.click(button('Cancel'))
    }),
  )

  it.effect('marks the removed or added line and focuses its comment box from a comment link in both layouts', () =>
    Effect.gen(function* () {
      for (const each of [lineAnchor('old', 2), lineAnchor('new', 2)]) {
        const quote = quotedLinesAt(parseUnifiedPatch(mixedPatch), each) ?? ''
        const drafts: ReviewDrafts = {
          comments: [],
          texts: [{ field: { _tag: 'Line', anchor: each, quote }, text: 'Edited remark' }],
          closedTexts: [],
          unanswered: [],
        }
        for (const settings of [unifiedSettings(), sideBySideSettings()]) {
          const s = yield* filesSceneWith(settings, [mixedFile], { drafts })
          const label = each.end.side === 'old' ? 'Comment on removed line 2' : 'Comment on line 2'
          s.expect(textbox(label)).toHaveValue('Edited remark')
          s.subscription('refetch-signals', PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedGoToComment({ anchor: each }) }))
          if (s.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus')) {
            s.resolve(...focused)
          }
          s.expect(textbox(label)).toHaveValue('Edited remark')
          if (settings.sideBySide) {
            const commented = cellSummary(s, mixedPath).filter(cell => cell.commented)
            expect(commented.some(cell => cell.column === each.end.side && cell.rowLine === '2')).toBe(true)
          } else {
            s.expect(inFile(mixedPath, Locator.attr('data-diff-commented'))).toExist()
          }
        }
      }
    }),
  )

  it.effect('draws threads on both sides of one row left side first and keeps a comment box under it', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile({ path: mixedPath, patch: mixedPatch, additions: 4, deletions: 3 })
      const thread = (id: string, side: 'old' | 'new', line: number, body: string) =>
        makeReviewThread({ id, path: mixedPath, side, line, comments: [makePullRequestComment({ id: `${id}-comment`, body })] })
      const activity = makePullRequestActivity({
        headSha: head,
        threads: [thread('thread-right', 'new', 2, 'Right side remark'), thread('thread-left', 'old', 2, 'Left side remark')],
      })
      const s = yield* filesSceneWith(sideBySideSettings(), [file], { activity })
      expect(s.all(inFile(mixedPath, Locator.attr('data-pr-thread'))).map(node => node.attrs?.['data-pr-thread'])).toEqual(['thread-left', 'thread-right'])
      s.expect(inFile(mixedPath, Locator.attr('data-pr-thread', 'thread-left'))).toHaveText(/Left side remark/u)
      s.expect(inFile(mixedPath, Locator.attr('data-pr-thread', 'thread-right'))).toHaveText(/Right side remark/u)

      s.click(button('Comment on line 2')).resolve(...focused)
      s.type(textbox('Comment on line 2'), 'New box remark')
      expect(s.all(inFile(mixedPath, Locator.attr('data-pr-thread')))).toHaveLength(2)
      s.expect(textbox('Comment on line 2')).toHaveValue('New box remark')
    }),
  )

  it.effect('shows a kept draft made in unified in side by side and sends it', () =>
    Effect.gen(function* () {
      const anchor = { path: mixedPath, start: null, end: { side: 'old' as const, line: 2 } }
      const quote = quotedLinesAt(parseUnifiedPatch(mixedPatch), anchor) ?? ''
      const drafts: ReviewDrafts = { comments: [{ anchor, quote, body: 'Kept remark' }], texts: [], closedTexts: [], unanswered: [] }
      const s = yield* filesSceneWith(unifiedSettings(), [mixedFile], { drafts })
      s.expect(inFile(mixedPath, Locator.attr('data-pr-kept-comment', 'placed'))).toHaveText(/Kept remark/u)
      s.click(button('Side by side'))
        .expectExact(
          KeepDiffSettings.make({
            settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: true },
          }),
        )
        .resolve(KeepDiffSettings, Component.noop)
      s.expect(inFile(mixedPath, Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-layout', 'side-by-side')
      s.expect(inFile(mixedPath, Locator.attr('data-pr-kept-comment', 'placed'))).toHaveText(/Kept remark/u)
      s.click(button(/^Submit review \(1\)$/u))
      s.submit(Locator.inside(Locator.attr('data-pr-submit-review'), Locator.tag('form')))
      const entry = s.current.pending.find(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')
      if (entry === undefined) {
        throw new Error('expected a review write')
      }
      const args = Schema.decodeUnknownSync(WriteReviewArgs)(entry.command.args)
      expect(args.write).toEqual({
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: '',
        comments: [{ anchor, body: 'Kept remark' }],
        expectedHeadSha: head,
      })
      settleReviewWrite(s, args.write)
    }),
  )

  it.effect('switches layout with a comment box open and a thread open without losing text, focus target or fold', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'thread-1',
        path: mixedPath,
        side: 'new',
        line: 2,
        comments: [makePullRequestComment({ id: 'comment-1', body: 'Thread remark' })],
      })
      const s = yield* filesSceneWith(unifiedSettings(), [mixedFile], { activity: makePullRequestActivity({ headSha: head, threads: [thread] }) })
      s.click(button('Comment on line 2')).resolve(...focused)
      s.type(textbox('Comment on line 2'), 'Keep this box')
      s.expect(inFile(mixedPath, Locator.attr('data-pr-thread', 'thread-1'))).toHaveText(/Thread remark/u)
      s.click(button('Side by side'))
        .expectExact(
          KeepDiffSettings.make({
            settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: true },
          }),
        )
        .resolve(KeepDiffSettings, Component.noop)
      s.expect(textbox('Comment on line 2')).toHaveValue('Keep this box')
      s.expect(inFile(mixedPath, Locator.attr('data-pr-thread', 'thread-1'))).toHaveText(/Thread remark/u)
      expect(s.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus')).toBe(false)
      s.click(button('Unified')).resolve(KeepDiffSettings, Component.noop)
      s.expect(textbox('Comment on line 2')).toHaveValue('Keep this box')
      s.expect(inFile(mixedPath, Locator.attr('data-pr-thread', 'thread-1'))).toHaveText(/Thread remark/u)
    }),
  )

  it.effect('keeps the choice on a commit and its chosen line bar when the layout switches', () =>
    Effect.gen(function* () {
      const commitFile = makePullRequestFile({ path: 'NOTES', patch: mixedPatch, additions: 4, deletions: 3 })
      const s = yield* filesSceneWith(sideBySideSettings(), [makePullRequestFile()], { linkedThreads: [queueMerges] })
      chooseCommit(s, [commitFile])
      s.expect(inFile('NOTES', Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-layout', 'side-by-side')
      expect(s.all(inFile('NOTES', Locator.attr('data-diff-sbs-row')))).toHaveLength(8)
      s.expect(Locator.attr('data-pr-diff-layout-switch')).toExist()
      chooseLine(s, 'Choose line 2')
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Line 2')
      s.click(button('Unified')).resolve(KeepDiffSettings, Component.noop)
      s.expect(inFile('NOTES', Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-layout', 'unified')
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Line 2')
      s.click(button('Side by side')).resolve(KeepDiffSettings, Component.noop)
      s.expect(inFile('NOTES', Locator.attr('data-diff-patch'))).toHaveAttribute('data-diff-layout', 'side-by-side')
      s.expect(inBar(Locator.attr('data-pr-chosen-lines-label'))).toHaveText('Line 2')
      s.expect(inBar(button('Clear'))).toExist()
    }),
  )

  it.effect('hands the same chosen lines to a linked thread for each selection in both layouts', () =>
    Effect.gen(function* () {
      const cases = [
        { hide: false, pick: (s: Scene) => chooseLine(s, 'Choose line 2') },
        { hide: false, pick: (s: Scene) => chooseLine(s, 'Choose removed line 2') },
        { hide: false, pick: (s: Scene) => chooseLine(s, 'Choose line 1') },
        {
          hide: false,
          pick: (s: Scene) => {
            chooseLine(s, 'Choose line 2')
            chooseLine(s, 'Choose line 3', true)
          },
        },
        {
          hide: false,
          pick: (s: Scene) => {
            chooseLine(s, 'Choose removed line 2')
            chooseLine(s, 'Choose line 3', true)
          },
        },
        {
          hide: false,
          pick: (s: Scene) => {
            chooseLine(s, 'Choose removed line 2')
            chooseLine(s, 'Choose line 4', true)
          },
        },
        {
          hide: true,
          pick: (s: Scene) => {
            chooseLine(s, 'Choose line 2')
            chooseLine(s, 'Choose line 7', true)
          },
        },
      ]
      for (const trial of cases) {
        const unified = yield* handedOff(false, trial.hide, trial.pick)
        const sideBySide = yield* handedOff(true, trial.hide, trial.pick)
        expect(sideBySide).toEqual(unified)
      }
    }),
  )

  it.effect('hides the switch and draws unified while the diff column is narrow, then brings side by side back when it widens', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LayoutHarness(sideBySideSettings()), {})
      const patch = inFile(mixedPath, Locator.attr('data-diff-patch'))
      s.expect(Locator.attr('data-pr-diff-layout-switch')).toExist()
      s.expect(patch).toHaveAttribute('data-diff-layout', 'side-by-side')
      s.expect(inFile(mixedPath, Locator.attr('data-diff-sbs-row'))).toExist()

      s.click(button('Narrow diff column'))
      s.expect(Locator.attr('data-pr-diff-layout-switch')).toBeAbsent()
      s.expect(patch).toHaveAttribute('data-diff-layout', 'unified')
      s.expect(Locator.attr('data-diff-sbs-row')).toBeAbsent()

      s.click(button('Wide diff column'))
      s.expect(Locator.attr('data-pr-diff-layout-switch')).toExist()
      s.expect(patch).toHaveAttribute('data-diff-layout', 'side-by-side')
      s.expect(inFile(mixedPath, Locator.attr('data-diff-sbs-row'))).toExist()

      s.click(button('Unified'))
      s.expect(patch).toHaveAttribute('data-diff-layout', 'unified')
      s.click(button('Narrow diff column'))
      s.expect(patch).toHaveAttribute('data-diff-layout', 'unified')
      s.click(button('Wide diff column'))
      s.expect(Locator.attr('data-pr-diff-layout-switch')).toExist()
      s.expect(patch).toHaveAttribute('data-diff-layout', 'unified')
      s.expect(button('Unified')).toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('draws files unified on the first drawing when the panel was already measured narrow', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LayoutHarness(sideBySideSettings(), true), {})
      const patch = inFile(mixedPath, Locator.attr('data-diff-patch'))
      s.expect(patch).toHaveAttribute('data-diff-layout', 'unified')
      s.expect(Locator.attr('data-pr-diff-layout-switch')).toBeAbsent()
      s.expect(Locator.attr('data-diff-sbs-row')).toBeAbsent()
      s.click(button('Wide diff column'))
      s.expect(Locator.attr('data-pr-diff-layout-switch')).toExist()
      s.expect(patch).toHaveAttribute('data-diff-layout', 'side-by-side')
    }),
  )

  it.effect('sends the same quote to the review for an added, removed or unchanged line in both layouts', () =>
    Effect.gen(function* () {
      for (const [label, side, line] of [
        ['Comment on line 2', 'new', 2],
        ['Comment on removed line 2', 'old', 2],
        ['Comment on line 1', 'new', 1],
      ] as const) {
        expect(yield* opened(true, label, side, line)).toEqual(yield* opened(false, label, side, line))
      }
    }),
  )

  it.effect('limits side by side hunks by hunk lines, pairs what is shown and reveals the rest without losing or repeating a line', () =>
    Effect.gen(function* () {
      const count = 1050
      const patch = [
        `@@ -1,${count} +1,${count} @@`,
        ...Array.from({ length: count }, (_, index) => `-const old${index + 1} = ${index + 1}`),
        ...Array.from({ length: count }, (_, index) => `+const next${index + 1} = ${index + 1}`),
      ].join('\n')
      const file = makePullRequestFile({ path: 'src/big.ts', patch, additions: count, deletions: count })
      const s = yield* filesSceneWith(sideBySideSettings(), [file])
      s.click(inFile(file.path, Locator.attr('aria-expanded')))
      const before = cellSummary(s, file.path)
      expect(before.filter(cell => cell.visual === 'removed')).toHaveLength(1050)
      expect(before.filter(cell => cell.visual === 'added')).toHaveLength(950)
      expect(before.filter(cell => cell.empty)).toHaveLength(100)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2000)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-sbs-row')))).toHaveLength(1050)
      s.expect(Locator.attr('data-diff-lines-below')).toHaveText('100 more lines below')
      s.expect(Locator.attr('data-show-more-lines')).toHaveText('Show 100 more lines')
      const removedTexts = before.filter(cell => cell.visual === 'removed').map(cell => cell.text)
      const addedTexts = before.filter(cell => cell.visual === 'added').map(cell => cell.text)
      expect(new Set(removedTexts).size).toBe(1050)
      expect(new Set(addedTexts).size).toBe(950)

      s.click(Locator.attr('data-show-more-lines'))
      settleFocus(s)
      const after = cellSummary(s, file.path)
      expect(after.filter(cell => cell.visual === 'removed')).toHaveLength(1050)
      expect(after.filter(cell => cell.visual === 'added')).toHaveLength(1050)
      expect(after.filter(cell => cell.empty)).toHaveLength(0)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-line')))).toHaveLength(2100)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-sbs-row')))).toHaveLength(1050)
      s.expect(Locator.attr('data-diff-more-lines')).toBeAbsent()
      expect(new Set(after.filter(cell => cell.visual === 'added').map(cell => cell.text)).size).toBe(1050)
    }),
  )

  it.effect('draws a thread, kept comment and open box beyond the 2,000 line limit when Show the next one reveals them in side by side', () =>
    Effect.gen(function* () {
      const patch = bigContextPatch(2100)
      const hunks = parseUnifiedPatch(patch)
      const drafts: ReviewDrafts = {
        comments: [{ anchor: anchorAt(2050), quote: quotedLinesAt(hunks, anchorAt(2050)) ?? '', body: 'Far down' }],
        texts: [{ field: { _tag: 'Line', anchor: anchorAt(2060), quote: quotedLinesAt(hunks, anchorAt(2060)) ?? '' }, text: 'Open box far down' }],
        closedTexts: [],
        unanswered: [],
      }
      const thread = makeReviewThread({
        id: 'thread-far',
        path: 'src/big.ts',
        side: 'new',
        line: 2070,
        comments: [makePullRequestComment({ id: 'thread-far-comment', body: 'Far thread' })],
      })
      const file = makePullRequestFile({ path: 'src/big.ts', patch, additions: 1, deletions: 0 })
      const s = yield* filesSceneWith(sideBySideSettings(), [file], { drafts, activity: makePullRequestActivity({ headSha: head, threads: [thread] }) })
      expect(s.all(inFile(file.path, Locator.attr('data-diff-sbs-row')))).toHaveLength(2000)
      s.expect(Locator.attr('data-diff-lines-below')).toHaveText('100 more lines below, with 1 discussion, 1 kept comment and 1 open box')
      s.expect(Locator.attr('data-show-next-line')).toHaveText('Show the next one')
      s.expect(inFile(file.path, Locator.attr('data-pr-thread', 'thread-far'))).toBeAbsent()
      s.click(Locator.attr('data-show-next-line'))
      settleFocus(s)
      expect(s.all(inFile(file.path, Locator.attr('data-diff-sbs-row')))).toHaveLength(2100)
      s.expect(Locator.attr('data-diff-more-lines')).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-pr-kept-comment', 'placed'))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-pr-thread', 'thread-far'))).toHaveText(/Far thread/u)
      s.expect(inFile(file.path, HtmlLocator.role('textbox', { name: 'Comment on line 2060' }))).toHaveValue('Open box far down')
    }),
  )

  it.effect('draws expanded unchanged lines on both sides with no comment button', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ExpandedFiles(sideBySideSettings()), {})
      const opened = inFile(expandedFile.path, Locator.attr('data-diff-opened-lines', JSON.stringify([expandedFile.path, 0, 'all'])))
      s.expect(opened).toExist()
      expect(s.all(Locator.inside(opened, Locator.attr('data-diff-sbs-row')))).toHaveLength(10)
      expect(s.all(Locator.inside(opened, Locator.attr('data-diff-sbs-cell')))).toHaveLength(20)
      expect(s.all(Locator.inside(opened, Locator.attr('data-diff-sbs-side', 'old'))).map(node => node.attrs?.['data-diff-line'])).toEqual(
        Array.from({ length: 10 }, () => 'context'),
      )
      expect(s.all(Locator.inside(opened, Locator.attr('data-diff-sbs-side', 'new'))).map(node => node.attrs?.['data-diff-line'])).toEqual(
        Array.from({ length: 10 }, () => 'context'),
      )
      s.expect(Locator.inside(opened, Locator.attr('data-pr-line-button'))).toBeAbsent()
      const cells = s.all(Locator.inside(opened, Locator.attr('data-diff-sbs-cell'))).map(node => Locator.textOf(node))
      expect(cells[0]).toBe('1const line1 = 1')
      expect(cells[1]).toBe('1const line1 = 1')
      expect(cells[18]).toBe('10const line10 = 10')
      expect(cells[19]).toBe('10const line10 = 10')
    }),
  )
})
