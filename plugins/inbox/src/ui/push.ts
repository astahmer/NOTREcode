import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { switchControl } from '@notrecode/web-plugin/switch'
import { Context, Effect, Layer, Schema } from 'effect'
import { pushList, pushPublicKey, pushSubscribe, pushUnsubscribe } from '../web-push/contracts.ts'

/**
 * Settings › Notifications: Web Push for this browser or installed app (ported from the page module `ui/push.js` to a
 * typed Effect UI island). The opt-in is per device — the browser mints the subscription — so the section needs the
 * page's `Notification` and `navigator.serviceWorker`, which a sandboxed frame does not have. Turning it on stores the
 * subscription through `push.subscribe`; the server sends to it from the inbox's delivery tap.
 *
 * The device surface is one small adapter (`PushDevice`), which a test replaces with a real object: the component only
 * knows "supported", "permission", "subscribe" and "unsubscribe".
 */

/** The browser's `Notification.permission`, as this section reports it. */
export const PushPermission = Schema.Literals(['default', 'granted', 'denied'])
export type PushPermission = typeof PushPermission.Type

export const PushStatus = Schema.Struct({
  /** This browser has a `Notification` constructor, a service worker and `PushManager`. */
  supported: Schema.Boolean,
  permission: PushPermission,
  /** `push.list` holds a subscription for this page's origin: this device already receives. */
  subscribed: Schema.Boolean,
})
export type PushStatus = typeof PushStatus.Type

export const PushSettingsMessage = UiSchema.TaggedEnum({
  Ready: { status: PushStatus },
  /** The person moved the switch: the next read is the device's answer, never a guess from the click. */
  Toggled: {},
  Done: { notice: Schema.String },
  Failed: { error: Schema.String },
})

/** What `push.subscribe` takes, as the browser reports it (`PushSubscription.toJSON`). */
export interface DeviceSubscription {
  readonly endpoint: string
  readonly keys: { readonly p256dh: string; readonly auth: string }
  /** What the device says it is, for the row a person reads in `push.list`. */
  readonly label: string
}

/** This device could not be subscribed or read: the message is the sentence the section shows. */
export class PushDeviceFailure extends Schema.TaggedError<PushDeviceFailure>()('PushDeviceFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The browser's push surface, as this section uses it. A page without one answers `unsupported` and never touches the
 * rest, so a browser that cannot receive push still draws the section.
 */
export interface PushDeviceShape {
  readonly unsupported: Effect.Effect<boolean>
  readonly permission: Effect.Effect<PushPermission>
  /**
   * Opens the browser's permission prompt and remembers its answer. Only iOS shows the prompt during a user gesture, so
   * the turn-on call starts it before it awaits anything else.
   */
  readonly requestPermission: Effect.Effect<void>
  /** The answer to that prompt, or the browser's current permission: a subscription is only minted when granted. */
  readonly granted: Effect.Effect<boolean>
  /** Subscribes this device with the server's VAPID key (base64url) and answers what `push.subscribe` takes. */
  readonly subscribe: (publicKey: string) => Effect.Effect<DeviceSubscription, PushDeviceFailure>
  /** Drops this device's subscription, if the browser has one. */
  readonly unsubscribe: Effect.Effect<void, PushDeviceFailure>
}

export class PushDevice extends Context.Service<PushDevice, PushDeviceShape>()('inbox/ui/PushDevice') {}

type Client = Context.Service.Shape<typeof KernelClient>

/** The sentence a failure shows: the device's own, or the operation's tag, message and hint. */
const reasonOf = (fallback: string, error: unknown) => (error instanceof PushDeviceFailure ? error.message : `${fallback}: ${describeError(error)}`)

/** The rows this device owns: the server matches by origin and never returns the endpoint itself. */
const ownSubscriptions = (client: Client) =>
  Effect.map(client.invoke(pushList, {}), listed => {
    const origin = globalThis.location?.origin
    return listed.subscriptions.filter(subscription => subscription.origin === origin)
  })

/** Reads this device: whether it can receive push, what the browser allowed, and whether its origin is subscribed. */
const readPush = (device: PushDeviceShape, client: Client) =>
  Effect.gen(function* () {
    const unsupported = yield* device.unsupported
    if (unsupported) return PushSettingsMessage.Ready({ status: { supported: false, permission: 'default', subscribed: false } })
    const permission = yield* device.permission
    const stored = yield* ownSubscriptions(client)

    return PushSettingsMessage.Ready({ status: { supported: true, permission, subscribed: stored.length > 0 } })
  }).pipe(
    Effect.catch(error =>
      Effect.succeed(PushSettingsMessage.Failed({ error: `${reasonOf('Push status could not be read; reload Settings to retry', error)}.` })),
    ),
  )

/** Turns push on or off for this device, then leaves the new status to `readPush`. */
const turnPush = (device: PushDeviceShape, client: Client, on: boolean) =>
  Effect.gen(function* () {
    if (!on) {
      yield* device.unsubscribe
      // One row per device origin, so removing them all covers a subscription this page no longer holds.
      const stored = yield* ownSubscriptions(client)
      yield* Effect.forEach(stored, row => client.invoke(pushUnsubscribe, { id: row.id }), { discard: true })
      return PushSettingsMessage.Done({ notice: 'Push notifications are off for this device.' })
    }
    // The prompt must start inside the click: this is the first thing the call does.
    yield* device.requestPermission
    const granted = yield* device.granted
    if (!granted)
      return yield* new PushDeviceFailure({
        message: 'notifications are blocked for this site: allow them in the browser site settings, then try again',
        hint: 'Open this site in the browser’s site settings, allow notifications, then turn push on again.',
      })
    const { publicKey } = yield* client.invoke(pushPublicKey, {})
    const subscription = yield* device.subscribe(publicKey)
    yield* client.invoke(pushSubscribe, subscription)

    return PushSettingsMessage.Done({ notice: 'Push notifications are on for this device.' })
  }).pipe(Effect.catch(error => Effect.succeed(PushSettingsMessage.Failed({ error: `${reasonOf('Push could not be turned on', error)}.` }))))

export class ReadPush extends Command.Service<ReadPush>()('web-push-settings/Read', {
  args: {},
  success: PushSettingsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const device = yield* PushDevice

      return () => readPush(device, client)
    }),
  )
}

