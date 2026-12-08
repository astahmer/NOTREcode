import { BootFlags } from './url-state.ts'
/**
 * Which transport a page opens, decided from what the page itself declares: the served marker, `?relay=1`, and the
 * `maocode-ws`/`maocode-token` meta tags a server or a verification run injects. Kept out of `entry.ts` so the choice is
 * a unit under test: the wrong branch lands on the sign-in screen with no error to read.
 */
export interface PageDeclarations {
  /** `maocode-served=1`: the server's own build, which signs in through its origin. */
  readonly served: boolean
  /** `location.search`, `?relay=1` naming the relay explicitly. */
  readonly search: string
  /** `maocode-ws`: the WebSocket address a page was given, empty when it declares none. */
  readonly ws: string
  /** `maocode-token`: the token that address accepts, empty when it declares none. */
  readonly token: string
}

/**
 * `served`: the server's own build connects to its own origin. `relay`: `?relay=1`, or a page that declares no
 * transport at all and falls back to the pairing link this browser kept. `transport`: the address the page was given,
 * which wins over the relay: a served app with injected meta tags (a capture against a remote `mao serve`, a page behind
 * a proxy) is a transport page whatever its build, and it carries no pairing of its own.
 */
/**
 * Where a page fetches stored files over HTTP, beside the transport it connects to (`artifactsRoute`): its own origin when
 * served (`''`, a relative path), the `http(s)` origin of a transport address it was given, none through the relay.
 */
export const artifactBaseOf = (page: PageDeclarations): string | null => {
  const connection = connectionOf(page)
  if (connection === 'served') return ''
  if (connection === 'relay' || !URL.canParse(page.ws)) return null
  const url = new URL(page.ws)
  return url.protocol === 'wss:' || url.protocol === 'ws:' ? `${url.protocol === 'wss:' ? 'https:' : 'http:'}//${url.host}` : null
}

export const connectionOf = (page: PageDeclarations): 'served' | 'relay' | 'transport' => {
  if (page.served) return 'served'
  if (BootFlags.read(page.search).relay) return 'relay'
  return page.ws === '' || page.token === '' ? 'relay' : 'transport'
}
