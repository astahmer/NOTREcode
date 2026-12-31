import { pageCode } from '@notrecode/web-plugin/page-part'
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
import { Notice } from '@notrecode/web-plugin/notice'
import { PluginNeeds } from '@notrecode/web-plugin/plugin-needs'
import { QrCode, qrView } from '@notrecode/web-plugin/qr'
import { Clock, Effect, Schedule, Schema, Stream } from 'effect'
import { OriginReach, webSignIn, webOrigins } from '../contracts.ts'

/**
 * Pair a phone (owner round 9, dshfiles' sidebar QR): a person's press mints a one-time sign-in link to this server's web
 * UI (`web.signIn`), drawn as a QR code the phone's camera opens. Nothing is minted until the press, so a panel restored
 * with the layout lets nobody in; the code works once and lives ten minutes. The link opens on an origin a phone reaches
 * (`web.origins`: Wi-Fi, Tailscale or a public URL, never loopback). Tailscale is the default choice when the tailnet
 * reaches this server now, since only it keeps working once the phone leaves the Wi-Fi; else Wi-Fi (owner, 2026-12-20). The
 * picker always offers both: a kind not reachable yet draws the button that turns it on
 * (`web.listenOnLan`, `tailscale.serve.start`), and that press is the consent, never the open or the pick.
 */

export const reachLabels = { tailnet: 'Tailscale', lan: 'Wi-Fi', internet: 'Internet' } satisfies Record<OriginReach, string>
const enableLabels = { tailnet: 'Enable Tailscale', lan: 'Listen on Wi-Fi', internet: 'Enable' } satisfies Record<OriginReach, string>
/** Tailscale's choice while its plugin is off: the press turns the plugin on, then its serve. */
const tailscalePlugin = 'plugins.enable'
const publicUrlSetting = 'web-auth.publicUrl'
/** The picker's order; the default pick is `defaultReach`'s. */
const choiceOrder: ReadonlyArray<OriginReach> = ['lan', 'tailnet', 'internet']

const PairingChoice = Schema.Struct({
  reach: OriginReach,
  /** The operation that makes this kind reachable first; null when a phone reaches it now. */
  operation: Schema.NullOr(Schema.String),
})

export const PairingCode = Schema.Struct({
  reach: OriginReach,
  /** The origin's host, shown under the code: the link itself carries the one-time token and is never drawn as text. */
  host: Schema.String,
  /** The link as the page's QR code (`@notrecode/web-plugin/qr`). */
  qr: QrCode,
  expiresAt: Schema.Int,
  /** Everything else the link needs; the plain-HTTP warning is `plainHttp`, drawn with its fix. */
  warnings: Schema.Array(Schema.String),
  plainHttp: Schema.Boolean,
})

export const Pairing = Schema.Struct({
  /** The picker's segments, Wi-Fi first: each kind a phone reaches now or a plugin can turn on. */
  choices: Schema.Array(PairingChoice),
  /** The segment shown; null when there is nothing to pick. */
  picked: Schema.NullOr(OriginReach),
  /** Null while the picked kind still needs turning on. */
  code: Schema.NullOr(PairingCode),
})
export type Pairing = typeof Pairing.Type

export const PairPhoneMessage = UiSchema.TaggedEnum({
  ClickedShow: {},
  Picked: { reach: OriginReach },
  ClickedEnable: { operation: Schema.String, reach: OriginReach },
  ClickedPublicUrl: {},
  /** `now` is the clock at the answer, so the expiry reads against one moment. */
  Minted: { pairing: Pairing, now: Schema.Int },
  Failed: { message: Schema.String },
  Ticked: { now: Schema.Number },
})

const hostOf = (origin: string) => URL.parse(origin)?.host ?? origin

/**
 * `web.origins`, then `web.signIn` on the origin of the reach asked for (else the best), then the QR code
 * (`@notrecode/web-plugin/qr-encode`), loaded only when a code is made (its own chunk): the panel's and the rail foot
 * popover's (`./pair-phone-popover.ts`) one way to mint, each answering with its own messages.
 */
/** `web.origins` as the picker's segments, Wi-Fi first: the best origin of each reachable kind, then what a plugin turns on. */
const pairingChoices = (listed: typeof webOrigins.output.Type) => {
  const origins = new Map<OriginReach, string>()
  for (const reach of choiceOrder) {
    const origin = listed.origins.find(entry => entry.reach === reach)?.origin
    if (origin !== undefined) origins.set(reach, origin)
  }
  const choices = choiceOrder.flatMap((reach): ReadonlyArray<typeof PairingChoice.Type> => {
    if (origins.has(reach)) return [{ reach, operation: null }]
    const operation = listed.enable.find(entry => entry.reach === reach)?.operation ?? (reach === 'tailnet' ? tailscalePlugin : undefined)
    return operation === undefined ? [] : [{ reach, operation }]
  })

  return { choices, origins }
}

