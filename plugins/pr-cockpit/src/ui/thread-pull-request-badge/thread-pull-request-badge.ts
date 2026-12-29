import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import type { IslandModule } from '@notrecode/web-plugin'
import { Effect, Schema, Stream } from 'effect'
import { ThreadPullRequestBadge } from '../../domain/current-pull-request.ts'
import { AggregateStateGlyph } from '../components/pull-request-status-icons.ts'
import { css } from '@notrecode/design/css'
import { threadBadgeUpdates } from './thread-pull-request-badges-feed.ts'

export const ThreadPullRequestBadgeMessage = UiSchema.TaggedEnum({
  CompletedReadBadgeParams: { threadId: Schema.String },
  ReceivedThreadPullRequestBadge: { badge: Schema.NullOr(ThreadPullRequestBadge) },
  FailedThreadPullRequestBadges: {},
})
export type ThreadPullRequestBadgeMessage = typeof ThreadPullRequestBadgeMessage.Type

export class ReadBadgeParams extends Command.Service<ReadBadgeParams>()('pr-cockpit/ReadBadgeParams', {
  args: {},
  success: ThreadPullRequestBadgeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(ThreadPullRequestBadgeMessage.CompletedReadBadgeParams({ threadId: params.threadId ?? '' }))
    }),
  )
}

const ThreadPullRequestBadgeModel = Schema.Struct({
  threadId: Schema.String,
  badge: Schema.NullOr(ThreadPullRequestBadge),
})

const badgeMessages = (threadId: string) =>
  threadBadgeUpdates(threadId).pipe(
    Stream.map(badge => ThreadPullRequestBadgeMessage.ReceivedThreadPullRequestBadge({ badge })),
    Stream.catchCause(() => Stream.make(ThreadPullRequestBadgeMessage.FailedThreadPullRequestBadges())),
  )

const stateWords = {
  open: 'open',
  draft: 'draft',
  merged: 'merged',
  closed: 'closed',
  unknown: 'waiting for forge state',
} satisfies Readonly<Record<ThreadPullRequestBadge['state'], string>>

export const describeThreadPullRequestBadge = (badge: ThreadPullRequestBadge): string =>
  [
    `Pull request #${badge.pullRequest.number}, ${stateWords[badge.state]}${badge.title === null ? '' : `: ${badge.title}`}`,
    badge.otherOpenCount > 0 && `${badge.otherOpenCount} more open`,
  ]
    .filter(part => part !== false)
    .join(', ')

const styles = {
  badge: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    paddingInline: 0.5,
    borderRadius: 'xs',
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    lineHeight: 'snug',
    whiteSpace: 'nowrap',
  }),
  more: css.class({ color: 'fg-subtle' }),
}

const ThreadPullRequestBadgeDef = Html.component({
  name: 'ThreadPullRequestBadge',
  model: ThreadPullRequestBadgeModel,
  message: ThreadPullRequestBadgeMessage,
  events: IslandEvents,
})

const ThreadPullRequestBadgeNoDeps = ThreadPullRequestBadgeDef.make({
  init: $ => $.set({ threadId: '', badge: null }).run(ReadBadgeParams.make()),
  subscriptions: $ => ($.model.threadId === '' ? [] : [Subscription.make('thread-pull-request-badge', $.model.threadId, badgeMessages)]),
  update: {
    CompletedReadBadgeParams: ($, { threadId }) => $.evolve({ threadId }),
    ReceivedThreadPullRequestBadge: ($, { badge }) => $.evolve({ badge }),
    FailedThreadPullRequestBadges: $ => $.evolve({ badge: null }),
  },
  view: (h, model) => {
    const { badge } = model
    if (badge === null) {
      return h.span.attr('hidden', '')
    }
    const label = describeThreadPullRequestBadge(badge)
    return h.span
      .class(styles.badge)
      .attr('role', 'img')
      .attr('aria-label', label)
      .attr('data-tip', label)
      .attr('data-thread-pull-request-badge', badge.state)
      .children(
        AggregateStateGlyph(h, badge.state),
        `#${badge.pullRequest.number}`,
        badge.otherOpenCount > 0 && h.span.class(styles.more).children(`+${badge.otherOpenCount}`),
      )
  },
})

export const ThreadPullRequestBadgeIsland = ThreadPullRequestBadgeNoDeps.pipe(Component.provide([ReadBadgeParams.layer], { local: true }))

export default { component: ThreadPullRequestBadgeIsland, events: IslandEvents } satisfies IslandModule
