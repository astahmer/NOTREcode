import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { inlineError } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Schema } from 'effect'
import { OriginReach } from '../contracts.ts'
import { Pairing, PairingFlow } from './pair-phone.ts'

/**
 * The rail foot's QR (owner round 35 #2; dshfiles' phone-pairing `PairingQrButton`): a popover beside the rail with the
 * QR code drawn inline, not a panel. Each open mints one fresh single-use sign-in link (`web.signIn`, a person's press),
 * and closing forgets it, as dshfiles discards its offer. "Open in a tab" still opens the Pair a phone panel.
 */

export const PairPopoverMessage = UiSchema.TaggedEnum({
  Configured: { compact: Schema.Boolean },
  Opened: {},
  Closed: {},
  Minted: { pairing: Pairing, now: Schema.Int },
  Failed: { message: Schema.String },
  PressedAgain: {},
  Picked: { reach: OriginReach },
  PressedEnable: { operation: Schema.String, reach: OriginReach },
  PressedTab: {},
  PressedPublicUrl: {},
  Ticked: { now: Schema.Number },
})

export class Configure extends Command.Service<Configure>()('pair-phone-popover/Configure', { args: {}, success: PairPopoverMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(IslandParams, params => () => Effect.succeed(PairPopoverMessage.Configured({ compact: params.compact !== 'false' }))),
  )
}

export class Mint extends Command.Service<Mint>()('pair-phone-popover/Mint', {
  args: { reach: Schema.NullOr(OriginReach) },
  success: PairPopoverMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => (args: { readonly reach: OriginReach | null }) =>
        PairingFlow.mint(client, args.reach).pipe(
          Effect.map(minted => PairPopoverMessage.Minted(minted)),
          Effect.catch(error => Effect.succeed(PairPopoverMessage.Failed({ message: describeError(error) }))),
        ),
    ),
  )
}

/** "Listen on Wi-Fi" or "Turn on Tailscale": the plugin's operation, then a code on the kind it turned on. */
export class Enable extends Command.Service<Enable>()('pair-phone-popover/Enable', {
  args: { operation: Schema.String, reach: OriginReach },
  success: PairPopoverMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => (args: { readonly operation: string; readonly reach: OriginReach }) =>
        PairingFlow.enableThenMint(client, args.operation, args.reach).pipe(
          Effect.map(minted => PairPopoverMessage.Minted(minted)),
          Effect.catch(error => Effect.succeed(PairPopoverMessage.Failed({ message: describeError(error) }))),
        ),
    ),
  )
}

