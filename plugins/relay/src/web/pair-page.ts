import { Command, Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Layer, Schema } from 'effect'
import { Socket } from 'effect/socket'
import { type PairingLink, pairDevice, relayCryptoLayer } from '../client.ts'
import { Pairing } from './pairing.ts'

/**
 * The page a phone opens from a pairing link (`notre pair`), an Effect UI root of its own. Pairing runs the relay
 * handshake in the browser (WebCrypto X25519, HKDF, AES-GCM, Ed25519), keeps the device key and token in
 * `localStorage` (`pairing.ts`), then opens the app through the relay.
 */
const LinkFields = Schema.Struct({
  relay: Schema.String,
  rendezvous: Schema.String,
  installation: Schema.String,
  pairing: Schema.String,
  secret: Schema.String,
  /** The thread an invitation's guest joins (D122); absent for the owner's own phone. */
  thread: Schema.optionalKey(Schema.String),
})

const Phase = Schema.Literals(['ready', 'pairing', 'paired', 'failed'])

const Model = Schema.Struct({
  /** The editable field, read only while the field is (a submit is pending). */
  name: Schema.String,
  /** The trimmed name `PairThisDevice` carried, taken once on submit: the device's name, whatever the field says after. */
  submitted: Schema.String,
  phase: Phase,
  deviceId: Schema.String,
  /** The match code both screens show (`XXXX-XXXX`); empty until the handshake answers. */
  sas: Schema.String,
  error: Schema.String,
})

export const PairMessage = UiSchema.TaggedEnum({
  Named: { value: Schema.String },
  Submitted: {},
  Paired: { deviceId: Schema.String, sas: Schema.String },
  Failed: { message: Schema.String },
  Opened: {},
  Left: {},
})

export class PairThisDevice extends Command.Service<PairThisDevice>()('pair/PairThisDevice', {
  args: { link: LinkFields, name: Schema.String },
  success: PairMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((args: { readonly link: PairingLink; readonly name: string }) =>
      pairDevice({ link: args.link, name: args.name }).pipe(
        Effect.tap(credentials => Effect.sync(() => Pairing.remember(credentials))),
        Effect.map(credentials => PairMessage.Paired({ deviceId: credentials.deviceId, sas: credentials.sas })),
        Effect.provide(Layer.mergeAll(Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)),
        Effect.catch(error => Effect.succeed(PairMessage.Failed({ message: describeError(error) }))),
      ),
    ),
  )
}

export class OpenApp extends Command.Service<OpenApp>()('pair/OpenApp', {
  args: { thread: Schema.optionalKey(Schema.String) },
  success: PairMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((args: { readonly thread?: string }) =>
      Effect.sync(() => {
        Pairing.openApp(args.thread)
        return PairMessage.Left()
      }),
    ),
  )
}

const styles = {
  page: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    maxWidth: '30rem',
    minHeight: '100vh',
    marginInline: 'auto',
    padding: 3,
    color: 'fg',
    backgroundColor: 'bg',
    fontFamily: 'sans',
    phone: { padding: 2 },
  }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold' }),
  facts: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto 1fr',
    gap: 1,
    margin: 0,
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    fontSize: 'sm',
    '& dt': { color: 'fg-muted' },
    '& dd': { margin: 0, fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' },
  }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  label: css.class({ fontSize: 'sm', color: 'fg-muted' }),
  field: css.class({
    boxSizing: 'border-box',
    minHeight: '44px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    _focus: { borderColor: 'border-strong' },
    _disabled: { color: 'fg-muted', cursor: 'not-allowed' },
  }),
  status: css.class({ margin: 0, fontSize: 'md', color: 'success-ink' }),
  code: css.class({ fontFamily: 'mono', fontSize: 'xl', fontWeight: 'semibold', letterSpacing: 'open', color: 'fg' }),
}

/** `did:key:z6Mk…` is long; the head and tail are what a person compares with `notre relay status`. */
const shortDid = (did: string) => (did.length > 28 ? `${did.slice(0, 16)}…${did.slice(-8)}` : did)

/** What the handshake needs from the link; the thread is the page's to open afterwards, not the handshake's. */
const linkOf = (props: PairingLink): PairingLink => ({
  relay: props.relay,
  rendezvous: props.rendezvous,
  installation: props.installation,
  pairing: props.pairing,
  secret: props.secret,
})

