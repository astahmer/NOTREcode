import '../../support/no-network.ts'
import type { View } from '@effect/ui'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import type { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { ReactionReactors } from '../../../src/domain/pull-request-reactors.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestTarget,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestPanelParams,
  ReadReviewThreadComments,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotReactorMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { noReviewPermissions, reviewing } from '../../../src/ui/pull-request-review/review-context.ts'
import { makeFoundDetailPage, settleActivityRead, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { ReadPullRequestReactors } from '../../../src/ui/pull-request-reactors/reactor-commands.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import { reactionSignatureOf, reactorPanelSubjectKey, ReactorMessage } from '../../../src/ui/pull-request-reactors/reactor-state.ts'
import { PlaceReactorBubble, reactorAnchorVisibleIn, reactorVisibleAreaOf } from '../../../src/ui/pull-request-reactors/reactor-view.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const detail = makePullRequestDetail({ number: 7 })
const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const inReactions = (subjectId: string | null, locator: Locator.Locator) =>
  Locator.inside(Locator.attr('data-pr-reactions', subjectId ?? 'description'), locator)
const bubble = (kind: 'reaction' | 'list') => Locator.attr('data-pr-reactor-bubble', kind)

const answerSignatureOf = (reactions: ReadonlyArray<ReactionReactors>) =>
  reactionSignatureOf(reactions.map(reaction => ({ ...reaction, viewerHasReacted: reaction.names.includes('you') })))

const heartReactions = (count: number) => [{ content: 'heart' as const, count, viewerHasReacted: false }]

const threadPageWith = (comments: ReadonlyArray<ReturnType<typeof makePullRequestComment>>) =>
  reviewing(
    ReviewMessage.SucceededReadThreadComments({
      threadId: 'thread-1',
      cursor: 'c1',
      output: { _tag: 'Found', page: { comments, nextCommentsCursor: null } },
    }),
  )

const outerKeyOf = <Msg, R>(node: View.Node<Msg, R>, attr: string, value: string): string | undefined => {
  if (node._tag !== 'Element') {
    return undefined
  }
  if (node.children.some(child => child._tag === 'Element' && child.attrs[attr] === value)) {
    return node.elementKey
  }
  for (const child of node.children) {
    const found = outerKeyOf(child, attr, value)
    if (found !== undefined) {
      return found
    }
  }
  return undefined
}

const conversationScene = (activity: PullRequestActivity) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    const settled = settleDetailReads(s, { detail: makeFoundDetailPage(detail) })
    return settleActivityRead(settled.click(button('Discussion')), activity)
  })

type Scene = Effect.Success<ReturnType<typeof conversationScene>>

const hoverKeyOf = (s: Scene) => s.current.subscriptions().find(key => key.startsWith('reactor-hover:')) ?? ''
const escapeKeyOf = (s: Scene) => s.current.subscriptions().find(key => key.startsWith('reactor-escape:')) ?? ''
const outsideKeyOf = (s: Scene) => s.current.subscriptions().find(key => key.startsWith('reactor-outside:')) ?? ''
const reactorPending = (s: Scene) => s.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestReactors')

const hoverOver = (
  s: Scene,
  options: {
    readonly subjectId: string | null
    readonly content: 'thumbs-up' | 'heart' | 'rocket'
    readonly label: string
    readonly signature: string
  },
) => {
  const control = inReactions(options.subjectId, button(options.label))
  s.fire(control, 'mouseenter', { x: 0, y: 0 })
  s.subscription(
    hoverKeyOf(s),
    gotReactorMessage(
      ReactorMessage.HoverRested({
        subjectId: options.subjectId,
        content: options.content,
        signature: options.signature,
      }),
    ),
  )
    .expectMount(PlaceReactorBubble({}))
    .expect(bubble('reaction'))
    .toExist()
}

const loaded = (
  subjectId: string | null,
  reactions: ReadonlyArray<ReactionReactors>,
  options: { readonly pullRequest?: typeof target; readonly signature?: string } = {},
) =>
  gotReactorMessage(
    ReactorMessage.Loaded({
      pullRequest: options.pullRequest ?? target,
      subjectId,
      signature: options.signature ?? answerSignatureOf(reactions),
      reactions,
    }),
  )

