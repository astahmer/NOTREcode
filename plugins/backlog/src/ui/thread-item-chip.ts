import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Effect, Schema } from 'effect'
import { backlogList, type Item } from '../contracts.ts'

/**
 * The backlog item a thread is an attempt at, in its header (owner 2026-12-12, beside the breadcrumb and the work chip):
 * the tracker key it mirrors when it has one (`ENG-42`, `#412`, as Linear's and GitHub's headers show it), opening the
 * issue; else its own id, opening the Board on it. Read from the items' own `thread` links: nothing new is stored. A
 * thread no item links to draws nothing.
 */

const Linked = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** The tracker issue it mirrors: its key and its page; null for an item that lives only here. */
  external: Schema.NullOr(Schema.Struct({ key: Schema.String, url: Schema.String, source: Schema.String })),
})
type Linked = typeof Linked.Type

export const Message = UiSchema.TaggedEnum({
  Loaded: { items: Schema.Array(Linked) },
  Failed: {},
  Opened: { id: Schema.String },
})

/** The items that link this thread, newest link first: an attempt before a mention. */
export const ThreadItems = {
  of: (items: ReadonlyArray<Item>, threadId: string): ReadonlyArray<Linked> =>
    items
      .flatMap(item => {
        const links = item.links.filter(link => link.type === 'thread' && link.target === threadId)
        if (links.length === 0) return []
        const attempt = links.some(link => link.relation === 'attempt')
        const at = Math.max(...links.map(link => link.at))
        return [{ item, attempt, at }]
      })
      .toSorted((left, right) => Number(right.attempt) - Number(left.attempt) || right.at - left.at)
      .map(({ item }) => ({
        id: item.id,
        title: item.title,
        external: item.external === null ? null : { key: item.external.key, url: item.external.url, source: item.external.source },
      })),
}

export class Load extends Command.Service<Load>()('backlog-thread-item-chip/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(Message.Failed())
          : client.invoke(backlogList, { thread: threadId }).pipe(
              Effect.match({
                onSuccess: board => Message.Loaded({ items: ThreadItems.of(board.items, threadId) }),
                onFailure: () => Message.Failed(),
              }),
            )
    }),
  )
}

const styles = {
  /** A ticket: the Board's item glyph. */
  itemIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='8'/%3E%3Ccircle cx='12' cy='12' r='2'/%3E%3C/svg%3E")`,
  }),
  key: css.class({ maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }),
  link: css.class({ textDecoration: 'none' }),
}

const Model = Schema.Struct({ items: Schema.Array(Linked), loaded: Schema.Boolean })

const Def = Html.component({ name: 'ThreadItemChip', model: Model, message: Message, events: IslandEvents })

export const ThreadItemChipNoDeps = Def.make({
  init: $ => $.set({ items: [], loaded: false }).run(Load.make()),
  update: {
    Loaded: ($, { items }) => $.evolve({ items, loaded: true }),
    Failed: $ => $.evolve({ items: [], loaded: true }),
    Opened: ($, { id }) => $.emit(IslandEvents.OpenPanel({ kind: 'backlog.board', params: { item: id } })),
  },
  view: (h, model) => {
    const first = model.items[0]
    if (first === undefined) return h.span.attr('data-thread-item', model.loaded ? 'none' : 'loading').attr('hidden', '')
    const icon = h.span.class(headerChip.icon, styles.itemIcon).attr('aria-hidden', 'true')
    // An issue opens where it lives; an item of this board opens the Board on it.
    return first.external === null
      ? h.button
          .attr('type', 'button')
          .attr('data-thread-item', first.id)
          .attr('aria-label', `Backlog item ${first.id}: ${first.title}`)
          .attr('data-tip', first.title)
          .attr('data-tip-side', 'bottom')
          .class(headerChip.chip)
          .on('click', Message.Opened({ id: first.id }))
          .children(icon, h.span.class(headerChip.label, styles.key).children(first.id))
      : h.a
          .attr('href', first.external.url)
          .attr('target', '_blank')
          .attr('rel', 'noopener noreferrer')
          .attr('data-thread-item', first.id)
          .attr('data-thread-issue', first.external.key)
          .attr('aria-label', `${first.external.source} issue ${first.external.key}: ${first.title}`)
          .attr('data-tip', first.title)
          .attr('data-tip-side', 'bottom')
          .class(headerChip.chip, styles.link)
          .children(icon, h.span.class(headerChip.label, styles.key).children(first.external.key))
  },
})

export const ThreadItemChip = ThreadItemChipNoDeps.pipe(Component.provide([Load.layer], { local: true }))

export default { component: ThreadItemChip, events: IslandEvents } satisfies IslandModule