const PairDef = Html.component({ name: 'Pair', props: LinkFields, model: Model, message: PairMessage })

export const PairNoDeps = PairDef.make({
  init: () => ({ name: 'Phone', submitted: '', phase: 'ready' as const, deviceId: '', sas: '', error: '' }),
  update: ($, message) =>
    PairMessage.match(message, {
      Named: ({ value }) => ($.model.phase === 'pairing' ? $.evolve({}) : $.evolve({ name: value })),
      Submitted: () => {
        const submitted = $.model.name.trim()
        return $.model.phase === 'pairing' || $.model.phase === 'paired' || submitted === ''
          ? $.evolve({})
          : $.evolve({ phase: 'pairing' as const, submitted, error: '' }).run(PairThisDevice.make({ link: linkOf($.props), name: submitted }))
      },
      Paired: ({ deviceId, sas }) => $.evolve({ phase: 'paired' as const, deviceId, sas }),
      Failed: ({ message: error }) => $.evolve({ phase: 'failed' as const, error }),
      Opened: () => $.run(OpenApp.make($.props.thread === undefined ? {} : { thread: $.props.thread })),
      Left: () => $.evolve({}),
    }),
  view: (h, model) =>
    h.main
      .attrs({ id: 'pair', 'data-phase': model.phase })
      .class(classes(phoneTargets, styles.page))
      .children(
        h.h1.class(styles.title).children('Pair this device'),
        h.dl
          .class(styles.facts)
          .children(
            h.dt.children('Installation'),
            h.dd.attrs({ id: 'pair-installation', title: h.props.installation }).children(shortDid(h.props.installation)),
            h.dt.children('Relay'),
            h.dd.attr('id', 'pair-relay').children(h.props.relay),
          ),
        model.phase === 'paired'
          ? h.div.class(styles.form).children(
              h.p.attrs({ id: 'pair-status', role: 'status' }).class(styles.status).children(`Paired as ${model.submitted}.`),
              h.p.attr('id', 'pair-sas').class(styles.code).children(model.sas),
              h.p
                .attr('id', 'pair-sas-note')
                .class(settingsNote)
                .children(
                  h.props.thread === undefined
                    ? 'Compare this code with the installation before it lets this device in; the installation confirms the device with notre devices confirm.'
                    : 'Read this code to the person who invited you: they let this device in from Share, and it opens only the thread they shared.',
                ),
              Button(h, { props: { type: 'button' }, onPress: PairMessage.Opened() })
                .attr('id', 'pair-open')
                .class(buttonClasses.primary)
                .children(h.props.thread === undefined ? 'Open NOTREcode' : 'Open the shared thread'),
            )
          : h.form
              .class(styles.form)
              .on('submit', PairMessage.Submitted())
              .children(
                h.label.attr('for', 'pair-name').class(styles.label).children('Device name'),
                h.input
                  .attrs({ type: 'text', id: 'pair-name', autocomplete: 'off' })
                  // Locked while the handshake runs: the device being paired already carries this name.
                  .attr('disabled', model.phase === 'pairing' ? '' : undefined)
                  .class(styles.field)
                  .value(model.name)
                  .on('input', ({ value }) => PairMessage.Named({ value })),
                Button(h, { props: { type: 'submit', disabled: model.phase === 'pairing' || model.name.trim() === '' } })
                  .attr('id', 'pair-submit')
                  .class(buttonClasses.primary)
                  .children(model.phase === 'pairing' ? 'Pairing…' : 'Pair'),
                model.phase === 'failed' && h.p.attrs({ id: 'pair-error', role: 'alert' }).class(inlineError).children(model.error),
              ),
        h.p.class(settingsNote).children('End-to-end encrypted: the relay forwards ciphertext only. The link works once.'),
      ),
})

const Pair = PairNoDeps.pipe(Component.provide([PairThisDevice.layer, OpenApp.layer]))

/** Mounts the pairing page for one link in place of the app; `pair-route.ts` runs it when the fragment holds a link. */
export const mountPairing = (link: PairingLink, container: HTMLElement): void => {
  document.title = 'Pair with NOTREcode'
  Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        // The props keep the thread the link names, so the page opens it after pairing; the handshake gets `linkOf`.
        yield* BrowserHost.mountEffect(Pair, link.thread === undefined ? linkOf(link) : { ...linkOf(link), thread: link.thread }, container, { head: false })
        yield* Effect.never
      }),
    ),
  )
}
