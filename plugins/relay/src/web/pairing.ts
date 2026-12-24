import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { DeviceCredentials, type PairingLink, PairingLinks, RelaySocket, type ThreadLink, ThreadLinks } from '../client.ts'
import { Bytes } from '../channel.ts'
import { waitingRefusal } from '../refusals.ts'
import type { TransportClient } from '@notrecode/transport/client'
import { Effect, Option, Predicate, Schema } from 'effect'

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
  Effect.flatMap(Effect.orDie(loadChunk(() => import('./access-ended.ts'))), page =>
    page.mountAccessEnded({ container: options.container, thread: options.thread, waiting: options.reason === waitingRefusal }),
  )

/** The first row of a `threads.list` page, read by id: the page holds no contract before the shell loads. */
const decodeFirst = Schema.decodeUnknownOption(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) }))

/**
 * Whether this welcomed device lost the thread the page opens on (M71, D168): one phone reaches several threads and loses
 * them one by one (Share › Remove, an invitation's end), its way in still working. A policy refusal of `threads.get` is
 * that loss, answered with the most recent thread the phone still reaches (the shell on no thread would reopen the panel
 * it kept, on the lost thread). The list is filtered after paging (the members guard drops the rows a guest cannot
 * read), so it reads the largest page: a thread past the 200 most recent is not offered. Any other failure is not a loss,
 * and the shell says what went wrong as before.
 */
const lostOf = (client: Pick<TransportClient, 'invokeById'>, thread: string): Effect.Effect<Option.Option<{ readonly reaches: string | undefined }>> =>
  client.invokeById('threads.get', { thread }, { readOnly: true }).pipe(
    Effect.as(Option.none()),
    Effect.catch(error =>
      Predicate.isTagged(error, 'OperationDenied')
        ? client.invokeById('threads.list', { limit: 200 }, { readOnly: true }).pipe(
            Effect.map(page => Option.getOrUndefined(Option.flatMap(decodeFirst(page), first => Option.fromUndefinedOr(first.threads[0]?.id)))),
            Effect.orElseSucceed(() => undefined),
            Effect.map(reaches => Option.some({ reaches })),
          )
        : Effect.succeed(Option.none()),
    ),
  )

/** A phone still let in that lost the thread it opened on (M71): only that thread's access ended; `reaches` opens another. */
const showLost = (options: { readonly container: HTMLElement; readonly thread: string; readonly reaches: string | undefined }): Effect.Effect<never> =>
  Effect.flatMap(Effect.orDie(loadChunk(() => import('./access-ended.ts'))), page =>
    page.mountAccessEnded({ container: options.container, thread: options.thread, waiting: false, lost: true, reaches: options.reaches }),
  )

/** Before the shell mounts on `thread`: the lost thread's page when this device no longer reaches it, else nothing. */
const openedOn = (options: {
  readonly container: HTMLElement
  readonly thread: string | undefined
  readonly client: Pick<TransportClient, 'invokeById'>
}): Effect.Effect<void> => {
  const thread = options.thread
  if (thread === undefined) return Effect.void
  return Effect.flatMap(
    lostOf(options.client, thread),
    Option.match({ onNone: () => Effect.void, onSome: ({ reaches }) => showLost({ container: options.container, thread, reaches }) }),
  )
}

export const Pairing = {
  linkOf: pairingLinkOf,
  threadLinkOf,
  transport: storedTransport,
  remember: rememberCredentials,
  keptKey,
  openApp,
  showRefused,
  lostOf,
  openedOn,
}
