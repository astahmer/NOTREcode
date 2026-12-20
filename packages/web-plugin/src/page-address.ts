import { Effect, Schema } from 'effect'
import type { KernelClient } from './client.ts'

/**
 * The address another person opens for a page of this server. Every copy action (Share's Copy link, a thread's Copy link,
 * a teammate invite) builds its URL here, never from `location.origin`: while the server has a public origin (a running
 * tunnel, or `web-auth.publicUrl`, answered by `web.publicOrigin`), a link copied on `http://127.0.0.1:7340` must open
 * from a friend's machine. Share reads `web.publicOrigin` when it opens, and a thread's Copy link right before it copies
 (`refresh`); what was read last is remembered for the views that build a link while they draw.
 * `test/page-address.test.ts` fails when a view builds a page URL from `location` itself.
 */
let publicOrigin: string | null = null

const PublicOrigin = Schema.Struct({ origin: Schema.NullOr(Schema.String) })

const ownOrigin = (): string => (typeof globalThis.location === 'undefined' ? '' : globalThis.location.origin)

export const PageAddress = {
  /** What `web.publicOrigin` answered; `null` while only this machine opens the page. */
  remember: (origin: string | null): void => {
    publicOrigin = origin === null || origin === '' ? null : origin.replace(/\/+$/u, '')
  },
  /** Reads `web.publicOrigin` and remembers it; a server without web-auth, or a refused read, leaves this page's own. */
  refresh: (client: KernelClient['Service']): Effect.Effect<void> =>
    client.invokeById('web.publicOrigin', {}, { readOnly: true }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(PublicOrigin)),
      Effect.map(answer => PageAddress.remember(answer.origin)),
      Effect.ignore,
    ),
  /** The origin a copied link names: the public one while it exists, else this page's own. */
  origin: (): string => publicOrigin ?? ownOrigin(),
  /** `/?thread=…` on that origin. */
  of: (path: string): string => new URL(path, `${PageAddress.origin()}/`).href,
  /** A link a server made (an invitation, a login link) moved onto that origin, its path, query and fragment kept. */
  rebase: (link: string): string => {
    if (publicOrigin === null || !URL.canParse(link)) return link
    const url = new URL(link)
    return new URL(`${url.pathname}${url.search}${url.hash}`, `${publicOrigin}/`).href
  },
}