export class TurnPush extends Command.Service<TurnPush>()('web-push-settings/Turn', {
  args: { on: Schema.Boolean },
  success: PushSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const device = yield* PushDevice

      return ({ on }: { readonly on: boolean }) => turnPush(device, client, on)
    }),
  )
}

/** The status the section starts on, before the first read answers. */
const started = { supported: true, permission: 'default' as const, subscribed: false, busy: false, error: null, notice: null }

const Model = Schema.Struct({
  ...PushStatus.fields,
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  notice: Schema.NullOr(Schema.String),
})
export type PushSettingsModel = typeof Model.Type

/** The one line above the switch: what this device is, in the words the module always used. */
const statusLineOf = (model: PushSettingsModel): string => {
  if (!model.supported) return 'This browser cannot receive push notifications.'
  if (model.permission === 'denied') return 'Notifications are blocked for this site: allow them in the browser site settings, then reload.'
  if (model.busy) return 'Working…'
  if (model.subscribed) return 'Subscribed: notifications reach this device.'
  return model.permission === 'granted' ? 'Notifications are allowed; turn push on for this device.' : 'Notifications are not allowed yet.'
}

const styles = {
  // The Settings row keeps its geometry (DESIGN.md, "Panels" rule 7): 44 px, the status line first, then the switch.
  status: css.class({ margin: 0, marginBottom: 1, color: 'fg-muted', fontSize: 'sm' }),
  note: css.class({ margin: 0, marginTop: 1, color: 'fg-muted', fontSize: 'sm' }),
}

const Definition = Html.component({ name: 'PushSettings', model: Model, message: PushSettingsMessage, events: IslandEvents }).make({
  init: $ => $.set(started).run(ReadPush.make()),
  update: {
    Ready: ($, { status }) => $.evolve({ ...status, busy: false }),
    Toggled: $ => $.evolve({ busy: true, error: null, notice: null }).run(TurnPush.make({ on: !$.model.subscribed })),
    Done: ($, { notice }) => $.evolve({ busy: false, error: null, notice }).run(ReadPush.make()),
    Failed: ($, { error }) => $.evolve({ busy: false, error }).run(ReadPush.make()),
  },
  view: (h, model) => {
    const on = model.subscribed
    return h.div.attr('data-push-settings', on ? 'on' : 'off').children(
      h.p.attr('id', 'push-status').attr('role', 'status').class(styles.status).children(statusLineOf(model)),
      switchControl(h, {
        id: 'push-toggle',
        label: 'Push notifications on this device',
        checked: on,
        onToggle: PushSettingsMessage.Toggled(),
        disabled: !model.supported || model.busy || model.permission === 'denied',
        showLabel: true,
        labelAfter: true,
      }),
      ...(model.error === null ? [] : [h.p.attr('id', 'push-error').attr('role', 'alert').class(styles.note).children(model.error)]),
      ...(model.notice === null ? [] : [h.p.attr('id', 'push-notice').class(styles.note).children(model.notice)]),
    )
  },
})

/** The section without its device and connection: what a scene draws and resolves by hand. */
export const PushSettingsNoDeps = Definition

/** The part of `Notification` this section uses: what the browser allowed, and asking once. */
export interface PageNotification {
  readonly permission: NotificationPermission
  readonly requestPermission: () => Promise<NotificationPermission>
}

/** What a subscription the browser minted offers: its endpoint, its keys and a way to drop it. */
export interface PagePushSubscription {
  readonly endpoint: string
  readonly toJSON: () => { readonly keys?: { readonly p256dh?: string; readonly auth?: string } | undefined }
  readonly unsubscribe: () => Promise<boolean>
}

