import { allowListOf, checkUrl } from '@notrecode/web-tools/address-guard'
import { Effect } from 'effect'

/**
 * What an address in the person's Chrome is to an agent. `web`: any website. `local`: this computer, the home or company
 * network, where a page often controls a device without a password. `empty`: no page at all (a new tab, an error page of
 * Chrome). `closed`: a file, a page of Chrome or of an extension, anything else.
 */
export type Place = 'web' | 'local' | 'empty' | 'closed'

const nothingListed = allowListOf([])

/** Names only a local network answers: one word alone, the endings routers and mDNS use, and a Tailscale network. */
const localName = /^[^.:[\]]+$|\.(?:local|lan|home|internal|intranet|corp|home\.arpa|ts\.net)$/u

export const placeOf = Effect.fn('chrome address')(function* (address: string): Effect.fn.Return<Place> {
  if (address === '' || /^(?:about|chrome-error):/u.test(address)) return 'empty'
  if (!URL.canParse(address)) return 'closed'
  const url = new URL(address)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'closed'
  // `router.` with the dot of a full name is the same host.
  const host = url.hostname.replace(/\.$/u, '')
  if (localName.test(host)) return 'local'
  const bare = new URL(url)
  bare.hostname = host

  return (yield* checkUrl({ url: bare, allow: nothingListed }))._tag === 'Allowed' ? 'web' : 'local'
})