/** Tailscale when a phone reaches it now, else the first choice: a tailnet pairing keeps working away from the Wi-Fi. */
const defaultReach = (choices: ReadonlyArray<typeof PairingChoice.Type>): OriginReach | null =>
  choices.find(choice => choice.reach === 'tailnet' && choice.operation === null)?.reach ?? choices[0]?.reach ?? null

const mintPairing = Effect.fn('pairing mint')(function* (client: typeof KernelClient.Service, reach: OriginReach | null) {
  const { choices, origins } = pairingChoices(yield* client.invoke(webOrigins, {}))
  const picked = choices.find(choice => choice.reach === reach)?.reach ?? defaultReach(choices)
  const now = yield* Clock.currentTimeMillis
  const origin = picked === null ? undefined : origins.get(picked)
  if (picked === null || origin === undefined) return { pairing: { choices, picked, code: null }, now }
  const login = yield* client.invoke(webSignIn, { origin, device: true })
  const qr = yield* pageCode(() => import('@notrecode/web-plugin/qr-encode'))
  const code = {
    reach: picked,
    host: hostOf(origin),
    qr: qr.encodeQr(login.link),
    expiresAt: login.expiresAt,
    warnings: login.warnings.filter(warning => warning !== login.plainHttp),
    plainHttp: login.plainHttp !== undefined,
  }

  return { pairing: { choices, picked, code }, now }
})

/**
 * After a press, the kind it turned on can take a server restart to appear (`web.listenOnLan` hands the port to a
 * successor bound to the LAN): the page asks again, through the dropped connection, until the successor lists it.
 */
const handover = Schedule.spaced('500 millis').pipe(Schedule.upTo({ duration: '60 seconds' }))

const mintOnceReachable = (client: typeof KernelClient.Service, reach: OriginReach) =>
  mintPairing(client, reach).pipe(
    Effect.sandbox,
    Effect.retry(handover),
    Effect.catch(Effect.failCause),
    Effect.repeat({ schedule: handover, until: minted => minted.pairing.code !== null }),
  )

/** The panel's and the popover's one way to make a code: shared, so both say and do the same. */
export class PairingFlow {
  static readonly mint = mintPairing
  static readonly choices = pairingChoices
  static readonly defaultReach = defaultReach
  /**
   * A person's press on "Listen on Wi-Fi" or "Turn on Tailscale": the plugin's own operation, then a code on that kind.
   * With the Tailscale plugin off, the one press turns the plugin on and then its serve.
   */
  static readonly enableThenMint = (
    client: typeof KernelClient.Service,
    operation: string,
    reach: OriginReach,
  ): Effect.Effect<{ readonly pairing: Pairing; readonly now: number }, unknown> =>
    operation === tailscalePlugin
      ? client.invokeById(tailscalePlugin, { id: 'tailscale' }).pipe(
          Effect.andThen(mintPairing(client, reach)),
          Effect.flatMap(minted => {
            const next = minted.pairing.choices.find(choice => choice.reach === reach)?.operation
            return minted.pairing.code === null && typeof next === 'string' && next !== tailscalePlugin
              ? PairingFlow.enableThenMint(client, next, reach)
              : Effect.succeed(minted)
          }),
        )
      : client.invokeById(operation, {}).pipe(Effect.andThen(mintOnceReachable(client, reach)))
  /** The pick shows before the server answers: the old code stays, dimmed, until the new one replaces it. */
  static readonly pick = (pairing: Pairing | null, reach: OriginReach): Pairing | null =>
    pairing === null ? null : { choices: pairing.choices, picked: reach, code: pairing.code }
  /** Settings, searched for the public URL: the fix for plain HTTP without Tailscale. */
  static readonly openPublicUrl = PluginNeeds.setUp(publicUrlSetting)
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
  qr: css.class({ transitionProperty: 'opacity', transitionDuration: 'fast', '&[data-stale="true"]': { opacity: 0.35 } }),
  notice: css.class({ alignSelf: 'stretch' }),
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
  readonly onEnable: (operation: string, reach: OriginReach) => M
  readonly again: M
  readonly onPublicUrl: M
  /** More buttons beside "New code" (the popover's "Open in a tab"). */
  readonly actions?: View.Children<M>
}

/**
 * The code, the picker and the way out, shared by the panel and the popover. The picker shows with two choices; a picked
 * kind not reachable yet draws its plugin's button in place of the code, and with no choice at all the command that adds one.
 */
