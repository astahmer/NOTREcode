import { Command, Component, Subscription, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { wallSeconds } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { QrCode, qrView } from '@notrecode/web-plugin/qr'
import { Clock, Effect, Schema, Stream } from 'effect'
import { OriginReach, webLogin, webOrigins } from '../contracts.ts'

/**
 * Pair a phone (owner round 9, dshfiles' sidebar QR): a person's press mints a one-time sign-in link to this server's web
 * UI (`web.login`), drawn as a QR code the phone's camera opens. Nothing is minted until the press, so a panel restored
 * with the layout lets nobody in; the code works once and lives ten minutes. The link opens on an origin a phone reaches
 * (`web.origins`: Tailscale, Wi-Fi or a public URL, never loopback); a picker shows when there are several, and with none
 * the press turns on what a plugin offers (`tailscale.serve.start`) instead of drawing a code nobody can open.
 */

const reachLabels = { tailnet: 'Tailscale', lan: 'Wi-Fi', internet: 'Internet' } satisfies Record<OriginReach, string>

export const PairingCode = Schema.Struct({
  reach: OriginReach,
  /** The origin's host, shown under the code: the link itself carries the one-time token and is never drawn as text. */
  host: Schema.String,
  /** The link as the page's QR code (`@notrecode/web-plugin/qr`). */
  qr: QrCode,
  expiresAt: Schema.Int,
  warnings: Schema.Array(Schema.String),
})

export const Pairing = Schema.Struct({
  /** One reachable origin per kind, best first: the picker's segments. */
  reaches: Schema.Array(OriginReach),
  /** The operation that adds a reachable origin when there is none (`tailscale.serve.start`). */
  enable: Schema.NullOr(Schema.String),
  code: Schema.NullOr(PairingCode),
})
export type Pairing = typeof Pairing.Type

export const PairPhoneMessage = UiSchema.TaggedEnum({
  ClickedShow: {},
  Picked: { reach: OriginReach },
  ClickedEnable: { operation: Schema.String },
  /** `now` is the clock at the answer, so the expiry reads against one moment. */
  Minted: { pairing: Pairing, now: Schema.Int },
  Failed: { message: Schema.String },
  Ticked: { now: Schema.Number },
})

const hostOf = (origin: string) => URL.parse(origin)?.host ?? origin

/**
 * `web.origins`, then `web.login` on the origin of the reach asked for (else the best), then the QR code
 * (`@notrecode/web-plugin/qr-encode`), loaded only when a code is made (its own chunk): the panel's and the rail foot
 * popover's (`./pair-phone-popover.ts`) one way to mint, each answering with its own messages.
 */
const mintPairing = Effect.fn('pairing mint')(function* (client: typeof KernelClient.Service, reach: OriginReach | null) {
  const listed = yield* client.invoke(webOrigins, {})
  const best = new Map<OriginReach, string>()
  for (const entry of listed.origins) if (!best.has(entry.reach)) best.set(entry.reach, entry.origin)
  const reaches = [...best.keys()]
  const picked = (reach === null ? undefined : best.has(reach) ? reach : undefined) ?? reaches[0]
  const enable = listed.enable[0]?.operation ?? null
  const now = yield* Clock.currentTimeMillis
  const origin = picked === undefined ? undefined : best.get(picked)
  if (picked === undefined || origin === undefined) return { pairing: { reaches, enable, code: null }, now }
  const login = yield* client.invoke(webLogin, { origin })
  const qr = yield* Effect.promise(() => import('@notrecode/web-plugin/qr-encode'))
  const code = { reach: picked, host: hostOf(origin), qr: qr.encodeQr(login.link), expiresAt: login.expiresAt, warnings: [...login.warnings] }

  return { pairing: { reaches, enable, code }, now }
})

/** The panel's and the popover's one way to make a code: shared, so both say and do the same. */
export class PairingFlow {
  static readonly mint = mintPairing
  /** A person's press on "Turn on Tailscale": the plugin's own operation, then a code on the origin it added. */
  static readonly enableThenMint = (client: typeof KernelClient.Service, operation: string) =>
    client.invokeById(operation, {}).pipe(Effect.andThen(mintPairing(client, null)))
  static readonly body = <M>(h: Html.H<M>, body: PairingBody<M>): View.Children<M> => pairingBody(h, body)
  /** The countdown's clock, while a code is shown (WhatsApp's linking code counts down the same way). */
  static readonly ticks = <M>(toMessage: (now: number) => M) => wallSeconds.pipe(Stream.map(toMessage))
}

/** `m:ss` left; the page's clock reads a few milliseconds before the server stamps the code, so it floors. */
const timeLeft = (expiresAt: number, now: number) => {
  const seconds = Math.max(0, Math.floor((expiresAt - now) / 1_000))

  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

const bodyStyles = {
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', textAlign: 'center', fontVariantNumeric: 'tabular-nums' }),
  lead: css.class({ alignSelf: 'stretch', margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  route: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', maxWidth: '100%', margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  host: css.class({
    maxWidth: '100%',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-muted',
  }),
  warnings: css.class({ margin: 0, paddingLeft: 2, color: 'warning-ink', fontSize: 'xs' }),
  actions: css.class({ display: 'flex', gap: 1, alignSelf: 'stretch', justifyContent: 'center' }),
  mono: css.class({ fontFamily: 'mono' }),
  leadActions: css.class({ display: 'flex', gap: 1, alignSelf: 'stretch' }),
}

interface PairingBody<M> {
  readonly pairing: Pairing
  readonly now: number
  readonly busy: boolean
  readonly onPick: (reach: OriginReach) => M
  readonly onEnable: (operation: string) => M
  readonly again: M
  /** More buttons beside "New code" (the popover's "Open in a tab"). */
  readonly actions?: View.Children<M>
}

/**
 * The code, the picker and the way out, shared by the panel and the popover. The picker shows only with two reachable
 * kinds; with none, the plugin's button replaces the code, and without one the command that adds an origin does.
 */
const pairingBody = <M>(h: Html.H<M>, body: PairingBody<M>): View.Children<M> => {
  const code = body.pairing.code
  const actions = h.div.class(bodyStyles.actions)
  if (code === null) {
    const enable = body.pairing.enable
    return [
      h.p.class(bodyStyles.lead).attr('data-pair-phone', 'unreachable').children("A phone can't reach this computer yet."),
      enable === null
        ? h.code.class(bodyStyles.lead, bodyStyles.mono).attr('data-pair-phone', 'next-step').children('notre plugins enable tailscale')
        : h.div.class(bodyStyles.leadActions).children(
            Button(h, { props: { type: 'button', disabled: body.busy }, onPress: body.onEnable(enable) })
              .attr('data-pair-phone', 'enable')
              .class(buttonClasses.primarySm)
              .children(body.busy ? 'Turning on…' : 'Turn on Tailscale'),
            ...(body.actions ?? []),
          ),
    ]
  }
  const expired = code.expiresAt <= body.now

  return [
    body.pairing.reaches.length < 2
      ? null
      : PanelParts.segmented(h, {
          label: 'Where the phone opens it',
          value: code.reach,
          choice: true,
          marker: 'data-pair-reach',
          options: body.pairing.reaches.map(reach => ({ value: reach, label: reachLabels[reach] })),
          onPick: body.onPick,
        }),
    expired ? null : qrView(h, { code: code.qr, label: 'QR code that signs a phone in to this notrecode' }).attr('data-pair-phone', 'qr'),
    expired
      ? h.p.class(bodyStyles.note).attr('data-pair-phone', 'expired').children('This code expired.')
      : h.p
          .class(bodyStyles.note)
          .attr('data-pair-phone', 'expiry')
          .children(`One use · expires in ${timeLeft(code.expiresAt, body.now)}`),
    h.p
      .class(bodyStyles.route)
      .children(reachLabels[code.reach], h.code.class(bodyStyles.host).attr('data-pair-phone', 'host').attr('data-tip', code.host).children(code.host)),
    code.warnings.length === 0
      ? null
      : h.ul
          .class(bodyStyles.warnings)
          .attr('role', 'status')
          .children(...code.warnings.map(warning => h.li.children(warning))),
    actions.children(
      Button(h, { props: { type: 'button', disabled: body.busy }, onPress: body.again })
        .attr('data-pair-phone', 'again')
        .class(buttonClasses.secondarySm)
        .children('New code'),
      ...(body.actions ?? []),
    ),
  ]
}

export class MintPairing extends Command.Service<MintPairing>()('pair-phone/MintPairing', {
  args: { reach: Schema.NullOr(OriginReach) },
  success: PairPhoneMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => (args: { readonly reach: OriginReach | null }) =>
        PairingFlow.mint(client, args.reach).pipe(
          Effect.map(minted => PairPhoneMessage.Minted(minted)),
          Effect.catch(error => Effect.succeed(PairPhoneMessage.Failed({ message: describeError(error) }))),
        ),
    ),
  )
}

export class EnablePairing extends Command.Service<EnablePairing>()('pair-phone/EnablePairing', {
  args: { operation: Schema.String },
  success: PairPhoneMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => (args: { readonly operation: string }) =>
        PairingFlow.enableThenMint(client, args.operation).pipe(
          Effect.map(minted => PairPhoneMessage.Minted(minted)),
          Effect.catch(error => Effect.succeed(PairPhoneMessage.Failed({ message: describeError(error) }))),
        ),
    ),
  )
}