const failed = (subjectId: string | null, signature: string, pullRequest = target) =>
  gotReactorMessage(ReactorMessage.Failed({ pullRequest, subjectId, signature }))

describe('ReactorRow', () => {
  it.effect('shows reading and names on a hover rest, reads one remark once, reads nothing for a quick pass, and reads again when counts change', () =>
    Effect.gen(function* () {
      const reactions = [
        { content: 'thumbs-up' as const, count: 3, viewerHasReacted: false },
        { content: 'heart' as const, count: 2, viewerHasReacted: true },
      ]
      const activity = makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'comment-1', reactions })],
      })
      const signature = reactionSignatureOf(reactions)
      const s = yield* conversationScene(activity)

      s.fire(inReactions('comment-1', button('Heart, 2')), 'mouseenter', { x: 0, y: 0 })
      expect(hoverKeyOf(s)).not.toBe('')
      s.fire(inReactions('comment-1', button('Heart, 2')), 'mouseleave', { x: 0, y: 0 })
      expect(hoverKeyOf(s)).toBe('')
      expect(reactorPending(s)).toEqual([])

      hoverOver(s, { subjectId: 'comment-1', content: 'thumbs-up', label: 'Thumbs up, 3', signature })
      s.expect(bubble('reaction')).toHaveText('Reading who reacted…')
      s.expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature })).resolve(
        ReadPullRequestReactors,
        loaded('comment-1', [
          { content: 'thumbs-up', count: 3, names: ['Ana', 'Bo', 'Chloé'] },
          { content: 'heart', count: 2, names: ['you', 'Grace'] },
        ]),
      )
      s.expect(bubble('reaction')).toHaveText('Ana, Bo and Chloé')
      s.expect(inReactions('comment-1', button('Thumbs up, 3'))).toHaveAttribute(
        'aria-describedby',
        'pr-reactor-names-github-com-octo-org-octo-repo-7-remark-comment-1-thumbs-up',
      )
      const describedBy = s.all(Locator.attr('data-pr-reactor-description', 'thumbs-up')).map(node => Locator.textOf(node))
      expect(describedBy).toEqual(['Ana, Bo and Chloé'])

      s.fire(inReactions('comment-1', button('Thumbs up, 3')), 'mouseleave', { x: 0, y: 0 })
      s.expect(bubble('reaction')).toBeAbsent()

      hoverOver(s, { subjectId: 'comment-1', content: 'heart', label: 'Heart, 2', signature })
      s.expect(bubble('reaction')).toHaveText('you and Grace')
      expect(reactorPending(s)).toEqual([])

      const changed = makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'comment-1', reactions: [{ content: 'thumbs-up', count: 4, viewerHasReacted: false }] })],
      })
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: changed })
      s.expect(bubble('reaction')).toBeAbsent()
      const signatureFour = reactionSignatureOf([{ content: 'thumbs-up', count: 4, viewerHasReacted: false }])
      hoverOver(s, { subjectId: 'comment-1', content: 'thumbs-up', label: 'Thumbs up, 4', signature: signatureFour })
      s.expect(bubble('reaction')).toHaveText('Reading who reacted…')
      s.expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature: signatureFour })).resolve(
        ReadPullRequestReactors,
        loaded('comment-1', [{ content: 'thumbs-up', count: 4, names: ['Ana', 'Bo', 'Chloé', 'Dmitri'] }]),
      )
      s.expect(bubble('reaction')).toHaveText('Ana, Bo, Chloé and Dmitri')
    }),
  )

  it.effect('reads a failed remark again on the next focus or opening, and Try again reads again in the opened list', () =>
    Effect.gen(function* () {
      const reactions = [
        { content: 'thumbs-up' as const, count: 1, viewerHasReacted: false },
        { content: 'heart' as const, count: 2, viewerHasReacted: false },
      ]
      const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] })
      const signature = reactionSignatureOf(reactions)
      const s = yield* conversationScene(activity)

      s.focus(inReactions('comment-1', button('Thumbs up, 1')))
      s.expectMount(PlaceReactorBubble({}))
      s.expect(bubble('reaction')).toHaveText('Reading who reacted…')
      s.resolve(ReadPullRequestReactors, failed('comment-1', signature))
      s.expect(bubble('reaction')).toHaveText('Could not read who reacted.')
      expect(reactorPending(s)).toEqual([])
      s.blur(inReactions('comment-1', button('Thumbs up, 1')))
      s.expect(bubble('reaction')).toBeAbsent()

      s.focus(inReactions('comment-1', button('Thumbs up, 1')))
      s.expectMount(PlaceReactorBubble({}))
      s.expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature })).resolve(
        ReadPullRequestReactors,
        failed('comment-1', signature),
      )
      s.expect(bubble('reaction')).toHaveText('Could not read who reacted.')
      s.blur(inReactions('comment-1', button('Thumbs up, 1')))
      s.expect(bubble('reaction')).toBeAbsent()

      s.click(inReactions('comment-1', button('Who reacted')))
      s.expectMount(PlaceReactorBubble({}))
      s.expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature })).resolve(
        ReadPullRequestReactors,
        failed('comment-1', signature),
      )
      s.expect(Locator.inside(bubble('list'), Locator.text('Could not read who reacted.'))).toExist()
      s.expect(Locator.inside(bubble('list'), button('Try again'))).toExist()

      s.click(Locator.inside(bubble('list'), button('Try again'))).expectExact(
        ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature }),
      )
      s.expect(Locator.inside(bubble('list'), Locator.text('Reading who reacted…'))).toExist()
      s.resolve(
        ReadPullRequestReactors,
        loaded('comment-1', [
          { content: 'thumbs-up', count: 1, names: ['Ana'] },
          { content: 'heart', count: 2, names: ['Ana', 'Bo'] },
        ]),
      )
      const lines = s.all(Locator.inside(bubble('list'), Locator.attr('data-pr-reactor-line'))).map(node => Locator.textOf(node))
      expect(lines).toEqual(['👍Thumbs up: Ana', '❤️Heart: Ana and Bo'])

      s.click(inReactions('comment-1', button('Who reacted')))
      s.expect(bubble('list')).toBeAbsent()

      s.click(inReactions('comment-1', button('Who reacted'))).expectMount(PlaceReactorBubble({}))
      expect(reactorPending(s)).toEqual([])
      expect(outsideKeyOf(s)).not.toBe('')
      expect(escapeKeyOf(s)).not.toBe('')
      s.subscription(escapeKeyOf(s), gotReactorMessage(ReactorMessage.Dismissed()))
      s.expect(bubble('list')).toBeAbsent()
    }),
  )

  it.effect('shows an answer with old counts, does not keep it, and reads again on the next opening', () =>
    Effect.gen(function* () {
      const reactions = [{ content: 'thumbs-up' as const, count: 2, viewerHasReacted: false }]
      const signature = reactionSignatureOf(reactions)
      const s = yield* conversationScene(makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] }))
      s.focus(inReactions('comment-1', button('Thumbs up, 2')))
      s.expectMount(PlaceReactorBubble({}))
      s.expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature })).resolve(
        ReadPullRequestReactors,
        loaded('comment-1', [{ content: 'thumbs-up', count: 3, names: ['Bo', 'Chloé', 'Dmitri'] }], { signature }),
      )
      s.expect(bubble('reaction')).toHaveText('Bo, Chloé and Dmitri')
      s.blur(inReactions('comment-1', button('Thumbs up, 2')))
      s.expect(bubble('reaction')).toBeAbsent()

      s.focus(inReactions('comment-1', button('Thumbs up, 2')))
      s.expectMount(PlaceReactorBubble({}))
      s.expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature })).resolve(
        ReadPullRequestReactors,
        loaded('comment-1', [{ content: 'thumbs-up', count: 2, names: ['Bo', 'Chloé'] }]),
      )
      s.expect(bubble('reaction')).toHaveText('Bo and Chloé')
    }),
  )

  it.effect('ignores answers for another pull request', () =>
    Effect.gen(function* () {
      const reactions = [{ content: 'thumbs-up' as const, count: 1, viewerHasReacted: false }]
      const signature = reactionSignatureOf(reactions)
      const s = yield* conversationScene(makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] }))
      s.focus(inReactions('comment-1', button('Thumbs up, 1')))
      s.expectMount(PlaceReactorBubble({}))
      s.expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature })).resolve(
        ReadPullRequestReactors,
        loaded('comment-1', [{ content: 'thumbs-up', count: 1, names: ['Someone'] }], { pullRequest: otherTarget }),
      )
      s.expect(bubble('reaction')).toHaveText('Reading who reacted…')

      const failedScene = yield* conversationScene(makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] }))
      failedScene.focus(inReactions('comment-1', button('Thumbs up, 1')))
      failedScene.expectMount(PlaceReactorBubble({}))
      failedScene.resolve(ReadPullRequestReactors, failed('comment-1', signature, otherTarget))
      failedScene.expect(bubble('reaction')).toHaveText('Reading who reacted…')
    }),
  )

  it.effect('shows the same bubble on keyboard focus, closes it on Escape, and reaches a reaction without the right to comment', () =>
    Effect.gen(function* () {
      const reactions = [{ content: 'thumbs-up' as const, count: 3, viewerHasReacted: false }]
      const signature = reactionSignatureOf(reactions)
      const readable = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] })
      const focusScene = yield* conversationScene(readable)
      focusScene.focus(inReactions('comment-1', button('Thumbs up, 3')))
      focusScene.expectMount(PlaceReactorBubble({}))
      focusScene
        .expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature }))
        .resolve(ReadPullRequestReactors, loaded('comment-1', [{ content: 'thumbs-up', count: 3, names: ['Ana', 'Bo', 'Chloé'] }]))
      focusScene.expect(bubble('reaction')).toHaveText('Ana, Bo and Chloé')
      focusScene.subscription(escapeKeyOf(focusScene), gotReactorMessage(ReactorMessage.Dismissed()))
      focusScene.expect(bubble('reaction')).toBeAbsent()

      const readOnly = makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'comment-1', reactions })],
        permissions: noReviewPermissions,
      })
      const readOnlyScene = yield* conversationScene(readOnly)
      readOnlyScene.expect(inReactions('comment-1', button('React'))).toBeAbsent()
      const reaction = inReactions('comment-1', HtmlLocator.role('img', { name: 'Thumbs up, 3' }))
      readOnlyScene.expect(reaction).toExist()
      readOnlyScene.expect(reaction).toHaveAttribute('tabindex', '0')
      readOnlyScene.focus(reaction)
      readOnlyScene.expectMount(PlaceReactorBubble({}))
      readOnlyScene.expect(bubble('reaction')).toHaveText('Reading who reacted…')
      readOnlyScene
        .resolve(ReadPullRequestReactors, loaded('comment-1', [{ content: 'thumbs-up', count: 3, names: ['Ana', 'Bo', 'Chloé'] }]))
        .expect(bubble('reaction'))
        .toHaveText('Ana, Bo and Chloé')
      readOnlyScene.expect(reaction).toHaveAttribute('aria-describedby', 'pr-reactor-names-github-com-octo-org-octo-repo-7-remark-comment-1-thumbs-up')
      readOnlyScene.expect(Locator.attr('data-pr-reactor-description', 'thumbs-up')).toHaveText('Ana, Bo and Chloé')
    }),
  )

  it.effect('closes the bubble on a reaction press, then takes the reaction back as before', () =>
    Effect.gen(function* () {
      const reactions = [{ content: 'thumbs-up' as const, count: 2, viewerHasReacted: true }]
      const signature = reactionSignatureOf(reactions)
      const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] })
      const s = yield* conversationScene(activity)
      s.focus(inReactions('comment-1', button('Thumbs up, 2')))
      s.expectMount(PlaceReactorBubble({}))
      s.expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature })).resolve(
        ReadPullRequestReactors,
        loaded('comment-1', [{ content: 'thumbs-up', count: 2, names: ['you', 'Bo'] }]),
      )
      s.expect(bubble('reaction')).toHaveText('you and Bo')

      const write = { _tag: 'SetReaction', subjectId: 'comment-1', content: 'thumbs-up', reacted: false } as const
      s.click(inReactions('comment-1', button('Thumbs up, 2')))
      s.expect(bubble('reaction')).toBeAbsent()
      s.expectExact(WritePullRequestReview.make({ pullRequest: target, write })).resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })),
      )
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detail),
        activity: makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1' })] }),
      })
      s.expect(inReactions('comment-1', Locator.attr('data-pr-reactions'))).toBeAbsent()
    }),
  )

  it.effect('reads the pull request’s own reactions, with subjectId null', () =>
    Effect.gen(function* () {
      const reactions = [{ content: 'rocket' as const, count: 1, viewerHasReacted: false }]
      const activity = makePullRequestActivity({ reactions })
      const s = yield* conversationScene(activity)
      const reaction = inReactions(null, button('Rocket, 1'))
      s.focus(reaction)
      s.expectMount(PlaceReactorBubble({}))
      s.expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: null, signature: reactionSignatureOf(reactions) })).resolve(
        ReadPullRequestReactors,
        loaded(null, [{ content: 'rocket', count: 1, names: ['Ana'] }]),
      )
      s.expect(bubble('reaction')).toHaveText('Ana')
      s.expect(reaction).toHaveAttribute('aria-describedby', 'pr-reactor-names-github-com-octo-org-octo-repo-7-description-rocket')
    }),
  )

  it.effect('keeps the focus on 🚀 when 👍 goes, keying the outer reaction span and Who reacted wrapper', () =>
    Effect.gen(function* () {
      const thumbs = { content: 'thumbs-up' as const, count: 1, viewerHasReacted: false }
      const rocket = { content: 'rocket' as const, count: 1, viewerHasReacted: false }
      const s = yield* conversationScene(makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions: [thumbs, rocket] })] }))
      expect(outerKeyOf(s.current.view(), 'aria-label', 'Rocket, 1')).toBe('rocket')
      const panelSubject = reactorPanelSubjectKey(target, 'comment-1')
      expect(outerKeyOf(s.current.view(), 'data-pr-reactors-toggle', panelSubject)).toBe('who-reacted')

      const onlyRocket = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions: [rocket] })] })
      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity: onlyRocket })
      s.expect(inReactions('comment-1', button('Thumbs up, 1'))).toBeAbsent()
      expect(outerKeyOf(s.current.view(), 'aria-label', 'Rocket, 1')).toBe('rocket')
      expect(outerKeyOf(s.current.view(), 'data-pr-reactors-toggle', panelSubject)).toBe('who-reacted')
    }),
  )

  it.effect('groups reactor reads by pull request and remark so two remarks are read at once', () =>
    Effect.gen(function* () {
      const one = [{ content: 'thumbs-up' as const, count: 1, viewerHasReacted: false }]
      const two = [{ content: 'heart' as const, count: 2, viewerHasReacted: false }]
      const s = yield* conversationScene(
        makePullRequestActivity({
          comments: [makePullRequestComment({ id: 'comment-1', reactions: one }), makePullRequestComment({ id: 'comment-2', reactions: two })],
        }),
      )
      hoverOver(s, { subjectId: 'comment-1', content: 'thumbs-up', label: 'Thumbs up, 1', signature: reactionSignatureOf(one) })
      hoverOver(s, { subjectId: 'comment-2', content: 'heart', label: 'Heart, 2', signature: reactionSignatureOf(two) })
      const pending = reactorPending(s)
      expect(pending).toHaveLength(2)
      expect(new Set(pending.map(entry => entry.command.groupKey)).size).toBe(2)
      s.resolve(ReadPullRequestReactors, loaded('comment-1', [{ content: 'thumbs-up', count: 1, names: ['Ana'] }]))
      s.resolve(ReadPullRequestReactors, loaded('comment-2', [{ content: 'heart', count: 2, names: ['Ana', 'Bo'] }]))
    }),
  )
  it.effect('uses later comments in the activity signatures and closes or drops one when it changes or is gone', () =>
    Effect.gen(function* () {
      const thread = makeReviewThread({
        id: 'thread-1',
        comments: [makePullRequestComment({ id: 'first' })],
        nextCommentsCursor: 'c1',
      })
      const activity = makePullRequestActivity({ threads: [thread] })
      const s = yield* conversationScene(activity)
      s.click(Locator.inside(Locator.attr('data-pr-thread', 'thread-1'), button('Load more comments')))
        .expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-1', cursor: 'c1' }))
        .resolve(ReadReviewThreadComments, threadPageWith([makePullRequestComment({ id: 'later', reactions: heartReactions(1) })]))
      s.focus(inReactions('later', button('Heart, 1')))
        .expectMount(PlaceReactorBubble({}))
        .expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'later', signature: reactionSignatureOf(heartReactions(1)) }))
        .resolve(ReadPullRequestReactors, loaded('later', [{ content: 'heart', count: 1, names: ['Bo'] }]))
      s.expect(bubble('reaction')).toHaveText('Bo')

      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.expect(bubble('reaction')).toHaveText('Bo')
      s.expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-1', cursor: 'c1' }))
        .resolve(ReadReviewThreadComments, threadPageWith([makePullRequestComment({ id: 'later', reactions: heartReactions(2) })]))
        .expect(bubble('reaction'))
        .toBeAbsent()
      s.focus(inReactions('later', button('Heart, 2')))
        .expectMount(PlaceReactorBubble({}))
        .expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'later', signature: reactionSignatureOf(heartReactions(2)) }))
        .resolve(ReadPullRequestReactors, loaded('later', [{ content: 'heart', count: 2, names: ['Bo', 'Chloé'] }]))
      s.expect(bubble('reaction')).toHaveText('Bo and Chloé')

      s.subscription('refetch-signals', PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
      s.expect(bubble('reaction')).toHaveText('Bo and Chloé')
      s.expectExact(ReadReviewThreadComments.make({ pullRequest: target, threadId: 'thread-1', cursor: 'c1' }))
        .resolve(ReadReviewThreadComments, threadPageWith([]))
        .expect(bubble('reaction'))
        .toBeAbsent()
    }),
  )

  it.effect('clears an open bubble and hover waiting when the view changes', () =>
    Effect.gen(function* () {
      const reactions = [{ content: 'thumbs-up' as const, count: 1, viewerHasReacted: false }]
      const signature = reactionSignatureOf(reactions)
      const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] })
      const s = yield* conversationScene(activity)
      const reaction = inReactions('comment-1', button('Thumbs up, 1'))
      s.focus(reaction)
        .expectMount(PlaceReactorBubble({}))
        .expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature }))
        .resolve(ReadPullRequestReactors, loaded('comment-1', [{ content: 'thumbs-up', count: 1, names: ['Bo'] }]))
      s.expect(bubble('reaction')).toHaveText('Bo')
      s.fire(reaction, 'mouseenter', { x: 0, y: 0 })
      expect(hoverKeyOf(s)).not.toBe('')
      s.click(button('Summary')).expect(bubble('reaction')).toBeAbsent()
      expect(hoverKeyOf(s)).toBe('')
      const back = settleActivityRead(s.click(button('Discussion')), activity)
      back.expect(bubble('reaction')).toBeAbsent()
      expect(hoverKeyOf(back)).toBe('')
    }),
  )

  it.effect('reads names again when the viewer’s you disagrees with the row at equal counts', () =>
    Effect.gen(function* () {
      const reactions = [{ content: 'heart' as const, count: 2, viewerHasReacted: true }]
      const signature = reactionSignatureOf(reactions)
      const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] })
      const s = yield* conversationScene(activity)
      const heart = inReactions('comment-1', button('Heart, 2'))
      s.focus(heart)
        .expectMount(PlaceReactorBubble({}))
        .expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature }))
        .resolve(ReadPullRequestReactors, loaded('comment-1', [{ content: 'heart', count: 2, names: ['Bo', 'Chloé'] }], { signature }))
      s.expect(bubble('reaction')).toHaveText('Bo and Chloé')
      s.blur(heart)
      s.expect(bubble('reaction')).toBeAbsent()
      s.focus(heart)
        .expectMount(PlaceReactorBubble({}))
        .expectExact(ReadPullRequestReactors.make({ pullRequest: target, subjectId: 'comment-1', signature }))
        .resolve(ReadPullRequestReactors, loaded('comment-1', [{ content: 'heart', count: 2, names: ['you', 'Bo'] }], { signature }))
      s.expect(bubble('reaction')).toHaveText('you and Bo')
      s.blur(heart)
      s.focus(heart).expectMount(PlaceReactorBubble({}))
      expect(reactorPending(s)).toEqual([])
      s.expect(bubble('reaction')).toHaveText('you and Bo')
    }),
  )
})

