import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { Component } from '@effect/ui'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Schema } from 'effect'
import { ChangedImageShownDiff } from '../../../src/contracts/pull-request-image-contract.ts'
import type { PullRequestChangedImageOutput, PullRequestChangedImageSide } from '../../../src/contracts/pull-request-image-contract.ts'
import type { PullRequestCommitFilesOutput, PullRequestCommitsOutput } from '../../../src/contracts/pull-request-commits-contract.ts'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestCommit } from '../../../src/domain/pull-request-commits.ts'
import type { ChangedImageUnavailableReason } from '../../../src/domain/pull-request-image.ts'
import { PullRequestFileStatus, RepositoryFilePath } from '../../../src/domain/pull-request-files.ts'
import type { PullRequestFile } from '../../../src/domain/pull-request-files.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
} from '../../support/pull-request-fixtures.ts'
import { ReadPullRequestCommitFiles, ReadPullRequestCommits } from '../../../src/ui/pull-request-commits/commits-commands.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { ChangedImageMessage } from '../../../src/ui/pull-request-detail/changed-image-message.ts'
import { ReadPullRequestChangedImage } from '../../../src/ui/pull-request-detail/changed-image-commands.ts'
import { DrawChangedImage } from '../../../src/ui/pull-request-detail/changed-image-view.ts'
import { KeepDiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-commands.ts'
import type { DiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-storage.ts'
import {
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import {
  gotChangedImageMessage,
  gotViewedFilesMessage,
  PullRequestDetailPanelMessage,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'

const detail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: FIXTURE_HEAD_SHA,
  changeSize: { additions: 120, deletions: 8, changedFiles: 3 },
})
const pushedDetail = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  headSha: pushedHead,
  changeSize: { additions: 120, deletions: 8, changedFiles: 3 },
})

const activityAt = (sha = FIXTURE_HEAD_SHA): PullRequestActivity => makePullRequestActivity({ headSha: sha })

const filesOutput = (files: ReadonlyArray<PullRequestFile>, headSha = FIXTURE_HEAD_SHA) => ({
  _tag: 'Found' as const,
  files: { files, headSha, truncated: false },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})

const imageBytes = (value: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, value])
const imageSide = (value: number, byteSize = 12_288): PullRequestChangedImageSide => ({
  _tag: 'Image',
  mediaType: 'image/png',
  bytes: imageBytes(value),
  byteSize,
})
const absent: PullRequestChangedImageSide = { _tag: 'Absent' }
const unavailable = (reason: ChangedImageUnavailableReason): PullRequestChangedImageSide => ({ _tag: 'Unavailable', reason })
const foundImage = (before: PullRequestChangedImageSide, after: PullRequestChangedImageSide): PullRequestChangedImageOutput => ({
  _tag: 'Found',
  before,
  after,
})

const imageFile = (overrides: Partial<PullRequestFile> = {}): PullRequestFile =>
  makePullRequestFile({ path: 'assets/logo.png', previousPath: null, status: 'modified', additions: 0, deletions: 0, patch: null, ...overrides })

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const inFile = (path: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-diff-file', path), locator)
const focused = [HtmlCommand.Focus, { found: true }] as const

const summaryScene = (diffSettings?: DiffSettings) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(
      ReadPullRequestPanelParams,
      PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
        params: writePullRequestPanelParams(target),
        ...(diffSettings === undefined ? null : { diffSettings }),
      }),
    )
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: activityAt() })
  })

const settleViewedRead = (s: Effect.Success<ReturnType<typeof summaryScene>>, headSha = FIXTURE_HEAD_SHA) =>
  s.resolve(
    ReadPullRequestViewedFiles,
    PullRequestDetailPanelMessage.GotViewedFilesMessage({
      message: ViewedFilesMessage.LoadedViewedFiles({
        pullRequest: target,
        readSeq: 1,
        afterWrite: 0,
        output: { _tag: 'Found', viewedFiles: { headSha, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
      }),
    }),
  )

const filesScene = (files: ReadonlyArray<PullRequestFile>, headSha = FIXTURE_HEAD_SHA, diffSettings?: DiffSettings) =>
  Effect.gen(function* () {
    const s = yield* summaryScene(diffSettings)
    s.click(button(/^Files changed/u))
    settleActivityRead(s, activityAt(headSha))
    s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput(files, headSha) }))
    const sources = toneSourcesOf(files)
    if (sources.length > 0) {
      s.resolve(HighlightPullRequestFiles, PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) }))
    }

    return settleViewedRead(s, headSha)
  })

