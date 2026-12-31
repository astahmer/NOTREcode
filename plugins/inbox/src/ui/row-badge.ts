import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { srOnly } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { Effect, Option, Schema, Scope, Stream } from 'effect'
import { inboxChanges, inboxList, inboxMarkRead, ThreadBadge, inboxThreadBadges } from '../contracts.ts'

/**
 * The reader's unread inbox rows about a thread, live (`inbox.threadBadges` on each `inbox.changes`), counted for a screen
 * reader only. A slot item
 * of `thread.row.badges`, which the thread list draws on each row with `{ threadId, inPanel, selected }`.
 *
 * A thread open in a panel is being read, so its notices wear no badge (`inPanel`). The thread the person picked in the
 * list (`selected`) reads its rows: the ones it holds when picked and every one that arrives while it stays picked,
 * through `inbox.markRead`, so every other client's badge clears too. An ask that still waits is the exception on both
 * counts: it keeps its count on the picked and the open row, like every other row, and stays unread until it is answered.
 */

/** What the host handed this row (text, `'true'` or `'false'`): its thread, and whether it is open or picked. */
const RowParams = Schema.Struct({ threadId: Schema.String, inPanel: Schema.Boolean, selected: Schema.Boolean })
type RowParams = typeof RowParams.Type

export const RowBadgeMessage = UiSchema.TaggedEnum({
  Configured: { params: RowParams },
  Received: { badge: ThreadBadge },
  MarkedRead: {},
  Failed: { message: Schema.String },
})

/** The row's own params, read once: a host that redraws a row with other params mounts another badge. */
export class Configure extends Command.Service<Configure>()('inbox-row-badge/Configure', { args: {}, success: RowBadgeMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        Effect.succeed(
          RowBadgeMessage.Configured({
            params: { threadId: params.threadId ?? '', inPanel: params.inPanel === 'true', selected: params.selected === 'true' },
          }),
        )
    }),
  )
}

const Badges = Schema.Struct({ threads: Schema.Array(ThreadBadge) })
const badgesOf = Schema.decodeUnknownOption(Badges)

/**
 * The list's counts, one feed per page that every row shares: read again on each `inbox.changes` signal, never the rows.
 * The list mounts a row's badge anew when its thread is opened or picked, and a badge that read for itself asked for the
 * whole list's counts each time. A badge drawn later takes the last counts, and the feed outlives the moment between a
 * badge that goes and the one that replaces it.
 */
const feeds = new WeakMap<KernelClient['Service'], Stream.Stream<Schema.Json | null>>()
const feedScope = Scope.makeUnsafe()

const listCounts = Effect.fn(function* (client: KernelClient['Service']) {
  const known = feeds.get(Connection.of(client))
  if (known !== undefined) return known
  const counts = queryAnswers({ operation: inboxThreadBadges.id, watch: inboxChanges.id, watchSnapshot: false }).pipe(
    Stream.provideService(KernelClient, client),
  )
  const shared = yield* Stream.share(counts, { capacity: 1, strategy: 'sliding', replay: 1, idleTimeToLive: '5 seconds' }).pipe(Scope.provide(feedScope))
  feeds.set(Connection.of(client), shared)

  return shared
})

/** The row's counts, out of the list's. */
export const rowCounts = (threadId: string) =>
  Stream.unwrap(KernelClient.use(listCounts)).pipe(
    Stream.map(answer => {
      const badges = Option.getOrUndefined(badgesOf(answer))
      if (badges === undefined) return RowBadgeMessage.Failed({ message: 'Notifications unavailable; open the inbox to see them.' })
      return RowBadgeMessage.Received({ badge: badges.threads.find(badge => badge.thread === threadId) ?? { ...none, thread: threadId } })
    }),
  )

/** Reads the rows the picked thread holds that do not wait on the person, the same call `notre inbox read` makes. */
export class ReadThread extends Command.Service<ReadThread>()('inbox-row-badge/ReadThread', {
  args: { thread: Schema.String },
  success: RowBadgeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }) =>
        client.invoke(inboxList, { thread, limit: 200 }).pipe(
          Effect.flatMap(page => {
            const [first, ...rest] = page.items.filter(item => item.kind !== 'needsApproval' && (item.resolvedAt ?? null) === null).map(item => item.id)
            return first === undefined ? Effect.void : client.invoke(inboxMarkRead, { ids: [first, ...rest] })
          }),
          Effect.match({
            onSuccess: () => RowBadgeMessage.MarkedRead(),
            onFailure: error =>
              RowBadgeMessage.Failed({ message: `Could not mark these notifications read (${describeError(error)}); open the inbox to retry.` }),
          }),
        )
    }),
  )
}

const none = { unread: 0, waiting: 0, readable: 0 }

const Model = Schema.Struct({ params: Schema.NullOr(RowParams), badge: Schema.NullOr(ThreadBadge), reading: Schema.Boolean, error: Schema.String })

const Def = Html.component({ name: 'InboxRowBadge', model: Model, message: RowBadgeMessage, events: IslandEvents })

export const RowBadgeNoDeps = Def.make({
  init: $ => $.set({ params: null, badge: null, reading: false, error: '' }).run(Configure.make()),
  subscriptions: $ => {
    const threadId = $.model.params?.threadId ?? ''
    return threadId === '' ? [] : [Subscription.make('inbox', threadId, rowCounts)]
  },
  update: {
    Configured: ($, { params }) => $.evolve({ params }),
    Received: ($, { badge }) => {
      // One read at a time: the read's own change signal answers with the rows left, and those were asked for already.
      const read = $.model.params?.selected === true && badge.readable > 0 && !$.model.reading
      return read ? $.evolve({ badge, reading: true }).run(ReadThread.make({ thread: badge.thread })) : $.evolve({ badge })
    },
    MarkedRead: $ => $.evolve({ reading: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ reading: false, error: message }),
  },
  view: (h, model) => {
    // A thread being read counts only what still waits on the person; a question asked again counts once.
    const count = model.params?.inPanel === true ? (model.badge?.waiting ?? 0) : (model.badge?.unread ?? 0)
    if (count === 0 || model.params === null) return h.span.attr('hidden', '')
    // No pill (owner 2026-12-17, the Doop sidebar): the row's bold title shows it is unread; the count is for a screen reader.
    return h.span
      .attr('data-part', 'unread')
      .attr('aria-label', `${count} unread`)
      .attr('data-error', model.error === '' ? undefined : model.error)
      .class(srOnly)
      .children(count > 99 ? '99+' : String(count))
  },
})

/** The badge on Effect UI: each row reads its own params and its own thread's rows (`local`). */
export const RowBadge = RowBadgeNoDeps.pipe(Component.provide([Configure.layer, ReadThread.layer], { local: true }))

export default { component: RowBadge, events: IslandEvents } satisfies IslandModule
