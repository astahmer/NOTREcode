import '../../support/no-network.ts'
import { Component } from '@effect/ui'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { DateTime, Effect, Option } from 'effect'
import {
  makePullRequestActivity,
  makePullRequestCheck,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
} from '../../support/pull-request-fixtures.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { PullRequestChecksUnreadable } from '../../../src/ui/queries/get-pull-request-checks.ts'
import { PullRequestDetailUnreadable } from '../../../src/ui/queries/get-pull-request-detail.ts'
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
import {
  CheckPullRequestDetailAge,
  CopyPullRequestLink,
  HighlightPullRequestFiles,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
  RestoreReviewDrafts,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { KeepDiffSettings } from '../../../src/ui/pull-request-detail/diff-settings-commands.ts'
import { highlightToneSources, toneSourcesOf } from '../../../src/ui/pull-request-detail/pull-request-file-tones.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { readPullRequestPanelParams, writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { displayPullRequestChecks, displayPullRequestDetail, linkedThreadsOf } from '../../../src/ui/pull-request-detail/pull-request-detail-view.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const otherDetail = makePullRequestDetail({ number: 8, title: 'Another pull request' })
const formerThread = { threadId: ThreadId.make('t7'), title: 'Queue merges', linkedAt: DateTime.makeUnsafe('2026-12-13T09:00:00Z') }

const reads = [
  ReadPullRequestDetail.make({ pullRequest: target }),
  ReadPullRequestChecks.make({ pullRequest: target }),
  ReadPullRequestLinkedThreads.make({ pullRequest: target }),
  ReadPullRequestActivity.make({ pullRequest: target }),
] as const

const openedReads = [...reads, RestoreReviewDrafts.make({ pullRequest: target })] as const

const subscriptionsOn = (checksEveryMillis: number) => [
  'refetch-signals',
  'diff-settings-changes',
  '@effect/ui/html/window:"focus"',
  'pull-request-detail-timer:"github.com/octo-org/octo-repo#7"',
  `pull-request-checks-timer:"github.com/octo-org/octo-repo#7",${checksEveryMillis}`,
  'conversation-choice:"github.com/octo-org/octo-repo#7"',
]

const restoredSubscriptionsOn = (checksEveryMillis: number) => [
  ...subscriptionsOn(checksEveryMillis),
  'review-drafts-changes:"github.com/octo-org/octo-repo#7"',
  String.raw`keep-review-drafts:"github.com/octo-org/octo-repo#7","{\"comments\":[],\"texts\":[],\"closedTexts\":[],\"unanswered\":[]}"`,
]

const restoredStory = (params: Readonly<Record<string, string>> = writePullRequestPanelParams(target)) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params }))
    if (Option.isSome(readPullRequestPanelParams(params))) {
      s.expectExact(...openedReads)
    }
    return s
  })

const loadedStory = () =>
  Effect.gen(function* () {
    const s = yield* restoredStory()

    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), checks: makeFoundChecksPage([makePullRequestCheck()]) })
  })