type Scene = Effect.Success<ReturnType<typeof filesScene>>

const ReadArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  shownDiff: ChangedImageShownDiff,
  path: RepositoryFilePath,
  previousPath: Schema.NullOr(RepositoryFilePath),
  status: PullRequestFileStatus,
  diffKey: Schema.String,
})
type ReadArgs = typeof ReadArgs.Type

const pendingImageReads = (s: Scene): ReadonlyArray<ReadArgs> =>
  s.current.pending.flatMap(entry =>
    entry.command.name === 'pr-cockpit/ReadPullRequestChangedImage' ? [Schema.decodeUnknownSync(ReadArgs)(entry.command.args)] : [],
  )

const pendingImageRead = (s: Scene, path: string): ReadArgs | null => pendingImageReads(s).findLast(args => args.path === path) ?? null

const pressShowImage = (s: Scene, path: string) => {
  s.click(inFile(path, Locator.attr('data-show-image')))
  s.resolve(...focused)
  const args = pendingImageRead(s, path)
  if (args === null) {
    throw new Error(`expected a pending image read for ${path}`)
  }
  return args
}

const answerImage = (s: Scene, path: string, output: PullRequestChangedImageOutput) => {
  const args = pendingImageRead(s, path)
  if (args === null) {
    throw new Error(`expected a pending image read for ${path}`)
  }
  return s.resolve(ReadPullRequestChangedImage.make(args), gotChangedImageMessage(ChangedImageMessage.Loaded({ diffKey: args.diffKey, path, output })))
}

const hasPending = (s: Scene, name: string): boolean => s.current.pending.some(entry => entry.command.name === name)

const commitsOutput = (commits: ReadonlyArray<PullRequestCommit>): PullRequestCommitsOutput => ({
  _tag: 'Found',
  commits: { headSha: commits.at(-1)?.sha ?? '', commits, truncated: false },
  fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
})

