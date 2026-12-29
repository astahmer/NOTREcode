import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { vi } from 'vitest'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { PullRequestAuthor } from '../../../src/domain/pull-request.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import type { PullRequestTimeline } from '../../../src/domain/pull-request-timeline.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestTarget,
  makePullRequestTimeline,
  makeReviewThread,
  makeSubmittedReview,
} from '../../support/pull-request-fixtures.ts'
import { PullRequestActivityUnreadable } from '../../../src/ui/queries/get-pull-request-activity.ts'
import { PullRequestTimelineUnreadable } from '../../../src/ui/queries/get-pull-request-timeline.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  ReadReviewThreadComments,
  RefreshPullRequest,
  RestoreReviewDrafts,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import {
  gotConversationMessage,
  gotViewedFilesMessage,
  PullRequestDetailPanelMessage,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { readPullRequestPanelRemark, writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewCardClasses } from '../../../src/ui/pull-request-review/review-card-style.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import {
  makeFoundActivityPage,
  makeFoundChecksPage,
  makeFoundDetailPage,
  makeFoundTimelinePage,
  settleActivityRead,
  settleDetailReads,
} from '../../support/ui/pull-request-detail-pages.ts'
import { ReadPullRequestTimeline } from '../../../src/ui/pull-request-timeline/timeline-commands.ts'
import { ConversationMessage } from '../../../src/ui/pull-request-conversation/conversation-message.ts'
import { initialConversationState } from '../../../src/ui/pull-request-conversation/conversation-state.ts'
import { ConversationScrollAnchor, conversationScrollLayoutKey } from '../../../src/ui/pull-request-conversation/conversation-scroll-anchor.ts'
import { ConversationRemarkRef } from '../../../src/ui/pull-request-conversation/conversation-load-more.ts'
import { ConversationArrivalNoticeRef, ConversationCommentRef, RemarkMarkTimer } from '../../../src/ui/pull-request-conversation/remark-arrival.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const target = makePullRequestTarget(7)
const base = 'https://github.com/octo-org/octo-repo/pull/7'
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const bot: PullRequestAuthor = { login: 'dependabot', avatarUrl: 'https://avatars.example/dependabot', isApp: true }

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const link = (name: string) => HtmlLocator.role('link', { name })
const marked = Locator.attr('data-pr-remark-marked')
const notice = Locator.attr('data-pr-remark-arrival')
const classTokensOf = (classes: string): ReadonlySet<string> => new Set((classes ?? '').split(/\s+/u).filter(Boolean))

const comment = (overrides: Parameters<typeof makePullRequestComment>[0] = {}) =>
  makePullRequestComment({ id: 'comment-1', url: `${base}#issuecomment-5`, ...overrides })

const basePanelScene = (options: {
  readonly detail?: PullRequestDetail
  readonly activity: PullRequestActivity
  readonly params?: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    const params = options.params ?? writePullRequestPanelParams(target)
    const resolved = s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params }))
    const withMove = readPullRequestPanelRemark(params) === null ? resolved : resolved.emitted(IslandEvents.PanelMoved({ params: { remark: '' } }))
    return settleDetailReads(withMove, { detail: makeFoundDetailPage(options.detail ?? detail), activity: options.activity })
  })

type PanelScene = Effect.Success<ReturnType<typeof basePanelScene>>

const choose = (s: PanelScene, choice: { readonly filters: Readonly<Record<string, boolean>>; readonly order: 'oldest' | 'newest' }): PanelScene => {
  const key = s.current.subscriptions().find(key => key.startsWith('conversation-choice:')) ?? ''
  s.subscription(key, gotConversationMessage(ConversationMessage.LoadedConversationChoice({ choice })))
  return s
}

const TimelineReadArgs = Schema.Struct({ pullRequest: PullRequestTarget, before: Schema.NullOr(Schema.String) })

const readCommandDepth = (args: unknown): number | undefined =>
  typeof args === 'object' && args !== null && 'depth' in args && typeof args.depth === 'number' ? args.depth : undefined

const resolveTimeline = (s: PanelScene, outcome: PullRequestTimeline | { readonly failure: string } = makePullRequestTimeline()): PanelScene => {
  const entry = s.current.pending.find(candidate => candidate.command.name === 'pr-cockpit/ReadPullRequestTimeline')
  if (entry === undefined) {
    return s
  }
  const args = Schema.decodeUnknownSync(TimelineReadArgs)(entry.command.args)
  if ('failure' in outcome) {
    s.resolve(
      ReadPullRequestTimeline,
      PullRequestDetailPanelMessage.FailedReadPullRequestTimeline({
        pullRequest: args.pullRequest,
        before: args.before,
        failure: new PullRequestTimelineUnreadable({ message: outcome.failure }),
      }),
    )
  } else {
    s.resolve(
      ReadPullRequestTimeline,
      PullRequestDetailPanelMessage.SucceededReadPullRequestTimeline({
        pullRequest: args.pullRequest,
        before: args.before,
        page: makeFoundTimelinePage(outcome),
      }),
    )
  }
  return s
}

const panelScene = (options: {
  readonly detail?: PullRequestDetail
  readonly activity: PullRequestActivity
  readonly params?: Readonly<Record<string, string>>
  readonly timeline?: PullRequestTimeline | { readonly failure: string } | null
}) =>
  Effect.gen(function* () {
    const settled = yield* basePanelScene(options)

    const withChoice = choose(settled, { filters: {}, order: 'oldest' })
    return options.timeline === null ? withChoice : resolveTimeline(withChoice, options.timeline ?? makePullRequestTimeline())
  })

const succeeded = (activity: PullRequestActivity, depth: number) =>
  PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity), depth })

interface PendingStep {
  readonly current: {
    readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args?: unknown } }>
  }
}

const pendingAsync = (s: PendingStep, name: string): boolean => s.current.pending.some(entry => entry.command.name === name)

const focusRefsOf = (s: PendingStep): ReadonlyArray<string> =>
  s.current.pending.flatMap(entry => {
    if (entry.command.name !== 'HtmlCommand.focus' && entry.command.name !== 'HtmlCommand.scrollIntoView') {
      return []
    }
    const args = entry.command.args
    if (typeof args !== 'object' || args === null || !('ref' in args)) {
      return []
    }
    const ref = args.ref
    if (typeof ref !== 'object' || ref === null || !('key' in ref) || typeof ref.key !== 'string') {
      return []
    }
    return [ref.key]
  })

const scrollArgsOf = (s: PendingStep): ReadonlyArray<unknown> =>
  s.current.pending.flatMap(entry => (entry.command.name === 'HtmlCommand.scrollIntoView' ? [entry.command.args] : []))

const acknowledgeMark = <S extends PendingStep & { expectMount(mount: ReturnType<typeof RemarkMarkTimer>): S }>(s: S, markSeq = 1): S =>
  s.expectMount(RemarkMarkTimer({ markSeq }))

