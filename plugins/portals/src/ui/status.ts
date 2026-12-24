import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { describeError } from '@notrecode/web-plugin/errors'
import { FocusedThread, focusedThread } from '@notrecode/web-plugin/focused-thread'
import { Clock, Effect, Layer, Predicate, Schema, Stream } from 'effect'
import { PortalListed, portalsClose, portalsList, portalsTicket } from '../contracts.ts'
import { openTab, timeLeft } from './portal-rows.ts'
import { statusChip } from '@notrecode/web-plugin/status-chip'

/**
 * "2 portals" in the status bar (`statusbar.items`): how many of the focused thread's portals are reachable right now,
 * and which, each with the three things a person does to one: open it in a tab, copy the link a viewer opens, close it
 * for everyone. It follows the page's focused thread (`FocusedThread`; a slot input's `threadId` wins), so a thread
 * switch keeps the chip mounted and reads the next thread's portals. It re-reads `portals.list` every `pollEvery`, so an
 * expiry or a close from the CLI shows up without a reload. It draws nothing for a thread with no open portal, and hides
 * for good when the caller may not read the list: a denial is not an error in the status bar. Closing ends every
 * viewer's session, so the chip asks first and only then calls `portals.close { confirm: true }`.
 */

/** One indexed read per thread: a person sees a close or an expiry within seconds. */
const pollEvery = '15 seconds'

export const PortalsStatusMessage = UiSchema.TaggedEnum({
  /** `portals.list` for `thread` at `now`; an empty `thread` means the page has none focused. */
  Loaded: { thread: Schema.String, portals: Schema.Array(PortalListed), now: Schema.Number },
  /** `denied`: this page may not read the list, so the chip hides and stops asking. */
  Failed: { denied: Schema.Boolean },
  /** The thread the page has focused, now and each time it changes: another one than the last is read. */
  Followed: { thread: Schema.String },
  /** The poll came round: read again. */
  Refreshed: {},
  /** The kit's popover asked to open (a press on the chip) or to close (the chip again, a press outside, Escape). */
  ListOpened: {},
  ListClosed: {},
  Asking: { id: Schema.String },
  Kept: {},
  OpenAsked: { id: Schema.String },
  CopyAsked: { id: Schema.String },
  CloseAsked: {},
  Closed: { id: Schema.String },
  Noticed: { notice: Schema.String },
})

/**
 * `portals.list`: only the portals still open count; a closed or expired row belongs to the audit trail. The thread is
 * the page's, not the chip's: the slot's input first, else the focused thread at the moment of the read.
 */
export class LoadPortals extends Command.Service<LoadPortals>()('portals-status/LoadPortals', {
  args: {},
  success: PortalsStatusMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const focused = yield* FocusedThread

      return () => {
        const thread = params.threadId ?? focused.current()
        if (thread === '') return Effect.succeed(PortalsStatusMessage.Loaded({ thread, portals: [], now: 0 }))
        return Effect.all([client.invoke(portalsList, { thread }), Clock.currentTimeMillis]).pipe(
          Effect.match({
            onSuccess: ([rows, now]) =>
              PortalsStatusMessage.Loaded({ thread, portals: rows.filter(row => row.status === 'open' && row.closedAt === null), now }),
            onFailure: error => PortalsStatusMessage.Failed({ denied: Predicate.isTagged(error, 'OperationDenied') }),
          }),
        )
      }
    }),
  )
}

/** `portals.ticket` then a tab: a gateway ticket lasts 60 seconds, so the chip mints one per press and never keeps it. */
export class OpenPortal extends Command.Service<OpenPortal>()('portals-status/OpenPortal', {
  args: { id: Schema.String },
  success: PortalsStatusMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(portalsTicket, { id }).pipe(
          Effect.match({
            onSuccess: ({ url }) =>
              openTab(url)
                ? PortalsStatusMessage.Noticed({ notice: '' })
                : PortalsStatusMessage.Noticed({ notice: 'The browser blocked the new tab. Allow pop-ups for this page, then press Open again.' }),
            onFailure: error => PortalsStatusMessage.Noticed({ notice: `${describeError(error)}. Reopen the chip to retry.` }),
          }),
        )
    }),
  )
}

/** The ticket's URL onto the clipboard: what one viewer opens within its 60 seconds. */
export class CopyTicket extends Command.Service<CopyTicket>()('portals-status/CopyTicket', {
  args: { id: Schema.String },
  success: PortalsStatusMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(portalsTicket, { id }).pipe(
          Effect.flatMap(({ url }) => copyText(url)),
          Effect.match({
            onSuccess: copied =>
              PortalsStatusMessage.Noticed({
                notice: copied
                  ? 'Link copied. It opens this portal for one viewer for 60 seconds.'
                  : 'This browser refused the clipboard. Open the portal and copy its address from the tab.',
              }),
            onFailure: error => PortalsStatusMessage.Noticed({ notice: `${describeError(error)}. Reopen the chip to retry.` }),
          }),
        )
    }),
  )
}