describe('Pull request panel: changed images', () => {
  it.effect('hides a test image and shows it again with its image still read', () =>
    Effect.gen(function* () {
      const file = imageFile({ path: 'tests/__snapshots__/a.png', status: 'added' })
      const s = yield* filesScene([makePullRequestFile(), file], FIXTURE_HEAD_SHA, {
        wrapLines: true,
        hideTestFiles: true,
        hideWhitespaceChanges: false,
        showFileTree: false,
        sideBySide: false,
      })
      s.expect(Locator.attr('data-diff-file', file.path)).toBeAbsent().expect(Locator.attr('data-pr-test-files-hidden')).toHaveText(', 1 test file hidden')
      expect(hasPending(s, 'pr-cockpit/ReadPullRequestChangedImage')).toBe(false)

      s.click(Locator.attr('data-pr-test-files-show'))
      s.resolve(KeepDiffSettings, Component.noop)
      s.expect(Locator.attr('data-diff-file', file.path)).toExist().expect(Locator.attr('data-pr-test-files-hidden')).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-show-image'))).toExist()
      pressShowImage(s, file.path)
      answerImage(s, file.path, foundImage(absent, imageSide(2)))
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'after'))).toExist()
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:test-after', width: 32, height: 20 })
      s.expect(inFile(file.path, Locator.tag('img'))).toHaveCount(1)
    }),
  )

  it.effect('asks for no image before the press, shows Show image where a binary has no diff, and keeps the diff of an SVG below it', () =>
    Effect.gen(function* () {
      const svg = makePullRequestFile({
        path: 'assets/logo.svg',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: '@@ -1 +1 @@\n-<svg/>\n+<svg><rect/></svg>',
      })
      const s = yield* filesScene([imageFile({ path: 'assets/logo.png', status: 'added' }), svg])

      expect(hasPending(s, 'pr-cockpit/ReadPullRequestChangedImage')).toBe(false)
      s.expect(inFile('assets/logo.png', Locator.attr('data-show-image'))).toExist()
      s.expect(inFile('assets/logo.png', Locator.attr('data-diff-missing'))).toBeAbsent()
      s.expect(inFile('assets/logo.svg', Locator.attr('data-show-image'))).toExist()
      s.expect(inFile('assets/logo.svg', Locator.attr('data-diff-patch'))).toExist()
      s.expect(inFile('assets/logo.svg', Locator.attr('data-changed-image-area', 'assets/logo.svg'))).toExist()
      const showStyle = s.all(inFile('assets/logo.png', Locator.attr('data-show-image')))[0]?.attrs?.['style']
      expect(showStyle).toContain('align-self:flex-start')
      expect(showStyle).toContain('width:fit-content')
    }),
  )

  it.effect('shows loading in place of the button, focuses the area, then draws both sides without larger-than-real images', () =>
    Effect.gen(function* () {
      const file = imageFile()
      const s = yield* filesScene([file])

      const args = pressShowImage(s, file.path)
      expect(args).toEqual({
        pullRequest: target,
        shownDiff: { _tag: 'AllChanges', headSha: FIXTURE_HEAD_SHA },
        path: file.path,
        previousPath: null,
        status: 'modified',
        diffKey: `github.com/octo-org/octo-repo#7|main|all:${FIXTURE_HEAD_SHA}`,
      })
      s.expect(inFile(file.path, Locator.attr('data-changed-image-loading', file.path))).toHaveAttribute('aria-busy', 'true')
      s.expect(inFile(file.path, Locator.attr('data-show-image'))).toBeAbsent()

      answerImage(s, file.path, foundImage(imageSide(1), imageSide(2)))
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'before'))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'after'))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-changed-image-meta', 'before'))).toHaveText('12 KB')
      s.expect(inFile(file.path, Locator.attr('data-changed-image-meta', 'after'))).toHaveText('12 KB')
      s.expectMount(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }))
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }), { url: 'blob:before', width: 640, height: 480 })
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:after', width: 32, height: 20 })
      s.expect(inFile(file.path, Locator.tag('img'))).toHaveCount(2)
      s.expect(inFile(file.path, Locator.attr('data-changed-image-meta', 'before'))).toHaveText('640 × 480, 12 KB')
      s.expect(inFile(file.path, Locator.attr('data-changed-image-meta', 'after'))).toHaveText('32 × 20, 12 KB')
      const images = s.all(inFile(file.path, Locator.tag('img')))
      expect(images.map(node => [node.attrs?.['alt'], node.attrs?.['src'], node.attrs?.['width'], node.attrs?.['height']])).toEqual([
        ['assets/logo.png, before', 'blob:before', '640', '480'],
        ['assets/logo.png, after', 'blob:after', '32', '20'],
      ])
      expect(images[0]?.attrs?.['style']).toContain('min(100%, 640px, calc(480px * 640 / 480))')
      expect(images[0]?.attrs?.['style']).toContain('height:auto')
      expect(images[0]?.attrs?.['style']).toContain('aspect-ratio:640 / 480')
      expect(images[1]?.attrs?.['style']).toContain('min(100%, 32px, calc(480px * 32 / 20))')
      const subscriptions = s.current.subscriptions()
      expect(subscriptions.some(key => key.startsWith('changed-image-url:') && key.includes('blob:before'))).toBe(true)
      expect(subscriptions.some(key => key.startsWith('changed-image-url:') && key.includes('blob:after'))).toBe(true)
    }),
  )

  it.effect('shows one frame for an added image, and shows one failed side with Try again, which reads both sides again', () =>
    Effect.gen(function* () {
      const added = imageFile({ path: 'assets/added.png', status: 'added' })
      const addedScene = yield* filesScene([added])
      pressShowImage(addedScene, added.path)
      answerImage(addedScene, added.path, foundImage(absent, imageSide(2)))
      addedScene.expect(inFile(added.path, Locator.attr('data-changed-image-frame', 'before'))).toBeAbsent()
      addedScene.expect(inFile(added.path, Locator.attr('data-changed-image-frame', 'after'))).toExist()
      addedScene.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:added', width: 32, height: 20 })

      const flaky = imageFile({ path: 'assets/flaky.png' })
      const s = yield* filesScene([flaky])
      pressShowImage(s, flaky.path)
      answerImage(s, flaky.path, foundImage(unavailable('merge-base'), imageSide(2)))
      s.expect(inFile(flaky.path, Locator.attr('data-changed-image-error', 'before'))).toHaveText(
        'The common base commit could not be read, so this side cannot be shown.',
      )
      s.expect(inFile(flaky.path, Locator.attr('data-changed-image-frame', 'after'))).toExist()
      s.expect(inFile(flaky.path, Locator.attr('data-changed-image-canvas', 'before'))).toHaveText(
        'The common base commit could not be read, so this side cannot be shown.',
      )
      s.expect(inFile(flaky.path, Locator.attr('data-retry-image', flaky.path))).toExist()
      const retryStyle = s.all(inFile(flaky.path, Locator.attr('data-retry-image')))[0]?.attrs?.['style']
      expect(retryStyle).toContain('align-self:flex-start')
      expect(retryStyle).toContain('width:fit-content')
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:after-1', width: 32, height: 20 })

      s.click(inFile(flaky.path, Locator.attr('data-retry-image')))
      s.resolve(...focused)
      expect(pendingImageRead(s, flaky.path)).not.toBeNull()
      s.expect(inFile(flaky.path, Locator.attr('data-changed-image-loading', flaky.path))).toHaveAttribute('aria-busy', 'true')
      answerImage(s, flaky.path, foundImage(imageSide(1), imageSide(2)))
      s.expect(inFile(flaky.path, Locator.attr('data-changed-image-error', 'before'))).toBeAbsent()
      s.expect(inFile(flaky.path, Locator.attr('data-changed-image-frame', 'before'))).toExist()
      s.expect(inFile(flaky.path, Locator.attr('data-retry-image', flaky.path))).toBeAbsent()
      s.expectMount(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }))
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }), { url: 'blob:before-2', width: 24, height: 16 })
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:after-2', width: 32, height: 20 })
      s.expect(inFile(flaky.path, Locator.tag('img'))).toHaveCount(2)
    }),
  )

  it.effect('keeps images read while the same diff is shown, and forgets them when new commits load', () =>
    Effect.gen(function* () {
      const file = imageFile()
      const s = yield* filesScene([file])
      pressShowImage(s, file.path)
      answerImage(s, file.path, foundImage(imageSide(1), imageSide(2)))
      s.expect(inFile(file.path, Locator.attr('data-changed-images', file.path))).toExist()
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }), { url: 'blob:before', width: 24, height: 16 })
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:after', width: 32, height: 20 })

      s.click(inFile(file.path, Locator.attr('aria-expanded'))).click(inFile(file.path, Locator.attr('aria-expanded')))
      s.expect(inFile(file.path, Locator.attr('data-changed-images', file.path))).toExist()
      s.expect(inFile(file.path, Locator.tag('img'))).toHaveCount(2)
      expect(hasPending(s, 'pr-cockpit/ReadPullRequestChangedImage')).toBe(false)

      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s, activityAt(pushedHead))
      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: activityAt(pushedHead) })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([file], pushedHead) }))
      s.expect(inFile(file.path, Locator.attr('data-changed-images', file.path))).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-show-image', file.path))).toExist()
      expect(s.current.subscriptions().some(key => key.startsWith('changed-image-url:') && key.includes('blob:before'))).toBe(false)
      s.resolve(
        ReadPullRequestViewedFiles,
        gotViewedFilesMessage(
          ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: target,
            readSeq: 2,
            afterWrite: 0,
            output: { _tag: 'Found', viewedFiles: { headSha: pushedHead, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
          }),
        ),
      )
      const args = pressShowImage(s, file.path)
      expect(args.shownDiff).toEqual({ _tag: 'AllChanges', headSha: pushedHead })
      answerImage(s, file.path, foundImage(unavailable('missing'), absent))
    }),
  )

  it.effect('says a failed read in one sentence and reads again when Try again is pressed', () =>
    Effect.gen(function* () {
      const file = imageFile({ path: 'assets/broken.png' })
      const s = yield* filesScene([file])
      const args = pressShowImage(s, file.path)
      s.resolve(
        ReadPullRequestChangedImage.make(args),
        gotChangedImageMessage(ChangedImageMessage.Failed({ diffKey: args.diffKey, path: file.path, message: 'NOTREcode is not reachable' })),
      )
      s.expect(inFile(file.path, Locator.attr('data-changed-image-failure', file.path))).toHaveText('NOTREcode is not reachable')
      s.expect(inFile(file.path, Locator.attr('data-retry-image', file.path))).toExist()

      s.click(inFile(file.path, Locator.attr('data-retry-image')))
      s.resolve(...focused)
      expect(pendingImageRead(s, file.path)).not.toBeNull()
      answerImage(s, file.path, foundImage(imageSide(1), imageSide(2)))
      s.expect(inFile(file.path, Locator.attr('data-changed-image-failure', file.path))).toBeAbsent()
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'before'))).toExist()
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }), { url: 'blob:retry-before', width: 24, height: 16 })
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:retry-after', width: 32, height: 20 })
    }),
  )

  it.effect('keeps the missing-patch note beside the image area for too-large and moved-unchanged image files', () =>
    Effect.gen(function* () {
      const s = yield* filesScene([
        imageFile({ path: 'assets/big.png', additions: 300, deletions: 0, status: 'modified' }),
        imageFile({ path: 'assets/new-name.png', previousPath: 'assets/old-name.png', status: 'renamed' }),
        imageFile({ path: 'assets/added.png', status: 'added' }),
      ])
      s.expect(inFile('assets/big.png', Locator.attr('data-show-image'))).toExist()
      s.expect(inFile('assets/big.png', Locator.attr('data-diff-missing'))).toHaveAttribute('data-diff-missing', 'too-large')
      s.expect(inFile('assets/new-name.png', Locator.attr('data-show-image'))).toExist()
      s.expect(inFile('assets/new-name.png', Locator.attr('data-diff-missing'))).toHaveAttribute('data-diff-missing', 'moved-unchanged')
      s.expect(inFile('assets/added.png', Locator.attr('data-show-image'))).toExist()
      s.expect(inFile('assets/added.png', Locator.attr('data-diff-missing'))).toBeAbsent()
    }),
  )

  it.effect('shows one sentence and Try again when an image cannot be decoded', () =>
    Effect.gen(function* () {
      const file = imageFile({ path: 'assets/broken.png' })
      const s = yield* filesScene([file])
      pressShowImage(s, file.path)
      answerImage(s, file.path, foundImage(imageSide(1), imageSide(2)))
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }), null)
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:ok', width: 32, height: 20 })
      s.expect(inFile(file.path, Locator.attr('data-changed-image-error', 'before'))).toHaveText('This image could not be shown.')
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'before'))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-retry-image', file.path))).toExist()
      s.expect(inFile(file.path, Locator.tag('img'))).toHaveCount(1)
    }),
  )

  it.effect('keeps two different files’ image reads pending at once', () =>
    Effect.gen(function* () {
      const first = imageFile({ path: 'assets/first.png' })
      const second = imageFile({ path: 'assets/second.png' })
      const s = yield* filesScene([first, second])
      pressShowImage(s, first.path)
      pressShowImage(s, second.path)
      const reads = pendingImageReads(s)
      expect(reads.map(args => [args.path, args.diffKey])).toEqual([
        [first.path, `github.com/octo-org/octo-repo#7|main|all:${FIXTURE_HEAD_SHA}`],
        [second.path, `github.com/octo-org/octo-repo#7|main|all:${FIXTURE_HEAD_SHA}`],
      ])
      for (const args of reads) {
        s.resolve(
          ReadPullRequestChangedImage.make(args),
          gotChangedImageMessage(ChangedImageMessage.Failed({ diffKey: args.diffKey, path: args.path, message: 'stop' })),
        )
      }
    }),
  )

  it.effect('asks the same path again at once in another diff and ignores the old diff’s late answer', () =>
    Effect.gen(function* () {
      const file = imageFile({ path: 'assets/logo.png' })
      const s = yield* filesScene([file])
      const oldArgs = pressShowImage(s, file.path)
      const oldCommand = ReadPullRequestChangedImage.make(oldArgs)

      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s, activityAt(pushedHead))
      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: activityAt(pushedHead) })
      s.resolve(ReadPullRequestFiles, PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ output: filesOutput([file], pushedHead) }))
      s.resolve(
        ReadPullRequestViewedFiles,
        gotViewedFilesMessage(
          ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: target,
            readSeq: 2,
            afterWrite: 0,
            output: { _tag: 'Found', viewedFiles: { headSha: pushedHead, states: {}, truncated: false }, fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT) },
          }),
        ),
      )

      const newArgs = pressShowImage(s, file.path)
      expect(newArgs.diffKey).not.toBe(oldArgs.diffKey)
      expect(pendingImageReads(s).map(args => [args.path, args.diffKey])).toEqual([
        [file.path, oldArgs.diffKey],
        [file.path, newArgs.diffKey],
      ])

      s.resolve(
        oldCommand,
        gotChangedImageMessage(ChangedImageMessage.Loaded({ diffKey: oldArgs.diffKey, path: file.path, output: foundImage(imageSide(1), imageSide(2)) })),
      )
      s.expect(inFile(file.path, Locator.attr('data-changed-image-loading', file.path))).toHaveAttribute('aria-busy', 'true')
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'before'))).toBeAbsent()
      s.expect(inFile(file.path, Locator.tag('img'))).toBeAbsent()

      answerImage(s, file.path, foundImage(imageSide(1), imageSide(2)))
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'before'))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'after'))).toExist()
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }), { url: 'blob:new-before', width: 24, height: 16 })
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:new-after', width: 32, height: 20 })
    }),
  )

  it.effect('keeps one-commit images when new all-changes commits load, since the shown commit diff stays', () =>
    Effect.gen(function* () {
      const commitSha = '2222222222222222222222222222222222222222'
      const parentSha = '1111111111111111111111111111111111111111'
      const file = imageFile({ path: 'assets/badge.png' })
      const s = yield* filesScene([makePullRequestFile({ path: 'README.md' })])
      const commit = makePullRequestCommit({ sha: commitSha, message: 'Update the image' })
      const files: PullRequestCommitFilesOutput = {
        _tag: 'Found',
        commitFiles: { sha: commitSha, parentSha, isMerge: false, files: [file], truncated: false },
        fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
      }
      s.click(Locator.attr('data-pr-commit-chooser'))
      s.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsOutput([commit]) }),
        }),
      )
      s.expectMount(MoveFocusWithArrows({}))
      s.click(Locator.attr('data-pr-commit', commitSha))
      s.resolve(
        ReadPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: commitSha, output: files }),
        }),
      )
      pressShowImage(s, file.path)
      answerImage(s, file.path, foundImage(imageSide(1), imageSide(2)))
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }), { url: 'blob:one-before', width: 24, height: 16 })
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:one-after', width: 32, height: 20 })
      s.expect(inFile(file.path, Locator.tag('img'))).toHaveCount(2)

      s.subscription('pull-request-detail-timer:"github.com/octo-org/octo-repo#7"', PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(pushedDetail, PAGE_RECEIVED_AT + 1000) }),
      )
      settleActivityRead(s, activityAt(pushedHead))
      s.click(button('Load new commits')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(pushedDetail), activity: activityAt(pushedHead) })
      s.resolve(
        ReadPullRequestFiles,
        PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
          output: filesOutput([makePullRequestFile({ path: 'README.md', patch: null, additions: 0, deletions: 0 })], pushedHead),
        }),
      )
      const pushedCommit = makePullRequestCommit({ sha: pushedHead, message: 'Pushed commit' })
      s.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsOutput([commit, pushedCommit]) }),
        }),
      )
      s.expect(inFile(file.path, Locator.attr('data-changed-images', file.path))).toExist()
      s.expect(inFile(file.path, Locator.tag('img'))).toHaveCount(2)
    }),
  )

  it.effect('reads images in the one-commit diff against that commit and its parent', () =>
    Effect.gen(function* () {
      const commitSha = '2222222222222222222222222222222222222222'
      const parentSha = '1111111111111111111111111111111111111111'
      const file = imageFile({ path: 'assets/badge.png' })
      const s = yield* filesScene([makePullRequestFile({ path: 'README.md' })])
      const commit = makePullRequestCommit({ sha: commitSha, message: 'Update the image' })
      const files: PullRequestCommitFilesOutput = {
        _tag: 'Found',
        commitFiles: { sha: commitSha, parentSha, isMerge: false, files: [file], truncated: false },
        fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
      }
      s.click(Locator.attr('data-pr-commit-chooser'))
      s.resolve(
        ReadPullRequestCommits,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsOutput([commit]) }),
        }),
      )
      s.expectMount(MoveFocusWithArrows({}))
      s.click(Locator.attr('data-pr-commit', commitSha))
      s.resolve(
        ReadPullRequestCommitFiles,
        PullRequestDetailPanelMessage.GotCommitsMessage({
          message: CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: commitSha, output: files }),
        }),
      )
      const args = pressShowImage(s, file.path)
      expect(args.shownDiff).toEqual({ _tag: 'OneCommit', sha: commitSha, parentSha })
      answerImage(s, file.path, foundImage(imageSide(1), imageSide(2)))
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'before'))).toExist()
      s.expect(inFile(file.path, Locator.attr('data-changed-image-frame', 'after'))).toExist()
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(1) }), { url: 'blob:one-before', width: 24, height: 16 })
      s.mounted(DrawChangedImage({ mediaType: 'image/png', bytes: imageBytes(2) }), { url: 'blob:one-after', width: 32, height: 20 })
      s.expect(inFile(file.path, Locator.tag('img'))).toHaveCount(2)
    }),
  )
})
