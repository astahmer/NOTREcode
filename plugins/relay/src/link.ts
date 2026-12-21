import { Schema } from 'effect'

/**
 * What a pairing link carries, in its URL fragment so the page that opens it never sends it to a server: the relay to
 * dial, the rendezvous id, the installation did to pin, and the pending pairing with its one-time secret.
 */
export const PairingLink = Schema.Struct({
  relay: Schema.String,
  rendezvous: Schema.String,
  installation: Schema.String.check(Schema.isStartingWith('did:key:z')),
  pairing: Schema.String,
  secret: Schema.String,
  /**
   * The one thread a phone paired from an invitation joins (D122), which the pair page opens afterwards. A hint for the
   * page only: what the device may reach is the guest grant on the installation, never this field.
   */
  thread: Schema.optionalKey(Schema.String),
})
export type PairingLink = typeof PairingLink.Type

const fields = { relay: 'relay', rendezvous: 'rv', installation: 'did', pairing: 'pid', secret: 'sk', thread: 'th' } as const

const decodeLink = Schema.decodeUnknownOption(PairingLink)

export const PairingLinks = {
  /** `<appUrl>#relay=…&rv=…&did=…&pid=…&sk=…[&th=…]`; any fragment `appUrl` had is replaced. */
  format: (appUrl: string, link: PairingLink): string => {
    const params = new URLSearchParams([
      [fields.relay, link.relay],
      [fields.rendezvous, link.rendezvous],
      [fields.installation, link.installation],
      [fields.pairing, link.pairing],
      [fields.secret, link.secret],
      ...(link.thread === undefined ? [] : [[fields.thread, link.thread] as [string, string]]),
    ])
    return `${appUrl.split('#')[0]}#${params.toString()}`
  },
  /** The link fields of a URL or a bare fragment; `None` when any is missing or malformed. */
  parse: (urlOrFragment: string) => {
    const hash = urlOrFragment.includes('#') ? urlOrFragment.slice(urlOrFragment.indexOf('#') + 1) : urlOrFragment
    const params = new URLSearchParams(hash)
    const thread = params.get(fields.thread)
    return decodeLink({
      ...(thread === null || thread === '' ? {} : { thread }),
      relay: params.get(fields.relay),
      rendezvous: params.get(fields.rendezvous),
      installation: params.get(fields.installation),
      pairing: params.get(fields.pairing),
      secret: params.get(fields.secret),
    })
  },
}

/**
 * M58: what a thread's relay link carries, in its fragment like a pairing link: the relay, the rendezvous and the pinned
 * installation did, and the thread a phone asks to view or comment on. No pairing id and no secret: the link opens no
 * door by itself, the person who shares the thread decides every request it raises. The thread never reaches the hub; it
 * travels inside the encrypted channel.
 */
export const ThreadLink = Schema.Struct({
  relay: Schema.String,
  rendezvous: Schema.String,
  installation: Schema.String.check(Schema.isStartingWith('did:key:z')),
  thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
})
export type ThreadLink = typeof ThreadLink.Type

const decodeThreadLink = Schema.decodeUnknownOption(ThreadLink)

export const ThreadLinks = {
  /** `<appUrl>#relay=…&rv=…&did=…&th=…`; any fragment `appUrl` had is replaced. */
  format: (appUrl: string, link: ThreadLink): string => {
    const params = new URLSearchParams([
      [fields.relay, link.relay],
      [fields.rendezvous, link.rendezvous],
      [fields.installation, link.installation],
      [fields.thread, link.thread],
    ])
    return `${appUrl.split('#')[0]}#${params.toString()}`
  },
  /** The thread link of a URL or a bare fragment; `None` for a pairing link (it holds a pairing id) or a malformed one. */
  parse: (urlOrFragment: string) => {
    const hash = urlOrFragment.includes('#') ? urlOrFragment.slice(urlOrFragment.indexOf('#') + 1) : urlOrFragment
    const params = new URLSearchParams(hash)
    if (params.has(fields.pairing) || params.has(fields.secret)) return decodeThreadLink(undefined)
    return decodeThreadLink({
      relay: params.get(fields.relay),
      rendezvous: params.get(fields.rendezvous),
      installation: params.get(fields.installation),
      thread: params.get(fields.thread),
    })
  },
}

/** `relays://host[:port]/v1/rendezvous/<id>?installation=<did>`: the transport URL of an installation behind a relay. */
export const relayUrlOf = (options: { readonly relay: string; readonly rendezvous: string; readonly installation: string }): string => {
  const base = options.relay.replace(/^wss:/, 'relays:').replace(/^ws:/, 'relay:').replace(/\/+$/, '')
  return `${base}/v1/rendezvous/${options.rendezvous}?installation=${encodeURIComponent(options.installation)}`
}

/** The relay WebSocket URL and pinned installation of a `relay://` / `relays://` URL; `undefined` for any other scheme. */
export const parseRelayUrl = (url: string): { readonly socketUrl: string; readonly rendezvous: string; readonly installation: string } | undefined => {
  const match = /^(relays?):\/\/([^/?#]+)\/v1\/rendezvous\/([A-Za-z0-9_-]+)\?installation=([^&#]+)$/.exec(url)
  if (match === null) return undefined
  const [, scheme, host, rendezvous, installation] = match
  if (scheme === undefined || host === undefined || rendezvous === undefined || installation === undefined) return undefined
  return {
    socketUrl: `${scheme === 'relays' ? 'wss' : 'ws'}://${host}/v1/rendezvous/${rendezvous}?role=client`,
    rendezvous,
    installation: decodeURIComponent(installation),
  }
}