/** `confirm: true` because a close ends every viewer's session at once: the chip asked, this is the answer. */
export class ClosePortal extends Command.Service<ClosePortal>()('portals-status/ClosePortal', {
  args: { id: Schema.String },
  success: PortalsStatusMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(portalsClose, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => PortalsStatusMessage.Closed({ id }),
            onFailure: error => PortalsStatusMessage.Noticed({ notice: `${describeError(error)}. Reopen the chip to retry.` }),
          }),
        )
    }),
  )
}

const styles = {
  wrap: css.class({ display: 'inline-flex', alignItems: 'center' }),
  // Above the chip, in the top layer the kit places it in: the status row is the window's bottom edge.
  popover: css.class({
    boxSizing: 'border-box',
    width: 'min(320px, calc(100vw - 16px))',
    maxHeight: '60vh',
    overflow: 'auto',
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
  }),
  list: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 0.25, minHeight: '44px', paddingBlock: 0.5 }),
  title: css.class({ fontSize: 'sm', overflowWrap: 'anywhere' }),
  meta: css.class({ fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75, paddingBlock: 0.25 }),
  action: css.class({
    minHeight: '44px',
    minWidth: '44px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  /** The confirm step of a close carries the weight of the close itself: it is the button a person means. */
  confirm: css.class({ borderColor: 'danger', fontWeight: 'semibold' }),
  notice: css.class({ margin: 0, marginTop: 0.5, fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
}

const PortalsStatusModel = Schema.Struct({
  /** The thread the page had focused at the last read. */
  followed: Schema.String,
  /** The thread the last read was for; `''` before the first read and while the page focuses none. */
  thread: Schema.String,
  /** Only the portals still open. */
  portals: Schema.Array(PortalListed),
  /** The read's clock: the time left is a model value, not a render. */
  now: Schema.Number,
  /** The caller may not read the list: nothing to draw, no poll running. */
  denied: Schema.Boolean,
  open: Schema.Boolean,
  /** The portal whose close waits on a second press: a close ends every viewer's session. */
  asking: Schema.NullOr(Schema.String),
  /** One line under the list: what the last action did, or what to do instead; `''` for none. */
  notice: Schema.String,
})

type PortalsStatusModel = typeof PortalsStatusModel.Type

const PortalsStatusDef = Html.component({ name: 'PortalsStatus', model: PortalsStatusModel, message: PortalsStatusMessage, events: IslandEvents })

const countOf = (count: number): string => (count === 1 ? '1 portal' : `${count} portals`)

const detailOf = (row: PortalListed, now: number): string =>
  [row.port === undefined ? undefined : `127.0.0.1:${row.port}`, timeLeft(row, now)].filter(Predicate.isNotUndefined).join(' · ')

const initial: PortalsStatusModel = { followed: '', thread: '', portals: [], now: 0, denied: false, open: false, asking: null, notice: '' }

const rowActions = PortalsStatusDef.fragment((h, model: PortalsStatusModel, row: PortalListed) =>
  model.asking === row.id
    ? h.div
        .class(styles.actions)
        .children(
          h.span.class(styles.meta).children(`Close ${row.title} for everyone?`),
          h.button
            .attr('type', 'button')
            .attr('aria-label', `Close ${row.title} for everyone`)
            .class(styles.action, styles.confirm)
            .on('click', PortalsStatusMessage.CloseAsked())
            .children('Close for everyone'),
          h.button
            .attr('type', 'button')
            .attr('aria-label', `Keep ${row.title} open`)
            .class(styles.action)
            .on('click', PortalsStatusMessage.Kept())
            .children('Keep it open'),
        )
    : h.div.class(styles.actions).children(
        h.button
          .attr('type', 'button')
          .attr('aria-label', `Open ${row.title}`)
          .class(styles.action)
          .on('click', PortalsStatusMessage.OpenAsked({ id: row.id }))
          .children('Open'),
        h.button
          .attr('type', 'button')
          .attr('aria-label', `Copy the link to ${row.title}`)
          .class(styles.action)
          .on('click', PortalsStatusMessage.CopyAsked({ id: row.id }))
          .children('Copy link'),
        // Ending every viewer's session is a decision: one press asks, the next one closes.
        h.button
          .attr('type', 'button')
          .attr('aria-label', `Close ${row.title}`)
          .class(styles.action)
          .on('click', PortalsStatusMessage.Asking({ id: row.id }))
          .children('Close'),
      ),
)

const listView = PortalsStatusDef.fragment((h, model: PortalsStatusModel) =>
  h.div.children(
    h.ul
      .attr('aria-label', 'Portals on this thread')
      .class(styles.list)
      .children(
        ...model.portals.map(row =>
          h.li
            .key(row.id)
            .attr('data-portal', row.id)
            .class(styles.row)
            .children(h.span.class(styles.title).children(row.title), h.span.class(styles.meta).children(detailOf(row, model.now)), rowActions(h, model, row)),
        ),
      ),
    model.notice === '' ? [] : h.p.attr('role', 'status').class(styles.notice).children(model.notice),
  ),
)

export const PortalsStatusNoDeps = PortalsStatusDef.make({
  init: $ => $.set({ ...initial, followed: focusedThread.current() }).run(LoadPortals.make()),
  update: {
    Loaded: ($, { thread, portals, now }) => {
      const followed = thread !== $.model.thread
      return $.evolve({
        thread,
        portals,
        now,
        denied: false,
        open: followed ? false : $.model.open && portals.length > 0,
        asking: followed || !portals.some(row => row.id === $.model.asking) ? null : $.model.asking,
        notice: followed ? '' : $.model.notice,
      })
    },
    Failed: ($, { denied }) => (denied ? $.set({ ...initial, followed: $.model.followed, thread: $.model.thread, denied: true }) : $.evolve({ portals: [] })),
    Followed: ($, { thread }) => {
      if (thread === $.model.followed) return $
      const followed = $.evolve({ followed: thread })
      return $.model.denied ? followed : followed.run(LoadPortals.make())
    },
    Refreshed: $ => ($.model.denied ? $ : $.run(LoadPortals.make())),
    ListOpened: $ => $.evolve({ open: true, asking: null, notice: '' }),
    ListClosed: $ => $.evolve({ open: false, asking: null, notice: '' }),
    Asking: ($, { id }) => $.evolve({ asking: id, notice: '' }),
    Kept: $ => $.evolve({ asking: null, notice: '' }),
    OpenAsked: ($, { id }) => $.evolve({ notice: '' }).run(OpenPortal.make({ id })),
    CopyAsked: ($, { id }) => $.evolve({ notice: '' }).run(CopyTicket.make({ id })),
    CloseAsked: $ => ($.model.asking === null ? $ : $.evolve({ notice: '' }).run(ClosePortal.make({ id: $.model.asking }))),
    Closed: ($, { id }) =>
      $.evolve({ portals: $.model.portals.filter(row => row.id !== id), asking: null, notice: 'Portal closed for everyone.' }).run(LoadPortals.make()),
    Noticed: ($, { notice }) => $.evolve({ asking: null, notice }),
  },
  subscriptions: ({ model }) => [
    Subscription.make(
      'focused',
      Stream.unwrap(FocusedThread.use(focused => Effect.succeed(focused.changes.pipe(Stream.map(thread => PortalsStatusMessage.Followed({ thread })))))),
    ),
    // A denied read stops the poll: retrying cannot help a page that may not read the list.
    !model.denied &&
      Subscription.make(
        'poll',
        Stream.tick(pollEvery).pipe(
          Stream.drop(1),
          Stream.map(() => PortalsStatusMessage.Refreshed()),
        ),
      ),
  ],
  view: (h, model) => {
    if (model.denied || model.portals.length === 0) return h.span.attr('data-portals-status', 'hidden').attr('role', 'status')
    const count = countOf(model.portals.length)
    // The kit's Popover, the page's one popover contract (golden rule 15): a press on the chip, outside it or Escape asks
    // to close, and the focus goes back to the chip.
    return h.div
      .attr('data-portals-status', String(model.portals.length))
      .class(styles.wrap)
      .children(
        Popover(h, {
          key: 'portals-list',
          props: { open: model.open, id: 'portals-list', triggerId: 'portals-chip', side: 'top', align: 'start', sideOffset: 4, collisionPadding: 8 },
          onEmit: {
            RequestedOpen: () => PortalsStatusMessage.ListOpened(),
            RequestedClose: () => PortalsStatusMessage.ListClosed(),
            Settled: () => undefined,
          },
          view: popover => {
            const portal = popover.portal(h.dialog.class(statusChip.floating))
            return h.span.class(styles.wrap).children(
              popover.trigger({
                element: h.button
                  .attr('id', 'portals-chip')
                  .attr('aria-label', `Portals on this thread: ${count}`)
                  .attr('data-tip', model.portals.map(row => `${row.title} · ${detailOf(row, model.now)}`).join(', '))
                  .class(statusChip.chip)
                  .children(count),
              }),
              ...(portal === undefined
                ? []
                : [
                    portal.children(
                      popover
                        .positioner(h.div.class(statusChip.floating))
                        .children(popover.popup(h.div).attr('data-portals-list', '').class(styles.popover).children(listView(h, model))),
                    ),
                  ]),
            )
          },
        }),
      )
  },
})

/** `local`: each instance reads its own `IslandParams` (its slot input's thread), never a sibling island's. */
export const PortalsStatus = PortalsStatusNoDeps.pipe(
  Component.provide([LoadPortals.layer.pipe(Layer.provide(FocusedThread.layer)), OpenPortal.layer, CopyTicket.layer, ClosePortal.layer, FocusedThread.layer], {
    local: true,
  }),
)

export default { component: PortalsStatus, events: IslandEvents } satisfies IslandModule