describe('PullRequestDetailPanel story', () => {
  it.effect('reads the pull request from its params before it asks for anything, then reads its detail, checks and linked threads', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.expectExact(ReadPullRequestPanelParams)
      expect(s.subscriptions).toEqual([])

      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      expect(s.model.target).toEqual(target)
      s.expectExact(...openedReads)
      expect(s.model.detail).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.checks).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.linkedThreads).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.subscriptions).toEqual(subscriptionsOn(60_000))

      settleDetailReads(s, { detail: makeFoundDetailPage(detail) })
      expect(s.subscriptions).toEqual(restoredSubscriptionsOn(45_000))
      expect(s.model.detail).toEqual({ _tag: 'Success', value: makeFoundDetailPage(detail), waiting: false })
      expect(s.model.linkedThreads).toEqual({ _tag: 'Success', value: { threads: [] }, waiting: false })
      s.expectNone()
    }),
  )

  it.effect('forgets the former pull request while the next one is read, and sends no action until it arrives', () =>
    Effect.gen(function* () {
      const s = yield* restoredStory()
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detail),
        checks: makeFoundChecksPage([makePullRequestCheck({ name: 'former check' })]),
        linkedThreads: [formerThread],
        activity: makePullRequestActivity(),
      })
      expect(displayPullRequestDetail({ restored: s.model.restored, openedPullRequest: s.model.target, result: s.model.detail })).toMatchObject({
        _tag: 'Found',
        found: { detail },
      })

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.target).toEqual(otherTarget)
      expect(s.model.tabTitle).toBeNull()
      expect(s.model.detail).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.checks).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.linkedThreads).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.activity).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.files).toEqual({ _tag: 'Initial', waiting: false })
      expect(s.model.newestHead).toBeNull()
      expect(s.model.heldHead).toBeNull()
      expect(s.model.action).toEqual({ running: null, outcome: null, lastAction: null })
      expect(s.model.mergeDialog).toBeNull()
      expect(displayPullRequestDetail({ restored: s.model.restored, openedPullRequest: otherTarget, result: s.model.detail })).toEqual({ _tag: 'Loading' })
      expect(displayPullRequestChecks(s.model.checks)).toEqual({ _tag: 'Loading' })
      expect(linkedThreadsOf(s.model.linkedThreads)).toEqual([])

      const pendingBeforeClicks = s.pending.length
      s.send(PullRequestDetailPanelMessage.ClickedMerge()).send(PullRequestDetailPanelMessage.ClickedReadyForReview())
      expect(s.pending.length).toBe(pendingBeforeClicks)
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toEqual([])
      expect(s.model.mergeDialog).toBeNull()

      settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), checks: makeFoundChecksPage([makePullRequestCheck()]), linkedThreads: [] })
    }),
  )

  it.effect('shows why the next pull request could not be read instead of the former one, and sends no action then', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      settleDetailReads(s, { detail: new PullRequestDetailUnreadable({ message: 'the connection dropped' }) })

      expect(s.model.detail).toEqual({
        _tag: 'Failure',
        failure: new PullRequestDetailUnreadable({ message: 'the connection dropped' }),
        previous: null,
        waiting: false,
      })
      expect(s.model.tabTitle).toBeNull()
      expect(displayPullRequestDetail({ restored: s.model.restored, openedPullRequest: otherTarget, result: s.model.detail })).toEqual({
        _tag: 'Failed',
        message: 'the connection dropped',
      })

      const pendingBeforeClicks = s.pending.length
      s.send(PullRequestDetailPanelMessage.ClickedMerge()).send(PullRequestDetailPanelMessage.ClickedReadyForReview())
      expect(s.pending.length).toBe(pendingBeforeClicks)
      expect(s.model.mergeDialog).toBeNull()
    }),
  )

  it.effect('ignores a late answer for the former pull request after the panel moved', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))

      s.send(PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ pullRequest: target, page: makeFoundDetailPage(detail) }))
        .send(
          PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({
            pullRequest: target,
            page: makeFoundChecksPage([makePullRequestCheck({ name: 'former check' })]),
          }),
        )
        .send(PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ pullRequest: target, output: { threads: [formerThread] } }))
        .send(
          PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
            pullRequest: target,
            page: makeFoundActivityPage(makePullRequestActivity()),
          }),
        )

      expect(s.model.detail).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.checks).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.linkedThreads).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.activity).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.tabTitle).toBeNull()
      expect(displayPullRequestDetail({ restored: s.model.restored, openedPullRequest: otherTarget, result: s.model.detail })).toEqual({ _tag: 'Loading' })

      settleDetailReads(s, { detail: makeFoundDetailPage(otherDetail), checks: makeFoundChecksPage([makePullRequestCheck()]), linkedThreads: [] })
      expect(s.model.tabTitle).toBe('#8 Another pull request')
    }),
  )

  it.effect('keeps the detail it holds when the same pull request is shown again', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      expect(s.model.tabTitle).toBe('#7 Add the merge queue')

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      expect(s.model.tabTitle).toBe('#7 Add the merge queue')
      expect(displayPullRequestDetail({ restored: s.model.restored, openedPullRequest: target, result: s.model.detail })).toMatchObject({
        _tag: 'Found',
        found: { detail },
      })
      expect(displayPullRequestChecks(s.model.checks)).toMatchObject({ _tag: 'Found' })

      settleDetailReads(s, { detail: makeFoundDetailPage(detail), checks: makeFoundChecksPage([makePullRequestCheck()]) })
    }),
  )

  it.effect('keeps the diff settings it was opened with, writes each change and keeps them when another pull request opens', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.resolve(
        ReadPullRequestPanelParams,
        PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
          params: {},
          diffSettings: { wrapLines: false, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false },
        }),
      )
      expect(s.model.diffSettings).toEqual({ wrapLines: false, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false })
      s.send(
        PullRequestDetailPanelMessage.ChangedDiffSettings({
          settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false },
        }),
      )
      expect(s.model.diffSettings).toEqual({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false })
      expect(s.pending.map(entry => [entry.command.name, entry.command.args])).toContainEqual([
        'pr-cockpit/KeepDiffSettings',
        { settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false } },
      ])
      s.resolve(KeepDiffSettings, Component.noop)
      const writes = s.pending.filter(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings').length
      s.send(
        PullRequestDetailPanelMessage.ChangedDiffSettings({
          settings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false },
        }),
      )
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/KeepDiffSettings')).toHaveLength(writes)
      s.send(
        PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
          params: {},
          diffSettings: { wrapLines: false, hideTestFiles: true, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
        }),
      )
      expect(s.model.diffSettings).toEqual({ wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: true, showFileTree: false, sideBySide: false })
    }),
  )

  it.effect('asks for nothing, and listens to nothing, when its params name no pull request', () =>
    Effect.gen(function* () {
      const s = yield* restoredStory({ host: 'github.com', repository: 'octo-repo', number: '7' })

      expect(s.model).toMatchObject({ restored: true, target: null, detail: { _tag: 'Initial', waiting: false } })
      s.expectNone()
      expect(s.subscriptions).toEqual([])
    }),
  )

  it.effect('names its tab #number title once the pull request is found, and again only when the title changes', () =>
    Effect.gen(function* () {
      const s = yield* restoredStory()
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([]) })).resolve(
        ReadPullRequestLinkedThreads,
        PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }),
      )

      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) })).emitted(
        IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }),
      )
      settleDraftsRestored(settleActivityRead(s))

      s.send(PullRequestDetailPanelMessage.TickedDetailTimer()).expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail, PAGE_RECEIVED_AT + 60_000) }),
      )
      expect(s.current.emitted).toEqual([])

      s.send(PullRequestDetailPanelMessage.TickedDetailTimer())
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage({ ...detail, title: 'Add the merge queue, take two' }) }),
      ).emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue, take two' }))
      expect(s.model.tabTitle).toBe('#7 Add the merge queue, take two')
    }),
  )

  it.effect('keeps the kind’s title when the pull request is not found', () =>
    Effect.gen(function* () {
      const s = yield* restoredStory()
      settleDetailReads(s, { detail: makeDetailOutcomePage({ _tag: 'NotFound', message: 'GitHub shows no pull request github.com/octo-org/octo-repo#7' }) })
      expect(s.current.emitted).toEqual([])
      expect(s.model.tabTitle).toBeNull()
    }),
  )

  it.effect('keeps the answer it holds when a later read fails, and says why', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()

      s.send(PullRequestDetailPanelMessage.TickedDetailTimer())
      expect(s.model.detail).toEqual({ _tag: 'Success', value: makeFoundDetailPage(detail), waiting: true })
      const failure = new PullRequestDetailUnreadable({ message: 'the connection dropped' })
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.FailedReadPullRequestDetail({ failure }))
      expect(s.model.detail).toEqual({ _tag: 'Failure', failure, previous: makeFoundDetailPage(detail), waiting: false })

      s.send(PullRequestDetailPanelMessage.TickedChecksTimer())
      const checksFailure = new PullRequestChecksUnreadable({ message: 'the connection dropped' })
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.FailedReadPullRequestChecks({ failure: checksFailure }))
      expect(s.model.checks).toMatchObject({ _tag: 'Failure', previous: makeFoundChecksPage([makePullRequestCheck()]) })
    }),
  )

  it.effect('reads again on each timer tick, unless that read already runs', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()

      s.send(PullRequestDetailPanelMessage.TickedDetailTimer()).expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
      s.send(PullRequestDetailPanelMessage.TickedDetailTimer()).expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
      s.send(PullRequestDetailPanelMessage.TickedChecksTimer()).expectExact(
        ReadPullRequestDetail.make({ pullRequest: target }),
        ReadPullRequestChecks.make({ pullRequest: target }),
      )
      s.send(PullRequestDetailPanelMessage.TickedChecksTimer()).expectExact(
        ReadPullRequestDetail.make({ pullRequest: target }),
        ReadPullRequestChecks.make({ pullRequest: target }),
      )
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) })).resolve(
        ReadPullRequestChecks,
        PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([makePullRequestCheck()]) }),
      )
    }),
  )

  it.effect('reads the checks again every 45 seconds while they move, and every 60 seconds once they have settled', () =>
    Effect.gen(function* () {
      const s = yield* restoredStory()
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), checks: makeFoundChecksPage([makePullRequestCheck({ status: 'pending' })]) })
      expect(s.subscriptions).toEqual(restoredSubscriptionsOn(45_000))

      s.send(PullRequestDetailPanelMessage.TickedChecksTimer())
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([makePullRequestCheck()]) }))
      expect(s.subscriptions).toEqual(restoredSubscriptionsOn(60_000))
    }),
  )

  it.effect('refreshes this pull request once at a time, ignores the refetch signal its own refresh sends, then reads it again', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()

      s.send(PullRequestDetailPanelMessage.ClickedRefresh()).expectExact(RefreshPullRequest)
      expect(s.pending[0]?.command.args).toEqual({ pullRequest: target })
      expect(s.model.refreshing).toBe(true)
      s.send(PullRequestDetailPanelMessage.ClickedRefresh()).expectExact(RefreshPullRequest)
      s.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target })).expectExact(RefreshPullRequest)
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest()).expectExact(...reads)
      expect(s.model.refreshing).toBe(false)
      settleDetailReads(s, { detail: makeFoundDetailPage(detail) })
    }),
  )

  it.effect('says why a refresh failed, still reads the pull request again, and clears the failure on Retry', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(PullRequestDetailPanelMessage.ClickedRefresh())
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' })).expectExact(...reads)
      expect(s.model.refreshFailure).toBe('the connection dropped')
      settleDetailReads(s, { detail: makeFoundDetailPage(detail) })

      s.send(PullRequestDetailPanelMessage.ClickedRetry()).expectExact(RefreshPullRequest)
      expect(s.model.refreshFailure).toBeNull()
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detail) })
    }),
  )

  it.effect('reads again on a signal about everything or a refresh of this pull request, and not on one about another or its own change', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()

      s.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: null })).expectExact(...reads)
      settleDetailReads(s, { detail: makeFoundDetailPage(detail) })
      s.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target })).expectExact(...reads)
      settleDetailReads(s, { detail: makeFoundDetailPage(detail) })
      s.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: otherTarget })).expectNone()
      s.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'pull-request-changed', pullRequest: target })).expectNone()
      s.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'pull-request-changed', pullRequest: otherTarget })).expectNone()
    }),
  )

  it.effect('reads again on a window focus only once the detail is a minute old, and not while a read runs', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()

      s.send(PullRequestDetailPanelMessage.FocusedWindow()).expectExact(CheckPullRequestDetailAge)
      expect(s.pending[0]?.command.args).toEqual({ receivedAtMillis: PAGE_RECEIVED_AT })
      s.resolve(CheckPullRequestDetailAge, PullRequestDetailPanelMessage.CompletedCheckPullRequestDetailAge({ stale: false })).expectNone()

      s.send(PullRequestDetailPanelMessage.FocusedWindow())
      s.resolve(CheckPullRequestDetailAge, PullRequestDetailPanelMessage.CompletedCheckPullRequestDetailAge({ stale: true })).expectExact(...reads)

      s.send(PullRequestDetailPanelMessage.FocusedWindow()).expectExact(...reads)
      settleDetailReads(s, { detail: makeFoundDetailPage(detail) })
    }),
  )

  it.effect('checks the held page’s age on focus after a background ForgeRequestFailed read', () =>
    Effect.gen(function* () {
      const empty = yield* Story.make(PullRequestDetailPanel, {})
      empty.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: {} }))
      empty.send(PullRequestDetailPanelMessage.FocusedWindow()).expectNone()

      const s = yield* loadedStory()
      s.send(PullRequestDetailPanelMessage.TickedDetailTimer()).expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeDetailOutcomePage({ _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' }),
        }),
      )
      expect(s.model.detail).toMatchObject({ _tag: 'Failure', previous: makeFoundDetailPage(detail), waiting: false })
      s.send(PullRequestDetailPanelMessage.FocusedWindow()).expectExact(CheckPullRequestDetailAge)
      expect(s.pending[0]?.command.args).toEqual({ receivedAtMillis: PAGE_RECEIVED_AT })
      s.resolve(CheckPullRequestDetailAge, PullRequestDetailPanelMessage.CompletedCheckPullRequestDetailAge({ stale: false }))
    }),
  )

  it.effect('copies the pull request’s address, and says whether it worked', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()

      s.send(PullRequestDetailPanelMessage.ClickedCopyLink({ url: detail.url })).expectExact(CopyPullRequestLink)
      expect(s.pending[0]?.command.args).toEqual({ url: 'https://github.com/octo-org/octo-repo/pull/7' })
      s.resolve(CopyPullRequestLink, PullRequestDetailPanelMessage.SucceededCopyPullRequestLink())
      expect(s.model.linkCopy).toBe('copied')

      s.send(PullRequestDetailPanelMessage.ClickedCopyLink({ url: detail.url }))
      expect(s.model.linkCopy).toBe('idle')
      s.resolve(CopyPullRequestLink, PullRequestDetailPanelMessage.FailedCopyPullRequestLink({ message: 'Clipboard unavailable here' }))
      expect(s.model.linkCopy).toBe('failed')
    }),
  )

  it.effect('reads the conversation again when the pull request changed, and the diffs only when everything is read again, while they show', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      const readDetailAt = (headSha: string) => {
        s.send(PullRequestDetailPanelMessage.TickedDetailTimer())
        return s.resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage({ ...detail, headSha }) }),
        )
      }
      const files = PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
        output: {
          _tag: 'Found',
          files: { files: [makePullRequestFile()], headSha: 'aaaa', truncated: false },
          fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
        },
      })
      const readFiles = ReadPullRequestFiles.make({ pullRequest: target })
      const readActivity = ReadPullRequestActivity.make({ pullRequest: target })
      const sources = toneSourcesOf([makePullRequestFile()])
      const highlight = HighlightPullRequestFiles.make({ sources, diffKey: 'github.com/octo-org/octo-repo#7|main|all:aaaa' })
      const toned = PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones: yield* highlightToneSources(sources) })
      const viewedLoaded = (readSeq: number, afterWrite: number, headSha: string) =>
        PullRequestDetailPanelMessage.GotViewedFilesMessage({
          message: ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: target,
            readSeq,
            afterWrite,
            output: {
              _tag: 'Found',
              viewedFiles: { headSha, states: {}, truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            },
          }),
        })
      settleActivityRead(readDetailAt('aaaa')).expectNone()

      s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' })).expectExact(
        readActivity,
        readFiles,
        ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 1, afterWrite: 0 }),
      )
      settleActivityRead(s)
      s.resolve(ReadPullRequestFiles, files).expectExact(ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 1, afterWrite: 0 }), highlight)
      s.resolve(ReadPullRequestViewedFiles, viewedLoaded(1, 0, 'aaaa'))
      s.resolve(HighlightPullRequestFiles, toned)
      readDetailAt('aaaa').expectNone()
      settleActivityRead(readDetailAt('bbbb').expectExact(readActivity))

      s.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target })).expectExact(
        ...reads,
        readFiles,
        ReadPullRequestViewedFiles.make({ pullRequest: target, readSeq: 2, afterWrite: 0 }),
      )
      settleActivityRead(s)
      s.resolve(ReadPullRequestFiles, files).resolve(HighlightPullRequestFiles, toned)
      s.resolve(ReadPullRequestViewedFiles, viewedLoaded(2, 0, 'bbbb'))
      settleDetailReads(s, { detail: makeFoundDetailPage({ ...detail, headSha: 'bbbb' }) })
    }),
  )
})
