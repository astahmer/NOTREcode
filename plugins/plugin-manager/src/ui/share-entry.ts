import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { Button, Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { ShareIntent } from '@notrecode/web-plugin/share-intent'
import { Duration, Effect, Schema } from 'effect'
import { sharingStart, sharingStatus, SharingStatus } from '../contracts.ts'

/**
 * Share on a solo home (multiplayer M34, solo-and-team M1): the people plugins are off, so the invitations plugin's Share
 * is not in the thread header; this one stands in its place. A press says what sharing turns on, and Turn on sharing
 * writes `sharing: true` (`sharing.start`), loads them live and hands over to the real Share, which opens by itself
 * (`ShareIntent`). Nothing is shared with anyone until the person invites someone there.
 *
 * It draws nothing once the invitations plugin serves (a shared home: its Share is here, and this one makes no request),
 * nor for a page that may not turn sharing on (`sharing.status` refused).
 */

export const ShareEntryMessage = UiSchema.TaggedEnum({
  /** The installation already shares, or this page may not change that: draw nothing. */
  Hidden: {},
  /** `threadId`: the thread whose header this is, so the palette's "Share this thread" opens only its own Share; `asked`: that press came before this Share could hear it. */
  Solo: { status: SharingStatus, threadId: Schema.optionalKey(Schema.String), asked: Schema.optionalKey(Schema.Boolean) },
  /** "Share this thread" from the palette (`ShareIntent.event`, M36): the same sheet a press opens. */
  Asked: {},
  Clicked: {},
  Closed: {},
  ClickedStart: {},
  Started: {},
  Failed: { message: Schema.String },
})

/**
 * The header is drawn anew with each thread and the answer is the installation's, so one answer serves the threads opened
 * within a minute. Sharing turned on needs no newer one: the invitations plugin then serves, and this Share steps aside.
 */
const statusMaxAge = Duration.toMillis(Duration.minutes(1))

/** Whether to draw at all: no read where the invitations plugin's Share is already drawn. */
export class CheckSharing extends Command.Service<CheckSharing>()('share-entry/Check', { args: {}, success: ShareEntryMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams)['threadId'] ?? ''

      return () =>
        pageOperations.serves(['invites.create'])
          ? Effect.succeed(ShareEntryMessage.Hidden())
          : client.invoke(sharingStatus, {}, { maxAge: statusMaxAge }).pipe(
              Effect.flatMap(status =>
                Effect.gen(function* () {
                  if (status.on) return ShareEntryMessage.Hidden()
                  return ShareEntryMessage.Solo({ status, threadId, asked: yield* ShareIntent.take(threadId) })
                }),
              ),
              Effect.catch(() => Effect.succeed(ShareEntryMessage.Hidden())),
            )
    }),
  )
}

