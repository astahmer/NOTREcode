import { DeviceCredentials, type PairingLink, PairingLinks, RelaySocket, type ThreadLink, ThreadLinks } from '../client.ts'
import { Bytes } from '../channel.ts'
import { waitingRefusal } from '../refusals.ts'
import { Effect, Option, Schema } from 'effect'

/**
 * What the pairing page (`pair-page.ts`), its route and the page's relay connection share: the link a phone opens from
 * `notre pair`, the device credentials it keeps in `localStorage`, and the way into the app afterwards. The link's
 * fields live in the URL fragment, so the server that hosts this page never sees them.
 */
const credentialsKey = 'notrecode.relay.device'

const decodeCredentials = Schema.decodeUnknownOption(Schema.fromJsonString(DeviceCredentials))
const encodeCredentials = Schema.encodeSync(Schema.fromJsonString(DeviceCredentials))

/** The credentials this browser paired with, if any. */
const storedCredentials = (): Option.Option<DeviceCredentials> => decodeCredentials(globalThis.localStorage?.getItem(credentialsKey) ?? '')

/**
 * How the page reaches the installation this browser paired with: the relay URL and device token its transport client
 * connects with, and the socket layer that carries the connection through the relay.
 */
const storedTransport = () =>
  Option.map(storedCredentials(), credentials => ({ url: RelaySocket.url(credentials), token: credentials.token, socket: RelaySocket.layer(credentials) }))

/**
 * M63 (D153): the seed this browser was let in to `installation` with, so a phone that opens a thread's ask link after
 * it was let in asks as the device it already is. Undefined for another installation or none: a fresh key then.
 */
const keptKey = (installation: string): Uint8Array | undefined =>
  Option.getOrUndefined(
    Option.flatMap(
      Option.filter(storedCredentials(), credentials => credentials.installation === installation),
      credentials => Option.fromNullishOr(Bytes.fromBase64Url(credentials.seed)),
    ),
  )

const rememberCredentials = (credentials: DeviceCredentials): void => globalThis.localStorage.setItem(credentialsKey, encodeCredentials(credentials))

/** The pairing link in this page's fragment, if it holds one. */
const pairingLinkOf = (hash: string): Option.Option<PairingLink> => (hash.length > 1 ? PairingLinks.parse(hash) : Option.none())

/** M58: the thread link in this page's fragment, if it holds one and no pairing link: a phone asking for that thread. */
const threadLinkOf = (hash: string): Option.Option<ThreadLink> => (hash.length > 1 ? ThreadLinks.parse(hash) : Option.none())

/**
 * Leaves the pairing page for the app, which connects through the relay with the stored credentials. A phone paired from
 * an invitation (D122) opens on the one thread it was invited to, as a browser guest opens `/?thread=<id>`.
 */
const openApp = (thread?: string): void =>
  globalThis.location.assign(`${globalThis.location.pathname}?relay=1${thread === undefined ? '' : `&thread=${encodeURIComponent(thread)}`}`)

/**
 * The page a device the installation refuses shows in place of the app (`access-ended.ts`), from the refusal's reason:
 * one still waiting to be let in is told to wait, any other was let go. A chunk of its own, fetched only by a page whose
 * credentials do not open the installation.
 */
const showRefused = (options: { readonly container: HTMLElement; readonly thread: string | undefined; readonly reason: string }): Effect.Effect<never> =>
  Effect.flatMap(
    Effect.promise(() => import('./access-ended.ts')),
    page => page.mountAccessEnded({ container: options.container, thread: options.thread, waiting: options.reason === waitingRefusal }),
  )

export const Pairing = { linkOf: pairingLinkOf, threadLinkOf, transport: storedTransport, remember: rememberCredentials, keptKey, openApp, showRefused }