const styles = {
  // The dock draws a panel edge to edge: the panel keeps its own margin.
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1.5,
    alignSelf: 'flex-start',
    width: '100%',
    maxWidth: '320px',
    boxSizing: 'border-box',
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
  }),
}

const PairPhoneModel = Schema.Struct({
  pairing: Schema.NullOr(Pairing),
  now: Schema.Int,
  busy: Schema.Boolean,
  error: Schema.String,
})

const PairPhoneDef = Html.component({ name: 'PairPhone', model: PairPhoneModel, message: PairPhoneMessage, events: IslandEvents })

const pickedReach = (pairing: Pairing | null) => pairing?.code?.reach ?? null

export const PairPhoneNoDeps = PairPhoneDef.make({
  init: $ => $.set({ pairing: null, now: 0, busy: false, error: '' }),
  subscriptions: $ => [
    $.model.pairing?.code
      ? Subscription.make(
          'tick',
          PairingFlow.ticks(now => PairPhoneMessage.Ticked({ now })),
        )
      : false,
  ],
  update: {
    ClickedShow: $ => $.evolve({ busy: true, error: '' }).run(MintPairing.make({ reach: pickedReach($.model.pairing) })),
    Picked: ($, { reach }) => $.evolve({ busy: true, error: '' }).run(MintPairing.make({ reach })),
    ClickedEnable: ($, { operation }) => $.evolve({ busy: true, error: '' }).run(EnablePairing.make({ operation })),
    Minted: ($, { pairing, now }) => $.evolve({ pairing, now, busy: false }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    Ticked: ($, { now }) => $.evolve({ now }),
  },
  view: (h, model) =>
    h.div.children(
      h.section
        .attr('id', 'pair-phone-panel')
        .attr('aria-busy', String(model.busy))
        .attr('data-panel-page', '')
        .class(panelClasses.pageLane)
        .children(
          PanelParts.header(h, { title: 'Pair a phone', subtitle: 'Open this installation on a phone with a one-time code.' }),
          model.error === '' ? [] : PanelParts.error(h, { message: model.error, id: 'pair-phone-error' }),
          model.pairing === null
            ? h.div.children(
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PairPhoneMessage.ClickedShow() })
                  .attr('data-pair-phone', 'show')
                  .class(buttonClasses.primarySm)
                  .children(model.busy ? 'Making a code…' : 'Show a pairing code'),
              )
            : h.div
                .class(styles.card)
                .attr('id', 'pair-phone-code')
                .children(
                  ...PairingFlow.body(h, {
                    pairing: model.pairing,
                    now: model.now,
                    busy: model.busy,
                    onPick: reach => PairPhoneMessage.Picked({ reach }),
                    onEnable: operation => PairPhoneMessage.ClickedEnable({ operation }),
                    again: PairPhoneMessage.ClickedShow(),
                  }),
                ),
        ),
    ),
})

/** Pair a phone on Effect UI: its writes go through the page's connection. */
export const PairPhone = PairPhoneNoDeps.pipe(Component.provide([MintPairing.layer, EnablePairing.layer]))

export default { component: PairPhone, events: IslandEvents } satisfies IslandModule