const storyConversation = (activity: PullRequestActivity) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), activity })
  })

describe('reactor panel lifecycle', () => {
  it.effect('keeps the same reactors reference when typing a reply while a reading is held', () =>
    Effect.gen(function* () {
      const reactions = [{ content: 'thumbs-up' as const, count: 1, viewerHasReacted: false }]
      const signature = reactionSignatureOf(reactions)
      const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] })
      const s = yield* storyConversation(activity)
      s.send(
        PullRequestDetailPanelMessage.GotReactorMessage({
          message: ReactorMessage.Focused({ subjectId: 'comment-1', content: 'thumbs-up', signature }),
        }),
      )
      s.resolve(ReadPullRequestReactors, loaded('comment-1', [{ content: 'thumbs-up', count: 1, names: ['Bo'] }]))
      const before = s.model.reactors
      expect(before.readings['remark:comment-1']).toMatchObject({ _tag: 'Found' })
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.TypedText({ field: { _tag: 'Reply', threadId: 'thread-1' }, text: 'N' }),
        }),
      )
      expect(s.model.reactors).toBe(before)
    }),
  )

  it.effect('clears the open bubble, hover waiting and focus on a view path that does not use switchToView', () =>
    Effect.gen(function* () {
      const reactions = [
        { content: 'thumbs-up' as const, count: 1, viewerHasReacted: false },
        { content: 'heart' as const, count: 2, viewerHasReacted: false },
      ]
      const signature = reactionSignatureOf(reactions)
      const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', reactions })] })
      const s = yield* storyConversation(activity)
      s.send(
        PullRequestDetailPanelMessage.GotReactorMessage({
          message: ReactorMessage.Focused({ subjectId: 'comment-1', content: 'thumbs-up', signature }),
        }),
      )
      s.resolve(
        ReadPullRequestReactors,
        loaded('comment-1', [
          { content: 'thumbs-up', count: 1, names: ['Bo'] },
          { content: 'heart', count: 2, names: ['Bo', 'Chloé'] },
        ]),
      )
      s.send(
        PullRequestDetailPanelMessage.GotReactorMessage({
          message: ReactorMessage.HoverStarted({ subjectId: 'comment-1', content: 'heart', signature }),
        }),
      )
      expect(s.model.reactors.open).not.toBeNull()
      expect(s.model.reactors.focused).not.toBeNull()
      expect(s.model.reactors.hoverWaiting).not.toBeNull()
      const readings = s.model.reactors.readings
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedSeeChanges() }))
      s.resolve(
        ReadPullRequestViewedFiles,
        PullRequestDetailPanelMessage.GotViewedFilesMessage({
          message: ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: target,
            readSeq: 1,
            afterWrite: 0,
            output: {
              _tag: 'Found',
              viewedFiles: { headSha: detail.headSha, states: {}, truncated: false },
              fetchedAt: DateTime.makeUnsafe(0),
            },
          }),
        }),
      )
      expect(s.model.view).toBe('files')
      expect(s.model.reactors.open).toBeNull()
      expect(s.model.reactors.focused).toBeNull()
      expect(s.model.reactors.hoverWaiting).toBeNull()
      expect(s.model.reactors.readings).toEqual(readings)
    }),
  )
})

describe('reactor bubble visibility', () => {
  it('compares a reaction with the scroll container less the sticky title rather than the window alone', () => {
    const viewport = { width: 1200, height: 900 }
    const container = { left: 100, top: 50, right: 700, bottom: 800 }
    const header = { left: 100, top: 50, right: 700, bottom: 110 }
    const area = reactorVisibleAreaOf(viewport, container, header)
    expect(area).toEqual({ left: 100, top: 110, right: 700, bottom: 800, width: 600, height: 690 })
    expect(reactorAnchorVisibleIn({ left: 200, top: 80, right: 260, bottom: 104 }, area)).toBe(false)
    expect(reactorAnchorVisibleIn({ left: 200, top: 112, right: 260, bottom: 136 }, area)).toBe(true)
    expect(reactorAnchorVisibleIn({ left: 710, top: 200, right: 760, bottom: 224 }, area)).toBe(false)
    expect(reactorAnchorVisibleIn({ left: 200, top: 105, right: 260, bottom: 115 }, area)).toBe(true)
    expect(reactorVisibleAreaOf(viewport, null, null)).toEqual({ left: 0, top: 0, right: 1200, bottom: 900, width: 1200, height: 900 })
  })
})