const styles = {
  host: css.class({ display: 'contents' }),
  rail: css.class({ justifyContent: 'center' }),
  menuRow: css.class({ flex: 1, minWidth: 0, justifyContent: 'flex-start' }),
  floating: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible' }),
  // dshfiles' popover: 18 rem, the code centred, its words under it.
  popup: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1.5,
    width: 'min(288px, calc(100vw - 16px))',
    padding: 2,
    // The phone menu's rows sit mid-screen: a shorter card fits above its row.
    phone: { gap: 1, padding: 1.5 },
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  title: css.class({ alignSelf: 'stretch', margin: 0, fontSize: 'sm', fontWeight: 'semibold' }),
  placeholder: css.class({ width: '208px', height: '208px', borderRadius: 'md', backgroundColor: 'bg-muted' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', textAlign: 'center' }),
}

const Model = Schema.Struct({
  compact: Schema.NullOr(Schema.Boolean),
  open: Schema.Boolean,
  pairing: Schema.NullOr(Pairing),
  now: Schema.Int,
  busy: Schema.Boolean,
  error: Schema.String,
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'PairPhonePopover', model: Model, message: PairPopoverMessage, events: IslandEvents })

const body = Def.fragment((h, model: Model) => {
  if (model.error !== '')
    return [
      h.p.attr('role', 'alert').attr('data-pair-phone', 'error').class(inlineError).children(model.error),
      h.button
        .attr('type', 'button')
        .attr('data-pair-phone', 'retry')
        .class(buttonClasses.secondarySm)
        .on('click', PairPopoverMessage.PressedAgain())
        .children('Retry'),
    ]
  const pairing = model.pairing
  if (pairing === null)
    return [h.span.class(styles.placeholder).attr('aria-hidden', 'true'), h.p.class(styles.note).attr('aria-busy', 'true').children('Making a pairing code…')]
  return PairingFlow.body(h, {
    pairing,
    now: model.now,
    busy: model.busy,
    onPick: reach => PairPopoverMessage.Picked({ reach }),
    onEnable: (operation, reach) => PairPopoverMessage.PressedEnable({ operation, reach }),
    again: PairPopoverMessage.PressedAgain(),
    onPublicUrl: PairPopoverMessage.PressedPublicUrl(),
    actions: [
      h.button
        .attr('type', 'button')
        .attr('data-pair-phone', 'tab')
        .class(buttonClasses.ghostXs)
        .on('click', PairPopoverMessage.PressedTab())
        .children('Open in a tab'),
    ],
  })
})

export const PairPhonePopoverNoDeps = Def.make({
  init: $ => $.set({ compact: null, open: false, pairing: null, now: 0, busy: false, error: '' }).run(Configure.make()),
  subscriptions: $ => [
    $.model.open && $.model.pairing?.code
      ? Subscription.make(
          'tick',
          PairingFlow.ticks(now => PairPopoverMessage.Ticked({ now })),
        )
      : false,
  ],
  update: {
    Configured: ($, { compact }) => $.evolve({ compact }),
    // One fresh single-use code per open; closing forgets it (dshfiles' `onOpenChange`).
    Opened: $ => $.evolve({ open: true, pairing: null, busy: true, error: '' }).run(Mint.make({ reach: null })),
    Closed: $ => $.evolve({ open: false, pairing: null, busy: false, error: '' }),
    Minted: ($, { pairing, now }) => ($.model.open ? $.evolve({ pairing, now, busy: false, error: '' }) : $),
    Failed: ($, { message }) => ($.model.open ? $.evolve({ busy: false, error: message }) : $),
    PressedAgain: $ => $.evolve({ busy: true, error: '' }).run(Mint.make({ reach: $.model.pairing?.picked ?? null })),
    Picked: ($, { reach }) => $.evolve({ pairing: PairingFlow.pick($.model.pairing, reach), error: '' }).run(Mint.make({ reach })),
    PressedEnable: ($, { operation, reach }) => $.evolve({ busy: true, error: '' }).run(Enable.make({ operation, reach })),
    PressedTab: $ => $.evolve({ open: false, pairing: null }).emit(IslandEvents.OpenPanel({ kind: 'pair-phone', params: {} })),
    PressedPublicUrl: $ => $.evolve({ open: false, pairing: null }).emit(PairingFlow.openPublicUrl),
    Ticked: ($, { now }) => $.evolve({ now }),
  },
  view: (h, model) => {
    if (model.compact === null) return h.span.attr('hidden', '')
    const compact = model.compact
    return h.span.class(styles.host).children(
      Popover(h, {
        key: 'pair-phone',
        props: {
          open: model.open,
          id: 'pair-phone-popover',
          triggerId: 'pair-phone',
          side: compact ? 'right' : 'top',
          align: compact ? 'end' : 'start',
          // Clear of the rail's edge: the rail is 60 px and the button sits in its middle (the bell's offset).
          sideOffset: compact ? 22 : 4,
          collisionPadding: 8,
        },
        onEmit: {
          RequestedOpen: () => PairPopoverMessage.Opened(),
          RequestedClose: () => PairPopoverMessage.Closed(),
          Settled: () => undefined,
        },
        view: popover => {
          const glyph = h.span.attr('aria-hidden', 'true').class(iconMasks.qr)
          // No tooltip while the popover is open: on a phone it covered the popover's buttons.
          const trigger = h.button
            .attr('id', 'pair-phone')
            .attr('type', 'button')
            .attr('data-tip', model.open ? undefined : 'Pair a phone')
          const portal = popover.portal(h.dialog.class(styles.floating))
          return h.span.class(styles.host).children(
            popover.trigger({
              element: compact
                ? trigger.attr('aria-label', 'Pair a phone').attr('data-tip-side', 'right').class(buttonClasses.iconHeader, styles.rail).children(glyph)
                : trigger.class(buttonClasses.ghost, styles.menuRow).children(glyph, 'Pair a phone'),
            }),
            portal !== undefined &&
              portal.children(
                popover.positioner(h.div.class(styles.floating)).children(
                  popover
                    .popup(h.div)
                    .attr('data-pair-phone', 'popover')
                    .attr('aria-label', 'Pair a phone')
                    .class(styles.popup)
                    .children(h.p.class(styles.title).children('Pair a phone'), ...body(h, model)),
                ),
              ),
          )
        },
      }),
    )
  },
})

/** Each placement (rail, phone menu) keeps its own open state and code (`local`). */
export const PairPhonePopover = PairPhonePopoverNoDeps.pipe(Component.provide([Configure.layer, Mint.layer, Enable.layer], { local: true }))

export default { component: PairPhonePopover, events: IslandEvents } satisfies IslandModule