/** Turn on sharing: the person's press, then the real Share opens for this thread. */
export class StartSharing extends Command.Service<StartSharing>()('share-entry/Start', { args: {}, success: ShareEntryMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams)['threadId'] ?? ''

      return () =>
        client.invoke(sharingStart, {}).pipe(
          Effect.andThen(ShareIntent.ask(thread)),
          Effect.as(ShareEntryMessage.Started()),
          Effect.catch(error => Effect.succeed(ShareEntryMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const styles = {
  lead: css.class({ margin: 0, fontSize: 'sm', color: 'fg' }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  name: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  description: css.class({ fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  note: css.class({ margin: 0, fontSize: 'xs', color: 'fg-muted' }),
  error: css.class({ margin: 0, fontSize: 'xs', color: 'danger-ink' }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  /** `unknown` until the first read answers: nothing draws, so a shared home never flashes this Share. */
  state: Schema.Literals(['unknown', 'hidden', 'solo']),
  status: Schema.NullOr(SharingStatus),
  open: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
})
type Model = typeof Model.Type

export const shareEntryComponent = Html.component({ name: 'ShareEntry', model: Model, message: ShareEntryMessage, events: IslandEvents }).make({
  init: $ => $.set({ threadId: '', state: 'unknown', status: null, open: false, busy: false, error: '' }).run(CheckSharing.make()),
  update: {
    Hidden: $ => $.evolve({ state: 'hidden', open: false }),
    Solo: ($, { status, threadId, asked }) => $.evolve({ state: 'solo', status, threadId: threadId ?? $.model.threadId, open: $.model.open || asked === true }),
    Asked: $ => ($.model.state === 'solo' ? $.evolve({ open: true, error: '' }).run(CheckSharing.make()) : $),
    Clicked: $ => $.evolve({ open: !$.model.open, error: '' }),
    Closed: $ => ($.model.busy ? $ : $.evolve({ open: false })),
    ClickedStart: $ => ($.model.busy ? $ : $.evolve({ busy: true, error: '' }).run(StartSharing.make())),
    // The people plugins load in this generation: the invitations plugin's Share takes this place and opens.
    Started: $ => $.evolve({ state: 'hidden', open: false, busy: false }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  // The palette's "Share this thread", for this header's thread only.
  subscriptions: ({ model }) => [
    HtmlSubscription.onCustomEvent(ShareIntent.event, ({ detail }) =>
      model.threadId !== '' && ShareIntent.threadOf(detail) === model.threadId ? ShareEntryMessage.Asked() : undefined,
    ),
  ],
  view: (h, model) => {
    const status = model.status
    if (model.state !== 'solo' || status === null) return h.span.attr('data-share-entry', 'none').attr('hidden', '')
    const triggerId = 'share-entry-open'
    return Popover(h, {
      key: 'share-entry',
      props: {
        open: model.open,
        triggerId,
        side: 'bottom',
        align: 'end',
        sideOffset: 6,
        collisionPadding: 8,
        collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
      },
      onEmit: { RequestedOpen: () => ShareEntryMessage.Clicked(), RequestedClose: () => ShareEntryMessage.Closed(), Settled: () => undefined },
      view: popover => {
        const portal = popover.portal(h.dialog)
        return h.span.children(
          popover.trigger({
            element: h.button
              .attr('type', 'button')
              .attr('id', triggerId)
              .class(classes(headerChip.outlined, headerChip.inMenu))
              .attr('data-share-entry', 'open')
              .attr('aria-label', 'Share')
              .attr('data-tip', 'Private: only you use this installation')
              .attr('data-tip-side', 'bottom')
              .children(h.span.class(classes(headerChip.icon, iconMasks.users)).attr('aria-hidden', 'true'), h.span.class(headerChip.label).children('Share')),
          }),
          !(portal === undefined || !model.open) &&
            portal.children(
              popover.backdrop(h.div.class(anchoredPanel.layer)),
              popover.positioner(h.div.class(anchoredPanel.positioner)).children(
                popover
                  .popup(h.div.class(classes(anchoredPanel.popup, phoneTargets)))
                  .attr('data-share-entry', 'sheet')
                  .attr('aria-label', 'Enable sharing')
                  .attr('aria-busy', String(model.busy))
                  .children(
                    h.div.class(anchoredPanel.header).children(h.h2.class(anchoredPanel.title).children('Share')),
                    h.div.class(anchoredPanel.body).children(
                      h.p.class(styles.lead).children('Only you use this installation. Sharing enables what a second person needs:'),
                      h.ul
                        .class(styles.list)
                        .attr('data-share-entry', 'adds')
                        .children(
                          ...status.adds.map(add =>
                            h.li
                              .key(add.id)
                              .class(styles.row)
                              .attr('data-plugin', add.id)
                              .children(h.span.class(styles.name).children(add.name), h.span.class(styles.description).children(add.description)),
                          ),
                        ),
                      h.p.class(styles.note).children('Nothing is shared until you invite someone. Disable any of them again in Settings › Plugins.'),
                      model.error === '' ? [] : h.p.class(styles.error).attr('role', 'alert').children(model.error),
                    ),
                    h.div.class(anchoredPanel.footer).children(
                      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ShareEntryMessage.Closed() })
                        .attr('data-share-entry', 'cancel')
                        .class(buttonClasses.ghostSm)
                        .children('Cancel'),
                      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ShareEntryMessage.ClickedStart() })
                        .attr('data-share-entry', 'start')
                        .class(buttonClasses.primarySm)
                        .children(model.busy ? 'Enabling…' : 'Enable sharing'),
                    ),
                  ),
              ),
            ),
        )
      },
    })
  },
})

export default {
  component: shareEntryComponent.pipe(Component.provide([CheckSharing.layer, StartSharing.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