const settleSearchTimeline = (s: PanelScene): PanelScene => resolveTimeline(s)

const scrollAnchorOf = (activity: PullRequestActivity, order: 'oldest' | 'newest' = 'oldest') =>
  ConversationScrollAnchor({
    activity,
    layout: conversationScrollLayoutKey({ ...initialConversationState, restored: true, choice: { ...initialConversationState.choice, order } }),
    depth: 1,
    hold: false,
  })

const settleArrival = (s: PanelScene): PanelScene => {
  const withTimeline = resolveTimeline(s)
  const has = (name: string) => withTimeline.current.pending.some(entry => entry.command.name === name)
  while (has('HtmlCommand.focus')) {
    withTimeline.resolve(HtmlCommand.Focus, { found: true })
  }
  while (has('HtmlCommand.scrollIntoView')) {
    withTimeline.resolve(HtmlCommand.ScrollIntoView, { found: true })
  }
  return withTimeline
}

describe('Pull request panel: open links to remarks', () => {
  it.effect('goes to a comment in the same pull request, reveals, marks, focuses and scrolls to it, then clears the mark', () =>
    Effect.gen(function* () {
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ comments: [comment()] }) })
      s.expect(link('the comment')).toHaveAttribute('href', `${base}#issuecomment-5`)
      s.expect(link('the comment')).toHaveAttribute('target', '_blank')

      s.click(link('the comment'))
      expect(s.defaultPrevented).toBe(true)
      settleSearchTimeline(s)
      acknowledgeMark(s)
      s.expect(Locator.attr('data-pr-remark', 'comment-1')).toExist()
      s.expect(marked).toExist()
      expect(focusRefsOf(s)).toEqual([ConversationRemarkRef.at('comment-1').key, ConversationRemarkRef.at('comment-1').key])
      expect(scrollArgsOf(s)[0]).toMatchObject({ options: { block: 'start' } })
      s.resolve(HtmlCommand.Focus, { found: true }).resolve(HtmlCommand.ScrollIntoView, { found: true })
      s.mounted(RemarkMarkTimer({ markSeq: 1 }), 1)
      s.expect(marked).toBeAbsent()
      settleArrival(s)
    }),
  )

  it.effect('opens another pull request beside at the remark, and a pull request with no anchor without one', () =>
    Effect.gen(function* () {
      const body = [
        `[another](${base.replace('/7', '/12')}#discussion_r9)`,
        `[plain](${base.replace('/7', '/12')})`,
        `[ordinary](https://example.com/pull/12#discussion_r9)`,
      ].join('\n\n')
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ comments: [comment()] }) })

      s.click(link('another')).emitted(
        IslandEvents.OpenPanel({
          kind: 'pr-cockpit.pull-request',
          params: {
            pullRequest: 'github.com/octo-org/octo-repo#12',
            host: 'github.com',
            repository: 'octo-org/octo-repo',
            number: '12',
            remark: 'discussion_r9',
          },
          beside: true,
          besideSameKind: true,
        }),
      )
      expect(s.defaultPrevented).toBe(true)
      s.expect(Locator.attr('data-pr-description')).toExist()
      s.click(link('plain')).emitted(
        IslandEvents.OpenPanel({
          kind: 'pr-cockpit.pull-request',
          params: {
            pullRequest: 'github.com/octo-org/octo-repo#12',
            host: 'github.com',
            repository: 'octo-org/octo-repo',
            number: '12',
          },
          beside: true,
          besideSameKind: true,
        }),
      )
      s.click(link('ordinary')).expectIgnored()
      expect(s.defaultPrevented).toBe(false)
    }),
  )

  it.effect('leaves modifier presses to the browser, and takes a plain press only', () =>
    Effect.gen(function* () {
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ comments: [comment()] }) })
      const plainClick = { button: 0, x: 0, y: 0, shift: false, ctrl: false, alt: false, meta: false, pointerType: 'mouse' as const }
      for (const modifier of ['ctrl', 'meta', 'shift', 'alt'] as const) {
        s.fire(link('the comment'), 'click', { ...plainClick, [modifier]: true }).expectIgnored()
        expect(s.defaultPrevented).toBe(false)
      }
      s.fire(link('the comment'), 'click', plainClick)
      expect(s.defaultPrevented).toBe(true)
      settleSearchTimeline(s)
      acknowledgeMark(s)
      s.expect(marked).toExist()
      settleArrival(s)
    }),
  )

  it.effect('shows a remark the filter hides and counts it as shown, then takes it away by filter', () =>
    Effect.gen(function* () {
      const botComment = comment({ author: bot, body: 'Bot note' })
      const activity = makePullRequestActivity({ comments: [botComment] })
      const body = `See [the bot note](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      choose(s, { filters: { bots: true }, order: 'oldest' })
      s.click(link('the bot note'))
      settleSearchTimeline(s)
      acknowledgeMark(s)
      s.expect(Locator.attr('data-pr-remark', 'comment-1')).toExist()
      s.expect(marked).toExist()
      s.expect(Locator.attr('data-pr-hidden-sentence')).toBeAbsent()
      settleArrival(s)
    }),
  )

  it.effect('unfolds a discussion for a line comment and goes to the comment inside it', () =>
    Effect.gen(function* () {
      const first = makePullRequestComment({ id: 'thread-first', url: `${base}#discussion_r1` })
      const second = makePullRequestComment({ id: 'thread-second', url: `${base}#discussion_r2` })
      const thread = makeReviewThread({ id: 'thread-1', isResolved: true, comments: [first, second] })
      const body = `See [the line](${base}/files#r2).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ threads: [thread] }) })

      s.click(link('the line'))
      settleSearchTimeline(s)
      acknowledgeMark(s)
      s.expect(Locator.inside(Locator.attr('data-pr-thread', 'thread-1'), Locator.attr('data-pr-remark', 'thread-second'))).toExist()
      s.expect(marked).toExist()
      expect(focusRefsOf(s)).toEqual([ConversationCommentRef.at('thread-second').key, ConversationCommentRef.at('thread-second').key])
      settleArrival(s)
    }),
  )

  it.effect('reads the later comments of a long discussion before going to one of them', () =>
    Effect.gen(function* () {
      const first = makePullRequestComment({ id: 'thread-first', url: `${base}#discussion_r1` })
      const later = makePullRequestComment({ id: 'thread-later', url: `${base}#discussion_r2` })
      const thread = makeReviewThread({ id: 'thread-1', comments: [first], nextCommentsCursor: 'cursor-1' })
      const body = `See [the later reply](${base}#discussion_r2).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ threads: [thread] }) })

      s.click(link('the later reply'))
      settleSearchTimeline(s)
      s.expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-1', cursor: 'cursor-1' }))
      s.resolve(
        ReadReviewThreadComments,
        reviewing(
          ReviewMessage.SucceededReadThreadComments({
            threadId: 'thread-1',
            cursor: 'cursor-1',
            output: { _tag: 'Found', page: { comments: [later], nextCommentsCursor: null } },
          }),
        ),
      )
      acknowledgeMark(s)
      s.expect(Locator.inside(Locator.attr('data-pr-thread', 'thread-1'), Locator.attr('data-pr-remark', 'thread-later'))).toExist()
      s.expect(marked).toExist()
      expect(focusRefsOf(s)).toEqual([ConversationCommentRef.at('thread-later').key, ConversationCommentRef.at('thread-later').key])
      settleArrival(s)
    }),
  )

  it.effect('searches deeper one depth at a time until the remark is found and says so meanwhile', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-1`, createdAt: '2026-12-13T09:00:00Z' })
      const c2 = makePullRequestComment({ id: 'c2', url: `${base}#issuecomment-2`, createdAt: '2026-12-13T10:00:00Z' })
      const c3 = makePullRequestComment({ id: 'c3', url: `${base}#issuecomment-3`, createdAt: '2026-12-13T11:00:00Z' })
      const shallow = makePullRequestActivity({ comments: [c1], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
      const deeper = makePullRequestActivity({ comments: [c1, c2], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
      const full = makePullRequestActivity({ comments: [c1, c2, c3], commentsTotalCount: 3 })
      const body = `See [the third](${base}#issuecomment-3).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: shallow })

      s.click(link('the third'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.expect(button('Looking for the remark…')).toExist()
      s.expect(Locator.attr('data-pr-remark-marked')).toBeAbsent()
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      s.expect(button('Looking for the remark…')).toExist()
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity').map(entry => entry.command.args)).toContainEqual({
        pullRequest: target,
        depth: 3,
      })
      s.resolve(ReadPullRequestActivity, succeeded(full, 3))
      acknowledgeMark(s)
      s.expect(button('Looking for the remark…')).toBeAbsent()
      s.expect(marked).toExist()
      expect(focusRefsOf(s).length).toBeGreaterThanOrEqual(2)
      expect(focusRefsOf(s).every(ref => ref === ConversationRemarkRef.at('c3').key)).toBe(true)
      settleArrival(s)
    }),
  )

  it.effect('says a remark was not found with a link to the forge, and moves nothing', () =>
    Effect.gen(function* () {
      const body = `See [the gone](${base}#issuecomment-99).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ comments: [comment()] }) })

      s.click(link('the gone'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      s.resolve(ReadPullRequestActivity, succeeded(makePullRequestActivity({ comments: [comment()] }), 1))
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'NotFound')
      s.expect(Locator.inside(notice, Locator.text('This remark was not found in the discussion.'))).toExist()
      s.expect(Locator.inside(notice, link('Open on the forge'))).toHaveAttribute('href', `${base}#issuecomment-99`)
      s.expect(marked).toBeAbsent()
      expect(focusRefsOf(s)).toEqual([ConversationArrivalNoticeRef.key])
      settleArrival(s)
    }),
  )

  it.effect('says the reading failed with its cause and a link to the forge', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-1`, createdAt: '2026-12-13T09:00:00Z' })
      const shallow = makePullRequestActivity({ comments: [c1], truncated: true, commentsTruncated: true, commentsTotalCount: 2 })
      const body = `See [the other](${base}#issuecomment-3).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: shallow })

      s.click(link('the other'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'rate limited' }),
          depth: 2,
        }),
      )
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(Locator.inside(notice, Locator.text('The discussion could not be read: rate limited'))).toExist()
      s.expect(Locator.inside(notice, link('Open on the forge'))).toHaveAttribute('href', `${base}#issuecomment-3`)
      s.expect(marked).toBeAbsent()
      expect(focusRefsOf(s)).toEqual([ConversationArrivalNoticeRef.key])
      settleArrival(s)
    }),
  )

  it.effect('marks a remark without taking focus or scrolling when someone is typing', () =>
    Effect.gen(function* () {
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const activity = makePullRequestActivity({ comments: [comment()] })
      const s = yield* panelScene({ detail: shown, activity })
      const field = {
        tagName: 'TEXTAREA',
        getAttribute: () => null,
        parentElement: null,
        getRootNode: () => ({ body: {} }),
      }
      vi.stubGlobal('document', { activeElement: field, body: {} })
      s.click(link('the comment'))
      s.expectMount(scrollAnchorOf(activity))
      settleSearchTimeline(s)
      acknowledgeMark(s)
      s.expect(marked).toExist()
      expect(focusRefsOf(s)).toEqual([])
      s.expectMount(
        ConversationScrollAnchor({
          activity,
          layout: conversationScrollLayoutKey({ ...initialConversationState, restored: true, revealed: ['comment-1'] }),
          depth: 1,
          hold: false,
        }),
      )
    }),
  )

  it.effect('treats the pressed link as free focus, and works in newest-first order', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-1`, createdAt: '2026-12-13T09:00:00Z' })
      const c2 = makePullRequestComment({ id: 'c2', url: `${base}#issuecomment-2`, createdAt: '2026-12-13T10:00:00Z' })
      const body = `See [the second](${base}#issuecomment-2).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const activity = makePullRequestActivity({ comments: [c1, c2] })
      const s = yield* panelScene({ detail: shown, activity })
      const pressed = {
        getAttribute: (name: string) => (name === 'href' ? `${base}#issuecomment-2` : null),
        getRootNode: () => ({ body: {} }),
      }
      vi.stubGlobal('document', { activeElement: pressed, body: {} })
      choose(s, { filters: {}, order: 'newest' })
      s.expect(Locator.attr('data-pr-conversation-order')).toBeAbsent()
      s.click(link('the second'))
      s.expectMount(scrollAnchorOf(activity, 'newest'))
      settleSearchTimeline(s)
      acknowledgeMark(s)
      s.expect(Locator.attr('data-pr-conversation-order')).toHaveAttribute('data-pr-conversation-order', 'newest')
      s.expect(marked).toExist()
      expect(focusRefsOf(s)).toEqual([ConversationRemarkRef.at('c2').key, ConversationRemarkRef.at('c2').key])
      settleArrival(s)
    }),
  )

  it.effect('follows links in a remark and a reply, and ignores an unknown remark parameter', () =>
    Effect.gen(function* () {
      const reply = makePullRequestComment({
        id: 'thread-reply',
        url: `${base}#discussion_r1`,
        body: `[a reply link](${base.replace('/7', '/12')}#discussion_r9)`,
      })
      const thread = makeReviewThread({ id: 'thread-1', comments: [reply] })
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
      const activity = makePullRequestActivity({ threads: [thread] })
      const s = yield* panelScene({
        detail: shown,
        activity,
        params: { ...writePullRequestPanelParams(target), remark: 'not-an-anchor' },
      })
      s.expect(Locator.attr('data-pr-section', 'description')).toExist()
      s.expect(Locator.attr('data-pr-remark')).toBeAbsent()
      s.expect(notice).toBeAbsent()

      settleActivityRead(s.click(button('Discussion')), activity)
      s.click(link('a reply link')).emitted(
        IslandEvents.OpenPanel({
          kind: 'pr-cockpit.pull-request',
          params: {
            pullRequest: 'github.com/octo-org/octo-repo#12',
            host: 'github.com',
            repository: 'octo-org/octo-repo',
            number: '12',
            remark: 'discussion_r9',
          },
          beside: true,
          besideSameKind: true,
        }),
      )
    }),
  )

  it.effect('goes to a remark named in the panel params after load, and does not go again when data is read again', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-5`, createdAt: '2026-12-13T09:00:00Z' })
      const activity = makePullRequestActivity({ comments: [c1] })
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
      const s = yield* panelScene({
        detail: shown,
        activity,
        params: writePullRequestPanelParams(target, 'issuecomment-5'),
      })
      acknowledgeMark(s)
      s.expect(marked).toExist()
      expect(focusRefsOf(s)).toEqual([ConversationRemarkRef.at('c1').key, ConversationRemarkRef.at('c1').key])
      s.resolve(HtmlCommand.Focus, { found: true }).resolve(HtmlCommand.ScrollIntoView, { found: true })
      s.mounted(RemarkMarkTimer({ markSeq: 1 }), 1)
      s.expect(marked).toBeAbsent()

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(shown), activity })
      s.expect(marked).toBeAbsent()
      expect(focusRefsOf(s)).toEqual([])
      settleArrival(s)
    }),
  )

  it.effect('goes to a review row without text', () =>
    Effect.gen(function* () {
      const review = makeSubmittedReview({
        id: 'review-1',
        url: `${base}#pullrequestreview-9`,
        state: 'approved',
        body: '',
        createdAt: '2026-12-13T09:00:00Z',
      })
      const body = `See [the review](${base}#pullrequestreview-9).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ reviews: [review] }) })
      s.click(link('the review'))
      settleSearchTimeline(s)
      acknowledgeMark(s)
      s.expect(marked).toExist()
      expect(focusRefsOf(s)).toEqual([ConversationRemarkRef.at('review-1').key, ConversationRemarkRef.at('review-1').key])
      settleArrival(s)
    }),
  )
})

describe('Pull request panel: remark arrival when other reads and presses happen', () => {
  const failureActivityPage = {
    answer: { _tag: 'ForgeRequestFailed' as const, host: target.host, forgeName: 'GitHub', message: 'rate limited' },
    receivedAtMillis: 0,
  }
  const resolveViewedRead = (s: PanelScene): PanelScene => {
    if (s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestViewedFiles')) {
      s.resolve(
        ReadPullRequestViewedFiles,
        gotViewedFilesMessage(
          ViewedFilesMessage.FailedReadViewedFiles({
            pullRequest: target,
            readSeq: 1,
            afterWrite: 0,
            message: 'not shown',
          }),
        ),
      )
    }
    return s
  }

  it.effect('waits for the detail answer after the activity answer before arriving', () =>
    Effect.gen(function* () {
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const activity = makePullRequestActivity({ comments: [comment()] })
      const s = yield* HtmlScene.make(PullRequestDetailPanel, {})
      const params = writePullRequestPanelParams(target, 'issuecomment-5')
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params })).emitted(
        IslandEvents.PanelMoved({ params: { remark: '' } }),
      )
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity), depth: 1 }))
      choose(s, { filters: {}, order: 'oldest' })
      resolveTimeline(s)
      s.expect(marked).toBeAbsent()
      s.expect(Locator.attr('data-pr-remark')).toBeAbsent()
      expect(focusRefsOf(s)).toEqual([])

      settleDetailReads(s, { detail: makeFoundDetailPage(shown), activity })
      if (pendingAsync(s, 'pr-cockpit/ReadPullRequestActivity')) {
        s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity), depth: 1 }))
      }
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      s.expect(Locator.attr('data-pr-remark', 'comment-1')).toExist()
      expect(focusRefsOf(s)).toContain(ConversationRemarkRef.at('comment-1').key)
      settleArrival(s)
    }),
  )

  it.effect('keeps the loaded conversation when an activity read fails while searching for a missing remark', () =>
    Effect.gen(function* () {
      const body = `See [the gone](${base}#issuecomment-99).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const activity = makePullRequestActivity({ comments: [comment()] })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the gone'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: failureActivityPage, depth: 1 }))
      s.expect(Locator.attr('data-pr-remark', 'comment-1')).toExist()
      s.expect(Locator.text('The discussion could not be read again: GitHub could not be read: rate limited')).toExist()
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(Locator.inside(notice, Locator.text('The discussion could not be read: GitHub could not be read: rate limited'))).toExist()
      expect(focusRefsOf(s)).toEqual([ConversationArrivalNoticeRef.key])
      settleArrival(s)
    }),
  )

  it.effect('waits for a thread read it did not start and ends the search when that read fails', () =>
    Effect.gen(function* () {
      const first = makePullRequestComment({
        id: 'thread-first',
        url: `${base}#discussion_r1`,
        body: `[the later reply](${base}#discussion_r2)`,
      })
      const thread = makeReviewThread({ id: 'thread-1', comments: [first], nextCommentsCursor: 'cursor-1' })
      const activity = makePullRequestActivity({
        threads: [thread],
        truncated: true,
        commentsTruncated: true,
        commentsTotalCount: 2,
      })
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
      const s = yield* panelScene({ detail: shown, activity })
      settleActivityRead(s.click(button('Discussion')), activity)
      s.click(button('Load more comments')).expectHas(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-1', cursor: 'cursor-1' }))
      s.keepPending(ReadReviewThreadComments)
      s.click(link('the later reply'))
      s.expect(button('Looking for the remark…')).toExist()
      s.resolve(
        ReadReviewThreadComments,
        reviewing(ReviewMessage.FailedReadThreadComments({ threadId: 'thread-1', cursor: 'cursor-1', message: 'forge down' })),
      )
      s.expect(button('Looking for the remark…')).toBeAbsent()
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(Locator.inside(notice, Locator.text('The discussion could not be read: forge down'))).toExist()
      settleArrival(s)
    }),
  )

  it.effect('treats a forge refusal on a thread read as failed, not as not found', () =>
    Effect.gen(function* () {
      const first = makePullRequestComment({ id: 'thread-first', url: `${base}#discussion_r1` })
      const thread = makeReviewThread({ id: 'thread-1', comments: [first], nextCommentsCursor: 'cursor-1' })
      const activity = makePullRequestActivity({ threads: [thread] })
      const body = `See [the later reply](${base}#discussion_r2).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the later reply'))
      settleSearchTimeline(s)
      s.expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-1', cursor: 'cursor-1' }))
      s.resolve(
        ReadReviewThreadComments,
        reviewing(
          ReviewMessage.SucceededReadThreadComments({
            threadId: 'thread-1',
            cursor: 'cursor-1',
            output: { _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'rate limited' },
          }),
        ),
      )
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(Locator.inside(notice, Locator.text('The discussion could not be read: GitHub could not be read: rate limited'))).toExist()
      s.expect(Locator.inside(notice, Locator.text('This remark was not found in the discussion.'))).toBeAbsent()
      settleArrival(s)
    }),
  )

  it.effect('treats a focused entry as free focus and scrolls there', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [comment()] })
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      const entry = {
        getAttribute: (name: string) => (name === 'data-pr-conversation-entry' ? 'comment:comment-1' : null),
        getRootNode: () => ({ body: {} }),
      }
      vi.stubGlobal('document', { activeElement: entry, body: {} })
      s.click(link('the comment'))
      s.expectMount(scrollAnchorOf(activity))
      settleSearchTimeline(s)
      acknowledgeMark(s)
      s.expect(marked).toExist()
      expect(focusRefsOf(s)).toEqual([ConversationRemarkRef.at('comment-1').key, ConversationRemarkRef.at('comment-1').key])
      settleArrival(s)
    }),
  )

  it.effect('restarts the mark timer on a second press and ignores the first timer ending', () =>
    Effect.gen(function* () {
      const c1 = comment({ body: `[again](${base}#issuecomment-5)` })
      const activity = makePullRequestActivity({ comments: [c1] })
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the comment'))
      settleSearchTimeline(s)
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      settleArrival(s)

      s.click(link('again'))
      expect(s.defaultPrevented).toBe(true)
      settleArrival(s)
      if (pendingAsync(s, 'RemarkMarkTimer')) {
        acknowledgeMark(s, 2)
      }
      s.expect(marked).toExist()
      s.mounted(RemarkMarkTimer({ markSeq: 2 }), 1)
      s.expect(marked).toExist()
      s.mounted(RemarkMarkTimer({ markSeq: 2 }), 2)
      s.expect(marked).toBeAbsent()
    }),
  )

  it.effect('finishes the arrival after a marked discussion is folded away', () =>
    Effect.gen(function* () {
      const first = makePullRequestComment({ id: 'thread-first', url: `${base}#discussion_r1` })
      const commentBody = `[the later reply](${base}#discussion_r2)`
      const firstWithLink = makePullRequestComment({ id: 'thread-first', url: `${base}#discussion_r1`, body: commentBody })
      const thread = makeReviewThread({ id: 'thread-1', comments: [firstWithLink] })
      const activity = makePullRequestActivity({ threads: [thread] })
      const body = `See [the line](${base}#discussion_r1).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the line'))
      settleSearchTimeline(s)
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      settleArrival(s)
      s.subscription(
        'refetch-signals',
        PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ToggledThread({ threadId: 'thread-1', open: false }) }),
      )
      s.expect(marked).toBeAbsent()
      s.expect(Locator.attr('data-pr-remark', 'thread-first')).toBeAbsent()
      s.mounted(RemarkMarkTimer({ markSeq: 1 }), 1)
      s.subscription(
        'refetch-signals',
        PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ToggledThread({ threadId: 'thread-1', open: true }) }),
      )
      s.expect(Locator.attr('data-pr-remark', 'thread-first')).toExist()
      s.expect(marked).toBeAbsent()
      expect(first.id).toBe('thread-first')
    }),
  )

  it.effect('starts a fresh search after Refresh follows a failed deeper read', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-1`, createdAt: '2026-12-13T09:00:00Z' })
      const c2 = makePullRequestComment({ id: 'c2', url: `${base}#issuecomment-2`, createdAt: '2026-12-13T10:00:00Z' })
      const c3 = makePullRequestComment({ id: 'c3', url: `${base}#issuecomment-3`, createdAt: '2026-12-13T11:00:00Z' })
      const shallow = makePullRequestActivity({ comments: [c1], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
      const full = makePullRequestActivity({ comments: [c1, c2, c3], commentsTotalCount: 3 })
      const body = `See [the third](${base}#issuecomment-3).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: shallow })
      s.click(link('the third'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'rate limited' }),
          depth: 2,
        }),
      )
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(button('Try again')).toExist()
      settleArrival(s)

      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(shown), activity: full })
      acknowledgeMark(s, 1)
      s.expect(notice).toBeAbsent()
      s.expect(Locator.attr('data-pr-remark-marked')).toExist()
      s.expect(Locator.attr('data-pr-remark', 'c3')).toExist()
      expect(focusRefsOf(s)).toContain(ConversationRemarkRef.at('c3').key)
      settleArrival(s)
    }),
  )

  it.effect('reveals a hidden remark after one re-read without requesting when the held copy has it', () =>
    Effect.gen(function* () {
      const c1 = comment()
      const c99 = makePullRequestComment({ id: 'comment-99', url: `${base}#issuecomment-99` })
      const activity = makePullRequestActivity({ comments: [c1] })
      const body = `See [the gone](${base}#issuecomment-99).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the gone'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ comments: [c1, c99] })),
          depth: 1,
        }),
      )
      acknowledgeMark(s, 1)
      s.expect(Locator.attr('data-pr-remark', 'comment-99')).toExist()
      s.expect(marked).toExist()
      expect(focusRefsOf(s)).toContain(ConversationRemarkRef.at('comment-99').key)
      settleArrival(s)
    }),
  )

  it.effect('waits for the first timeline answer and never waits for it again', () =>
    Effect.gen(function* () {
      const c1 = comment({ body: `[again](${base}#issuecomment-6)` })
      const c2 = makePullRequestComment({ id: 'comment-2', url: `${base}#issuecomment-6` })
      const activity = makePullRequestActivity({ comments: [c1, c2] })
      const body = `See [the first](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the first'))
      s.expect(marked).toBeAbsent()
      expect(pendingAsync(s, 'pr-cockpit/ReadPullRequestTimeline')).toBe(true)
      resolveTimeline(s, { failure: 'timeline down' })
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      settleArrival(s)
      s.click(link('again'))
      expect(s.defaultPrevented).toBe(true)
      s.expect(marked).toExist()
      expect(pendingAsync(s, 'pr-cockpit/ReadPullRequestTimeline')).toBe(false)
      settleArrival(s)
      if (pendingAsync(s, 'RemarkMarkTimer')) {
        acknowledgeMark(s, 2)
      }
    }),
  )

  it.effect('says a commented review has no text of its own, without reading again, and dismisses the notice', () =>
    Effect.gen(function* () {
      const review = makeSubmittedReview({
        id: 'review-1',
        url: `${base}#pullrequestreview-9`,
        state: 'commented',
        body: '',
        createdAt: '2026-12-13T09:00:00Z',
      })
      const body = `See [the empty review](${base}#pullrequestreview-9).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ reviews: [review] }) })
      s.click(link('the empty review'))
      settleSearchTimeline(s)
      expect(pendingAsync(s, 'pr-cockpit/ReadPullRequestActivity')).toBe(false)
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'NoText')
      s.expect(Locator.inside(notice, Locator.text('This review has no text of its own. Its remarks are in the discussions below.'))).toExist()
      s.expect(Locator.inside(notice, link('Open on the forge'))).toHaveAttribute('href', `${base}#pullrequestreview-9`)
      expect(focusRefsOf(s)).toEqual([ConversationArrivalNoticeRef.key])
      s.expect(marked).toBeAbsent()
      settleArrival(s)
      s.click(button('Dismiss')).expect(notice).toBeAbsent()
    }),
  )

  it.effect('brings a failed notice into view, but not while someone types', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [comment()] })
      const body = `See [the gone](${base}#issuecomment-99).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      const field = { tagName: 'INPUT', getAttribute: () => null, parentElement: null, getRootNode: () => ({ body: {} }) }
      vi.stubGlobal('document', { activeElement: field, body: {} })
      s.click(link('the gone'))
      s.expectMount(scrollAnchorOf(activity))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      s.resolve(ReadPullRequestActivity, succeeded(activity, 1))
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'NotFound')
      expect(focusRefsOf(s)).toEqual([])
    }),
  )

  it.effect('marks the whole card with one surface class and never moves the text of a marked discussion comment', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [comment()] })
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the comment'))
      settleSearchTimeline(s)
      acknowledgeMark(s, 1)
      const entryClasses = s.all(Locator.attr('data-pr-conversation-entry')).map(node => node.attrs?.['class'] ?? '')
      const remarkClasses = s.all(Locator.attr('data-pr-remark', 'comment-1')).map(node => node.attrs?.['class'] ?? '')
      const raisedTokens = new Set([
        ...[...classTokensOf(reviewCardClasses.card)].filter(token => !classTokensOf(reviewCardClasses.markedCard).has(token)),
        ...[...classTokensOf(reviewCardClasses.dashedCard)].filter(token => !classTokensOf(reviewCardClasses.markedDashedCard).has(token)),
      ])
      const markedTokens = classTokensOf(reviewCardClasses.marked)
      const hasRaised = (classes: string) => [...classTokensOf(classes)].some(token => raisedTokens.has(token))
      const hasMarked = (classes: string) => [...classTokensOf(classes)].some(token => markedTokens.has(token))
      expect(entryClasses.some(classes => hasMarked(classes) && !hasRaised(classes))).toBe(true)
      expect(entryClasses.every(classes => !(hasMarked(classes) && hasRaised(classes)))).toBe(true)
      expect(remarkClasses.some(classes => hasRaised(classes) || hasMarked(classes))).toBe(false)
      settleArrival(s)
    }),
  )

  it.effect('uses the marked dashed surface on a review given before the latest commits', () =>
    Effect.gen(function* () {
      const review = makeSubmittedReview({
        id: 'review-old',
        url: `${base}#pullrequestreview-9`,
        state: 'approved',
        body: 'Looks good from before.',
        commitSha: 'old-sha',
        createdAt: '2026-12-13T09:00:00Z',
      })
      const body = `See [the old approval](${base}#pullrequestreview-9).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ reviews: [review] }) })
      s.click(link('the old approval'))
      settleSearchTimeline(s)
      acknowledgeMark(s, 1)
      s.expect(Locator.attr('data-pr-verdict-freshness', 'before-latest-commits')).toExist()
      const entryClasses = s.all(Locator.attr('data-pr-conversation-entry')).map(node => node.attrs?.['class'] ?? '')
      const hasAll = (classes: string, target: string) => {
        const tokens = classTokensOf(classes)
        const wanted = classTokensOf(target)
        return wanted.size > 0 && [...wanted].every(token => tokens.has(token))
      }
      const raisedTokens = new Set([
        ...[...classTokensOf(reviewCardClasses.card)].filter(token => !classTokensOf(reviewCardClasses.markedCard).has(token)),
        ...[...classTokensOf(reviewCardClasses.dashedCard)].filter(token => !classTokensOf(reviewCardClasses.markedDashedCard).has(token)),
      ])
      const markedTokens = classTokensOf(reviewCardClasses.marked)
      const hasRaised = (classes: string) => [...classTokensOf(classes)].some(token => raisedTokens.has(token))
      const hasMarked = (classes: string) => [...classTokensOf(classes)].some(token => markedTokens.has(token))
      expect(entryClasses.some(classes => hasAll(classes, reviewCardClasses.markedDashedCard))).toBe(true)
      expect(entryClasses.some(classes => hasMarked(classes) && !hasRaised(classes))).toBe(true)
      expect(entryClasses.every(classes => !(hasMarked(classes) && hasRaised(classes)))).toBe(true)
      settleArrival(s)
    }),
  )

  it.effect('leaves the Conversation view to Summary and drops the mark and search', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [comment()] })
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the comment'))
      settleSearchTimeline(s)
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      settleArrival(s)
      s.click(button('Summary'))
      s.expect(marked).toBeAbsent()
      s.expect(notice).toBeAbsent()
      settleActivityRead(s.click(button('Discussion')), activity)
      s.expect(marked).toBeAbsent()
      s.expect(notice).toBeAbsent()
    }),
  )

  it.effect('leaves the Conversation view through ShowFiles and drops the notice', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [comment()] })
      const body = `See [the gone](${base}#issuecomment-99).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the gone'))
      settleSearchTimeline(s)
      s.resolve(ReadPullRequestActivity, succeeded(activity, 1))
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'NotFound')
      settleArrival(s)
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedSeeChanges() }))
      s.expect(notice).toBeAbsent()
      s.expect(marked).toBeAbsent()
      resolveViewedRead(s)
    }),
  )

  it.effect('leaves the Conversation view through ShowFile and drops a marked remark', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [comment()] })
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the comment'))
      settleSearchTimeline(s)
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      settleArrival(s)
      s.subscription(
        'refetch-signals',
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedGoToComment({ anchor: { path: 'src/a.ts', start: null, end: { side: 'new', line: 1 } } }),
        }),
      )
      s.expect(marked).toBeAbsent()
      s.expect(notice).toBeAbsent()
      if (pendingAsync(s, 'HtmlCommand.focus')) {
        s.resolve(HtmlCommand.Focus, { found: false })
      }
      resolveViewedRead(s)
    }),
  )
  it.effect('keeps the re-read on a deeper failure and leaves Try again', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-1`, createdAt: '2026-12-13T09:00:00Z' })
      const shallow = makePullRequestActivity({ comments: [c1], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
      const body = `See [the third](${base}#issuecomment-3).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: shallow })
      s.click(link('the third'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.keepPending(ReadPullRequestActivity)
      s.click(button('Refresh')).expectHas(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'rate limited' }),
          depth: 2,
        }),
      )
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(Locator.inside(notice, Locator.text('The discussion could not be read: rate limited'))).toExist()
      s.expect(button('Try again')).toExist()
      expect(
        s.current.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity' && readCommandDepth(entry.command.args) === undefined),
      ).toBe(true)
      let guard = 0
      while (s.current.pending.length > 0 && guard < 30) {
        guard += 1
        const entry = s.current.pending[0]
        if (entry === undefined) {
          break
        }
        const depth = readCommandDepth(entry.command.args)
        switch (entry.command.name) {
          case 'HtmlCommand.focus':
            s.resolve(HtmlCommand.Focus, { found: true })
            break
          case 'HtmlCommand.scrollIntoView':
            s.resolve(HtmlCommand.ScrollIntoView, { found: true })
            break
          case 'pr-cockpit/ReadPullRequestActivity':
            s.resolve(
              ReadPullRequestActivity,
              PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
                failure: new PullRequestActivityUnreadable({ message: 'rate limited' }),
                ...(depth === undefined ? null : { depth }),
              }),
            )
            break
          case 'pr-cockpit/ReadPullRequestDetail':
            s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(shown) }))
            break
          case 'pr-cockpit/ReadPullRequestChecks':
            s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([]) }))
            break
          case 'pr-cockpit/ReadPullRequestLinkedThreads':
            s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
            break
          case 'pr-cockpit/ReadPullRequestTimeline':
            resolveTimeline(s)
            break
          default:
            throw new Error(`unexpected pending command ${entry.command.name}`)
        }
      }
      expect(s.current.pending).toHaveLength(0)
    }),
  )

  it.effect('holds the scroll correction only when the arrival really scrolls', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-1`, createdAt: '2026-12-13T09:00:00Z' })
      const c2 = makePullRequestComment({ id: 'c2', url: `${base}#issuecomment-2`, createdAt: '2026-12-13T10:00:00Z' })
      const c3 = makePullRequestComment({ id: 'c3', url: `${base}#issuecomment-3`, createdAt: '2026-12-13T11:00:00Z' })
      const shallow = makePullRequestActivity({ comments: [c1], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
      const deeper = makePullRequestActivity({ comments: [c1, c2], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
      const full = makePullRequestActivity({ comments: [c1, c2, c3], commentsTotalCount: 3 })
      const body = `See [the third](${base}#issuecomment-3).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: shallow })
      const pressed = {
        getAttribute: (name: string) => (name === 'href' ? `${base}#issuecomment-3` : null),
        getRootNode: () => ({ body: {} }),
      }
      vi.stubGlobal('document', { activeElement: pressed, body: {} })
      const layout = conversationScrollLayoutKey({ ...initialConversationState, restored: true })
      s.click(link('the third'))
      s.expectMount(ConversationScrollAnchor({ activity: shallow, layout, depth: 1, hold: false }))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      s.expectMount(ConversationScrollAnchor({ activity: deeper, layout, depth: 2, hold: false }))
      s.resolve(ReadPullRequestActivity, succeeded(full, 3))
      s.expectMount(
        ConversationScrollAnchor({
          activity: full,
          layout: conversationScrollLayoutKey({ ...initialConversationState, restored: true, revealed: ['c3'] }),
          depth: 3,
          hold: true,
        }),
      )
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      settleArrival(s)
    }),
  )

  it.effect('clears a search when the person leaves before it arrives', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [comment()] })
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.click(link('the comment'))
      s.keepPending(ReadPullRequestTimeline)
      s.click(button('Summary'))
      resolveTimeline(s)
      s.expect(marked).toBeAbsent()
      s.expect(notice).toBeAbsent()
    }),
  )

  it.effect('reads activity once when the held copy is a failed read, then goes to the remark', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [comment()] })
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity })
      s.given(model => ({
        ...model,
        activity: {
          _tag: 'Failure' as const,
          failure: new PullRequestActivityUnreadable({ message: 'down' }),
          previous: null,
          waiting: false,
        },
      }))
      s.click(link('the comment'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      s.expect(marked).toBeAbsent()
      s.expect(notice).toBeAbsent()
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(activity), depth: 1 }))
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      s.expect(Locator.attr('data-pr-remark', 'comment-1')).toExist()
      settleArrival(s)
    }),
  )

  it.effect('waits for a running Load more instead of re-reading when a missing remark link arrives', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({
        id: 'c1',
        url: `${base}#issuecomment-1`,
        body: `See [the gone](${base}#issuecomment-99).`,
        createdAt: '2026-12-13T09:00:00Z',
      })
      const shallow = makePullRequestActivity({
        comments: [c1],
        truncated: true,
        reviewsTruncated: true,
        reviewsTotalCount: 2,
      })
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
      const s = yield* panelScene({ detail: shown, activity: shallow })
      settleActivityRead(s.click(button('Discussion')), shallow)
      s.expect(button('Load more')).toExist()
      s.click(button('Load more')).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.click(link('the gone'))
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity').map(entry => entry.command.args)).toEqual([
        { pullRequest: target, depth: 2 },
      ])
      s.expect(button('Looking for the remark…')).toExist()
      s.expect(button('Looking for the remark…')).toHaveAttribute('aria-disabled', 'true')
      const deeper = makePullRequestActivity({
        comments: [c1],
        truncated: true,
        reviewsTruncated: true,
        reviewsTotalCount: 2,
      })
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'NotFound')
      s.expect(Locator.inside(notice, Locator.text('This remark was not found in the discussion.'))).toExist()
      s.expect(button('Load more')).toExist()
      s.expect(button('Load more')).toHaveAttribute('aria-disabled', false)
      settleArrival(s)
    }),
  )

  it.effect('starts a fresh search when Try again reads the conversation after a failed deeper read', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-1`, createdAt: '2026-12-13T09:00:00Z' })
      const c2 = makePullRequestComment({ id: 'c2', url: `${base}#issuecomment-2`, createdAt: '2026-12-13T10:00:00Z' })
      const c3 = makePullRequestComment({ id: 'c3', url: `${base}#issuecomment-3`, createdAt: '2026-12-13T11:00:00Z' })
      const shallow = makePullRequestActivity({ comments: [c1], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
      const full = makePullRequestActivity({ comments: [c1, c2, c3], commentsTotalCount: 3 })
      const body = `See [the third](${base}#issuecomment-3).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: shallow })
      s.click(link('the third'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'rate limited' }),
          depth: 2,
        }),
      )
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(button('Try again')).toExist()
      settleArrival(s)
      s.click(button('Try again')).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.expect(notice).toBeAbsent()
      s.expect(button('Looking for the remark…')).toExist()
      s.resolve(ReadPullRequestActivity, succeeded(full, 2))
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      s.expect(Locator.attr('data-pr-remark', 'c3')).toExist()
      settleArrival(s)
    }),
  )

  it.effect('keeps a failed notice on an ordinary Load more and lets Load more take its focus handoff', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({
        id: 'c1',
        url: `${base}#issuecomment-1`,
        body: `See [the gone](${base}#issuecomment-99).`,
        createdAt: '2026-12-13T09:00:00Z',
      })
      const c2 = makePullRequestComment({ id: 'c2', url: `${base}#issuecomment-2`, createdAt: '2026-12-13T10:00:00Z' })
      const shallow = makePullRequestActivity({
        comments: [c1],
        truncated: true,
        reviewsTruncated: true,
        reviewsTotalCount: 2,
      })
      const deeper = makePullRequestActivity({ comments: [c1, c2] })
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
      const s = yield* panelScene({ detail: shown, activity: shallow })
      settleActivityRead(s.click(button('Discussion')), shallow)
      s.click(link('the gone'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: failureActivityPage, depth: 1 }))
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(Locator.inside(notice, Locator.text('The discussion could not be read: GitHub could not be read: rate limited'))).toExist()
      settleArrival(s)
      s.click(button('Load more')).expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(marked).toBeAbsent()
      expect(focusRefsOf(s)).toEqual([ConversationRemarkRef.at('c2').key])
      s.resolve(HtmlCommand.Focus, { found: true })
      settleArrival(s)
    }),
  )

  it.effect('keeps a failed notice and moves nothing when a background read succeeds', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-1`, createdAt: '2026-12-13T09:00:00Z' })
      const gone = makePullRequestComment({ id: 'comment-99', url: `${base}#issuecomment-99` })
      const body = `See [the gone](${base}#issuecomment-99).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: makePullRequestActivity({ comments: [c1] }) })
      s.click(link('the gone'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target }))
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: failureActivityPage, depth: 1 }))
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(Locator.inside(notice, Locator.text('The discussion could not be read: GitHub could not be read: rate limited'))).toExist()
      settleArrival(s)
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      settleDetailReads(s, { detail: makeFoundDetailPage(shown), activity: makePullRequestActivity({ comments: [c1, gone] }) })
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(Locator.inside(notice, Locator.text('The discussion could not be read: GitHub could not be read: rate limited'))).toExist()
      s.expect(marked).toBeAbsent()
      expect(focusRefsOf(s)).toEqual([])
      expect(scrollArgsOf(s)).toEqual([])
    }),
  )

  it.effect('drops a pending failure when an activity answer succeeds before the detail is drawn', () =>
    Effect.gen(function* () {
      const present = makePullRequestComment({ id: 'comment-1', url: `${base}#issuecomment-5` })
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const missing = makePullRequestActivity({ comments: [] })
      const found = makePullRequestActivity({ comments: [present] })
      const s = yield* HtmlScene.make(PullRequestDetailPanel, {})
      const params = writePullRequestPanelParams(target, 'issuecomment-5')
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params })).emitted(
        IslandEvents.PanelMoved({ params: { remark: '' } }),
      )
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: failureActivityPage, depth: 1 }))
      s.expect(notice).toBeAbsent()
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(missing), depth: 1 }))
      choose(s, { filters: {}, order: 'oldest' })
      settleDetailReads(s, { detail: makeFoundDetailPage(shown), activity: missing })
      s.expect(notice).toBeAbsent()
      expect(s.current.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity').map(entry => entry.command.args)).toEqual([
        { pullRequest: target },
      ])
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(found), depth: 1 }))
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      s.expect(Locator.attr('data-pr-remark', 'comment-1')).toExist()
      s.expect(notice).toBeAbsent()
      settleArrival(s)
    }),
  )

  it.effect('finds a loaded remark even when a background activity read fails before the timeline answers', () =>
    Effect.gen(function* () {
      const activity = makePullRequestActivity({ comments: [comment()] })
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity, timeline: null })
      s.click(link('the comment'))
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(shown) }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([]) }))
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({
          failure: new PullRequestActivityUnreadable({ message: 'rate limited' }),
          depth: 1,
        }),
      )
      s.expect(notice).toBeAbsent()
      s.expect(marked).toBeAbsent()
      expect(pendingAsync(s, 'pr-cockpit/ReadPullRequestTimeline')).toBe(true)
      resolveTimeline(s)
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      s.expect(Locator.attr('data-pr-remark', 'comment-1')).toExist()
      s.expect(notice).toBeAbsent()
      settleArrival(s)
    }),
  )

  it.effect('ends a search whose activity never loaded in a failed notice', () =>
    Effect.gen(function* () {
      const body = `See [the comment](${base}#issuecomment-5).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* HtmlScene.make(PullRequestDetailPanel, {})
      const params = writePullRequestPanelParams(target, 'issuecomment-5')
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params })).emitted(
        IslandEvents.PanelMoved({ params: { remark: '' } }),
      )
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([]) }))
      s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(shown) })).emitted(
        IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }),
      )
      s.resolve(RestoreReviewDrafts, reviewing(ReviewMessage.RestoredDrafts({ drafts: noReviewDrafts, setAsideAs: null })))
      choose(s, { filters: {}, order: 'oldest' })
      resolveTimeline(s)
      s.resolve(ReadPullRequestActivity, PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: failureActivityPage, depth: 1 }))
      s.expect(notice).toHaveAttribute('data-pr-remark-arrival', 'Failed')
      s.expect(Locator.inside(notice, Locator.text('The discussion could not be read: GitHub could not be read: rate limited'))).toExist()
      s.expect(marked).toBeAbsent()
      settleArrival(s)
    }),
  )

  it.effect('does not hand Load more focus to an unrelated remark while the search goes deeper', () =>
    Effect.gen(function* () {
      const c1 = makePullRequestComment({ id: 'c1', url: `${base}#issuecomment-1`, createdAt: '2026-12-13T09:00:00Z' })
      const c2 = makePullRequestComment({ id: 'c2', url: `${base}#issuecomment-2`, createdAt: '2026-12-13T10:00:00Z' })
      const c3 = makePullRequestComment({ id: 'c3', url: `${base}#issuecomment-3`, createdAt: '2026-12-13T11:00:00Z' })
      const shallow = makePullRequestActivity({ comments: [c1], truncated: true, commentsTruncated: true, commentsTotalCount: 3 })
      const deeper = makePullRequestActivity({ comments: [c1, c2], commentsTotalCount: 2 })
      const full = makePullRequestActivity({ comments: [c1, c2, c3], commentsTotalCount: 3 })
      const body = `See [the third](${base}#issuecomment-3).`
      const shown = makePullRequestDetail({ number: 7, title: 'Add the merge queue', body })
      const s = yield* panelScene({ detail: shown, activity: shallow })
      s.click(link('the third'))
      settleSearchTimeline(s)
      s.expectExact(ReadPullRequestActivity.make({ pullRequest: target, depth: 2 }))
      s.resolve(ReadPullRequestActivity, succeeded(deeper, 2))
      expect(focusRefsOf(s)).toEqual([])
      expect(pendingAsync(s, 'pr-cockpit/ReadPullRequestActivity')).toBe(true)
      s.resolve(ReadPullRequestActivity, succeeded(full, 2))
      acknowledgeMark(s, 1)
      s.expect(marked).toExist()
      expect(focusRefsOf(s).every(ref => ref === ConversationRemarkRef.at('c3').key)).toBe(true)
      settleArrival(s)
    }),
  )
})