/** What the browser's `PushManager` offers: mint a subscription with the server's key, or read the one it holds. */
export interface PagePushManager {
  readonly subscribe: (options: PushSubscriptionOptionsInit) => Promise<PagePushSubscription>
  readonly getSubscription: () => Promise<PagePushSubscription | null>
}

/** The service worker registration once it is ready: its push manager is the only part this section touches. */
export interface PagePushRegistration {
  readonly pushManager: PagePushManager
}

/** The two page globals this section needs: `Notification`, and the service worker that mints the subscription. */
export interface PagePushGlobals {
  readonly notification: PageNotification | undefined
  readonly serviceWorker: { readonly ready: Promise<PagePushRegistration> } | undefined
}

/**
 * The page's push surface: its globals, read where the island mounts rather than when its module loads, and the device
 * built over them. One entry point, so this module exports a section rather than a bag of helpers.
 */
export class PagePush {
  static globals(): PagePushGlobals {
    return { notification: globalThis.Notification, serviceWorker: globalThis.navigator?.serviceWorker }
  }

  static device(page: PagePushGlobals): PushDeviceShape {
    const permissionOf = (value: string): PushPermission => (value === 'granted' ? 'granted' : value === 'denied' ? 'denied' : 'default')
    // The prompt this click started; `null` when nothing asked yet.
    let pending: Promise<NotificationPermission> | null = null
    const notification = page.notification
    const serviceWorker = page.serviceWorker
    return {
      unsupported: Effect.sync(() => notification === undefined || serviceWorker === undefined || !('PushManager' in globalThis)),
      permission: Effect.sync(() => (notification === undefined ? 'default' : permissionOf(notification.permission))),
      requestPermission: Effect.sync(() => {
        if (notification !== undefined && pending === null && notification.permission === 'default') pending = notification.requestPermission()
      }),
      granted: Effect.suspend((): Effect.Effect<NotificationPermission> =>
        notification === undefined ? Effect.succeed('denied') : Effect.promise(() => pending ?? Promise.resolve(notification.permission)),
      ).pipe(Effect.map(answer => answer === 'granted')),
      subscribe: publicKey =>
        serviceWorker === undefined
          ? Effect.fail(
              new PushDeviceFailure({
                message: 'this browser has no service worker to subscribe with',
                hint: 'Receive push in a browser with service workers, or install this app; a private window has none.',
              }),
            )
          : Effect.tryPromise({
              try: async () => {
                const registration = await serviceWorker.ready
                const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) })
                const keys = subscription.toJSON().keys
                if (keys?.p256dh === undefined || keys.auth === undefined)
                  throw new PushDeviceFailure({
                    message: 'the browser minted a subscription without its keys',
                    hint: 'Unsubscribe this device in the browser’s site settings, then turn push on again.',
                  })
                return { endpoint: subscription.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, label: globalThis.navigator.userAgent.slice(0, 80) }
              },
              catch: error =>
                error instanceof PushDeviceFailure
                  ? error
                  : new PushDeviceFailure({
                      message: `the browser did not mint a subscription: ${error instanceof Error ? error.message : String(error)}`,
                      hint: 'Allow notifications for this site, then turn push on again; a browser in private mode cannot subscribe.',
                    }),
            }),
      unsubscribe: Effect.tryPromise({
        try: async () => {
          if (serviceWorker === undefined) return
          const registration = await serviceWorker.ready
          const subscription = await registration.pushManager.getSubscription()
          if (subscription !== null) await subscription.unsubscribe()
        },
        catch: error =>
          new PushDeviceFailure({
            message: `the browser did not drop this device’s subscription: ${error instanceof Error ? error.message : String(error)}`,
            hint: 'Turn notifications off for this site in the browser, then turn push off here again; `push list` shows the row until it is removed.',
          }),
      }),
    }
  }
}

/** The VAPID key the server signs with, as the bytes `applicationServerKey` takes. */
const keyBytes = (base64url: string): Uint8Array<ArrayBuffer> => {
  const text = base64url.replaceAll('-', '+').replaceAll('_', '/')
  const decoded = atob(text + '='.repeat((4 - (text.length % 4)) % 4))
  const bytes = new Uint8Array(decoded.length)
  for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index)
  return bytes
}

/**
 * The page's device: its `Notification` and its service worker, read where the island mounts. `atob` and `Uint8Array`
 * in there are the page's: the VAPID key goes to `applicationServerKey` as bytes, from the base64url the server signs
 * with.
 */
export const PushDeviceLive = Layer.suspend(() => Layer.succeed(PushDevice, PagePush.device(PagePush.globals())))

export const PushSettingsEvents = IslandEvents

/**
 * The page's device, as one layer: `Component.provide` unions its layers' requirements, so the two calls share one
 * `PushDevice` and keep only the page's connection to ask for.
 */
const device = Layer.mergeAll(ReadPush.layer, TurnPush.layer).pipe(Layer.provide(PushDeviceLive))

/** The section on Effect UI: its reads and its one write go through the page's own connection and device. */
export const PushSettings = PushSettingsNoDeps.pipe(Component.provide([device]))

export default { component: PushSettings, events: PushSettingsEvents } satisfies IslandModule