const pairingBody = <M>(h: Html.H<M>, body: PairingBody<M>): View.Children<M> => {
  const { choices, picked, code } = body.pairing
  const tailnet = choices.find(choice => choice.reach === 'tailnet')
  const actions = h.div.class(bodyStyles.actions)
  const picker =
    choices.length < 2 || picked === null
      ? null
      : PanelParts.segmented(h, {
          label: 'Where the phone opens it',
          value: picked,
          choice: true,
          marker: 'data-pair-reach',
          options: choices.map(choice => ({ value: choice.reach, label: reachLabels[choice.reach] })),
          onPick: body.onPick,
        })
  const operation = choices.find(choice => choice.reach === picked)?.operation ?? null
  if (code === null) {
    if (picked === null) return [picker]
    return [
      picker,
      choices.some(choice => choice.operation === null)
        ? null
        : h.p.class(bodyStyles.lead).attr('data-pair-phone', 'unreachable').children("A phone can't reach this machine yet."),
      operation === null
        ? h.p.class(bodyStyles.note).attr('aria-busy', 'true').attr('data-pair-phone', 'making').children('Making a code…')
        : h.div.class(bodyStyles.leadActions).children(
            Button(h, { props: { type: 'button', disabled: body.busy }, onPress: body.onEnable(operation, picked) })
              .attr('data-pair-phone', 'enable')
              .class(buttonClasses.primarySm)
              .children(body.busy ? 'Turning on…' : enableLabels[picked]),
            ...(body.actions ?? []),
          ),
    ]
  }
  const expired = code.expiresAt <= body.now
  // A pick waiting on its code: the old one stays, dimmed and unscannable by intent, so the press shows at once.
  const stale = code.reach !== picked
  const useTailscale =
    tailnet === undefined
      ? []
      : [
          {
            label: 'Use Tailscale',
            primary: true,
            busyLabel: 'Turning on…',
            onPress: tailnet.operation === null ? body.onPick('tailnet') : body.onEnable(tailnet.operation, 'tailnet'),
          },
        ]

  return [
    picker,
    expired
      ? null
      : qrView(h, { code: code.qr, label: 'QR code that signs a phone in to this notrecode' })
          .attr('data-pair-phone', 'qr')
          .attr('data-stale', String(stale))
          .attr('aria-busy', String(stale))
          .class(bodyStyles.qr),
    stale
      ? h.p.class(bodyStyles.note).attr('aria-live', 'polite').children('Making a code…')
      : expired
        ? h.p.class(bodyStyles.note).attr('data-pair-phone', 'expired').children('This code expired.')
        : h.p
            .class(bodyStyles.note)
            .attr('data-pair-phone', 'expiry')
            .children(`One use · expires in ${timeLeft(code.expiresAt, body.now)}`),
    stale
      ? null
      : h.p.class(bodyStyles.route).children(h.code.class(bodyStyles.host).attr('data-pair-phone', 'host').attr('data-tip', code.host).children(code.host)),
    stale || !code.plainHttp
      ? null
      : h.div.class(bodyStyles.notice).children(
          Notice.view(h, {
            tone: 'warning',
            marker: 'plain-http',
            busy: body.busy,
            text: 'Plain HTTP: the sign-in link travels in the clear on this network.',
            actions: [...useTailscale, { label: 'Set public URL', onPress: body.onPublicUrl }],
          }),
        ),
    stale || code.warnings.length === 0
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
  args: { operation: Schema.String, reach: OriginReach },
  success: PairPhoneMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => (args: { readonly operation: string; readonly reach: OriginReach }) =>
        PairingFlow.enableThenMint(client, args.operation, args.reach).pipe(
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

const pickedReach = (pairing: Pairing | null) => pairing?.picked ?? null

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
    Picked: ($, { reach }) => $.evolve({ pairing: PairingFlow.pick($.model.pairing, reach), error: '' }).run(MintPairing.make({ reach })),
    ClickedEnable: ($, { operation, reach }) => $.evolve({ busy: true, error: '' }).run(EnablePairing.make({ operation, reach })),
    ClickedPublicUrl: $ => $.emit(PairingFlow.openPublicUrl),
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
                    onEnable: (operation, reach) => PairPhoneMessage.ClickedEnable({ operation, reach }),
                    again: PairPhoneMessage.ClickedShow(),
                    onPublicUrl: PairPhoneMessage.ClickedPublicUrl(),
                  }),
                ),
        ),
    ),
})

/** Pair a phone on Effect UI: its writes go through the page's connection. */
export const PairPhone = PairPhoneNoDeps.pipe(Component.provide([MintPairing.layer, EnablePairing.layer]))

export default { component: PairPhone, events: IslandEvents } satisfies IslandModule
