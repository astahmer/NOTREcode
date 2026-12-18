import { Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { PreviewCard } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { fieldOf, type StatusItem, StatusItems } from '@notrecode/runtime-contracts/status-items'
import { Effect, Schema, Stream } from 'effect'
import { classes, truncate } from './design.ts'
import { FocusedThread } from './focused-thread.ts'
import { hoverCard } from './hover-card.ts'
import { HoverIntent, hoverIntent } from './hover-intent.ts'
import { IslandEvents, type IslandModule } from './island.ts'
import { queryAnswers } from './query-answers.ts'

/**
 * A plugin's `StatusItem` on the web status bar: its text from its query's answers (`StatusItems.text`, the TUI's and
 * `notre status`'s too), nothing while that text is empty, and a press running its page command. The page builds one per
 * declared item (`docklayout` registers it in `statusbar.items`), so the item ships no code.
 */

export const StatusItemMessage = UiSchema.TaggedEnum({
  Answered: { text: Schema.NullOr(Schema.String), rows: Schema.Array(Schema.String) },
  Pressed: {},
  Pointed: {},
  Left: {},
  Rested: {},
  ClosedCard: {},
})

const StatusItemModel = Schema.Struct({ text: Schema.NullOr(Schema.String), rows: Schema.Array(Schema.String), card: HoverIntent })

/** The one card a chip has: the hover intent's item id. */
const cardId = 'card'

/** The rows an item's `lines` field names in its answer (`notre status`'s rows); strings only. */
const rowsOf = (item: StatusItem, answer: Schema.Json): ReadonlyArray<string> => {
  const value = item.lines === undefined ? undefined : item.lines.split('.').reduce<Schema.Json | undefined>(fieldOf, answer)
  return Array.isArray(value) ? value.filter(row => typeof row === 'string') : []
}

const styles = {
  // The status bar's quiet segment (the account and host chips): 20 px, a hover fill only, 44 px under a finger.
  item: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    boxSizing: 'border-box',
    height: '20px',
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
    lineHeight: 'snug',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    '&[data-tone="accent"]': { color: 'accent-ink' },
    '&[data-tone="warning"]': { color: 'warning-ink' },
    '&[data-tone="danger"]': { color: 'danger-ink' },
    '&:is(button)': { cursor: 'pointer', _hover: { color: 'fg', backgroundColor: 'bg-hover' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { height: 'auto', minHeight: '44px' },
    touch: { height: 'auto', minHeight: '44px' },
  }),
  card: css.class({ width: '360px' }),
  row: css.class({ display: 'block', paddingBlock: 0.5, paddingInline: 1, fontSize: 'xs', color: 'fg' }),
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
            if (input === undefined) return Stream.make(StatusItemMessage.Answered({ text: null, rows: [] }))
            return queryAnswers({ ...item.query, input }).pipe(
              Stream.map(answer =>
                answer === null
                  ? StatusItemMessage.Answered({ text: null, rows: [] })
                  : StatusItemMessage.Answered({ text: StatusItems.text({ item, answer }), rows: rowsOf(item, answer) }),
              ),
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

/**
 * One item's chip, without the page around it: what a scene test drives with its answers. An item that declares `lines`
 * opens a hover card listing those rows once the pointer rests on the chip (GitHub's and Linear's hovercards, the thread
 * list's row card): the shared card surface and hover intent, so it opens and lingers as every other card does.
 */
export const statusItemComponent = (item: StatusItem) =>
  Html.component({ name: 'StatusItem', model: StatusItemModel, message: StatusItemMessage, events: IslandEvents })
    .make({
      init: $ => $.set({ text: null, rows: [], card: hoverIntent.idle }),
      subscriptions: $ => [
        Subscription.make('answers', answersOf(item)),
        ...hoverIntent.subscriptions({
          key: 'status-card',
          state: $.model.card,
          rested: () => StatusItemMessage.Rested(),
          closed: () => StatusItemMessage.ClosedCard(),
        }),
      ],
      update: {
        Answered: ($, { text, rows }) => $.evolve({ text: () => text, rows: () => rows }),
        Pressed: $ =>
          item.command === undefined
            ? $
            : $.emit(IslandEvents.RunCommand({ command: item.command.command.replace(/^page\./u, ''), input: item.command.input })),
        Pointed: $ => $.evolve({ card: card => hoverIntent.pointed(card, cardId) }),
        Left: $ => $.evolve({ card: card => hoverIntent.left(card, cardId) }),
        Rested: $ => $.evolve({ card: card => hoverIntent.rested(card, cardId) }),
        ClosedCard: $ => $.evolve({ card: () => hoverIntent.closed() }),
      },
      view: (h, model) => {
        if (model.text === null) return h.span([])
        const id = `${item.plugin}.${item.id}`
        const base = (item.command === undefined ? h.span : h.button.attr('type', 'button').on('click', StatusItemMessage.Pressed()))
          .class(styles.item)
          .attr('id', `status-item-${item.plugin}-${item.id}`)
          .attr('data-status-item', id)
        const toned = item.tone === undefined ? base : base.attr('data-tone', item.tone)
        if (item.lines === undefined) return toned.attr('data-tip', item.title).children(model.text)
        const chip = toned
          .on('mouseenter', StatusItemMessage.Pointed())
          .on('mouseleave', StatusItemMessage.Left())
          .on('focus', ({ focusVisible }) => (focusVisible ? StatusItemMessage.Pointed() : undefined))
          .on('blur', () => StatusItemMessage.Left())
          .children(model.text)
        return h.span.children(
          chip,
          PreviewCard(h, {
            key: 'status-card',
            props: {
              open: model.card.open !== '' && model.rows.length > 0,
              triggerId: `status-item-${item.plugin}-${item.id}`,
              side: 'top',
              align: 'start',
              sideOffset: 6,
              collisionPadding: 8,
              positionMethod: 'fixed',
            },
            onEmit: { RequestedOpen: () => undefined, RequestedClose: () => StatusItemMessage.ClosedCard(), Settled: () => undefined },
            view: card =>
              h.div.children(
                card.portal(h.div)?.children(
                  card.positioner(h.div.class(hoverCard.positioner)).children(
                    card
                      .popup(h.div.class(classes(hoverCard.popup, styles.card)))
                      .attr('data-status-card', id)
                      .on('mouseenter', StatusItemMessage.Pointed())
                      .on('mouseleave', StatusItemMessage.Left())
                      .children(
                        h.div.class(hoverCard.head).children(h.span.class(hoverCard.title).children(item.title)),
                        ...model.rows.map(row =>
                          h.div.class(classes(styles.row, truncate)).attr('data-status-card-row', '').attr('data-tip', row).children(row),
                        ),
                      ),
                  ),
                ),
              ),
          }),
        )
      },
    })
    .pipe(Component.provide([FocusedThread.layer], { local: true }))

/** The island the page registers for one declared item. */
export const statusItemIsland = (item: StatusItem) => ({ component: statusItemComponent(item), events: IslandEvents }) satisfies IslandModule
