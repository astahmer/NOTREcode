import { Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { type StatusItem, StatusItems } from '@notrecode/runtime-contracts/status-items'
import { Effect, Schema, Stream } from 'effect'
import { FocusedThread } from './focused-thread.ts'
import { IslandEvents, type IslandModule } from './island.ts'
import { queryAnswers } from './query-answers.ts'
import { statusChip } from './status-chip.ts'

/**
 * A plugin's `StatusItem` on the web status bar: its text from its query's answers (`StatusItems.text`, the TUI's and
 * `notre status`'s too), nothing while that text is empty, and a press running its page command. The page builds one per
 * declared item (`docklayout` registers it in `statusbar.items`), so the item ships no code.
 */

export const StatusItemMessage = UiSchema.TaggedEnum({ Answered: { text: Schema.NullOr(Schema.String) }, Pressed: {} })

const styles = {
  // A declared item lifts itself to a finger's 44 px: it can stand alone, outside a chip row that does it.
  item: css.class({ phone: { height: 'auto', minHeight: '44px' }, touch: { height: 'auto', minHeight: '44px' } }),
}

/**
 * One item's answers, following the page's focused thread: its query input is refilled with `{threadId}` from
 * `FocusedThread`, or switched to `withoutThread` (and to nothing when the item declares none) while no thread is
 * focused. A focus change restarts the query so the literal placeholder is never sent.
 */
const answersOf = (item: StatusItem) =>
  Stream.unwrap(
    FocusedThread.use(focused =>
      Effect.succeed(
        focused.changes.pipe(
          Stream.switchMap(threadId => {
            const input = StatusItems.input({ query: item.query, threadId: threadId === '' ? undefined : threadId })
            if (input === undefined) return Stream.make(StatusItemMessage.Answered({ text: null }))
            return queryAnswers({ ...item.query, input }).pipe(
              Stream.map(answer => StatusItemMessage.Answered({ text: answer === null ? null : StatusItems.text({ item, answer }) })),
            )
          }),
        ),
      ),
    ),
  )

/** The query answers one declared item draws, following the page's focused thread. */
export class StatusItemAnswers {
  static readonly of = answersOf
}

/** One item's chip, without the page around it: what a scene test drives with its answers. */
export const statusItemComponent = (item: StatusItem) =>
  Html.component({ name: 'StatusItem', model: Schema.NullOr(Schema.String), message: StatusItemMessage, events: IslandEvents })
    .make({
      init: $ => $.set(null),
      subscriptions: () => [Subscription.make('answers', answersOf(item))],
      update: {
        Answered: ($, { text }) => $.set(text),
        Pressed: $ =>
          item.command === undefined
            ? $
            : $.emit(IslandEvents.RunCommand({ command: item.command.command.replace(/^page\./u, ''), input: item.command.input })),
      },
      view: (h, text) => {
        if (text === null) return h.span([])
        const chip = (item.command === undefined ? h.span : h.button.attr('type', 'button').on('click', StatusItemMessage.Pressed()))
          .class(statusChip.chip, styles.item)
          .attr('data-status-item', `${item.plugin}.${item.id}`)
          .attr('data-tip', item.title)
        return (item.tone === undefined ? chip : chip.attr('data-tone', item.tone)).children(text)
      },
    })
    .pipe(Component.provide([FocusedThread.layer], { local: true }))

/** The island the page registers for one declared item. */
export const statusItemIsland = (item: StatusItem) => ({ component: statusItemComponent(item), events: IslandEvents }) satisfies IslandModule
