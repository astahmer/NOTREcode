import type { Participant } from '@notrecode/kernel/invocation'
import type { Authenticated } from '@notrecode/transport'
import { Effect, Option, Schema } from 'effect'
import { HttpServerResponse, type HttpServerRequest } from 'effect/http'
import { invalidConfig, type NotrecodeConfig } from './config.ts'
import { OwnerTokens } from './owner-token.ts'

/**
 * The page at this machine needs no sign-in (PP7, owner 2026-12-04: "no sign-in friction when local"): the person at
 * this machine opens the page and is in, the way Jupyter, Vite and Docker Desktop's dashboards behave on localhost. The
 * page fetches one credential from `GET /web/local`, minted per server process and never written anywhere, that speaks
 * for the installation's participant. Two modes (`LocalSignIn.mode`):
 *
 * 1. `no-sign-in` (`web-auth` off): the server binds loopback only (`refuseRemoteBind`), and every request must name a
 *    loopback host and come from a loopback origin (`foreignRequest`), so a page that rebinds its own DNS name to
 *    127.0.0.1 is refused before it reaches any route.
 * 2. `local-page` (`web-auth` on, loopback bind): only `/web/local` checks where the request came from. A loopback Host
 *    with no proxy header gets the credential, an Origin other than this server's own (another site or another
 *    loopback port) is refused, and every other request (a tailnet proxy, a rebinding page, an invitation) signs in as
 *    before.
 */
export interface LocalCredential {
  readonly token: string
  readonly participant: Participant
}

const noStore = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' } as const

/** `127.0.0.1:7340` → `127.0.0.1` and `7340`; `[::1]:7340` → `[::1]` and `7340`. */
const splitHost = (host: string): { readonly name: string; readonly port: string } => {
  const close = host.startsWith('[') ? host.indexOf(']') : -1
  const colon = host.indexOf(':', close + 1)
  return colon === -1 ? { name: host, port: '' } : { name: host.slice(0, colon), port: host.slice(colon + 1) }
}

/**
 * Headers a reverse proxy or a tunnel adds: the browser behind it sits on another machine, whatever Host it sends. A
 * tunnel dials 127.0.0.1 from this machine, so its socket looks local: Tailscale Funnel marks every request with
 * `Tailscale-Funnel-Request`, cloudflared with `Cf-Connecting-Ip` and `Cf-Ray`.
 */
const proxyHeaders = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'tailscale-funnel-request', 'cf-connecting-ip', 'cf-ray'] as const

const forwarded = (request: HttpServerRequest.HttpServerRequest): boolean => proxyHeaders.some(name => request.headers[name] !== undefined)

const WebAuthLocal = Schema.Struct({ localSignIn: Schema.optionalKey(Schema.Boolean), publicUrl: Schema.optionalKey(Schema.String) })

type BuiltinEntries = Readonly<Record<string, { readonly enabled?: boolean | undefined; readonly config?: Schema.Json | undefined } | undefined>>

/** Who the page's own credential is handed to. */
export type LocalMode = 'no-sign-in' | 'local-page' | 'sign-in'

const loopbackOrigin = (origin: string): boolean => {
  if (!URL.canParse(origin)) return false
  const url = new URL(origin)
  return (url.protocol === 'http:' || url.protocol === 'https:') && OwnerTokens.isLoopbackHost(url.hostname)
}

/** The page this server serves sends its own origin: the Host it reached, over plain HTTP, and no other loopback port. */
const ownOrigin = (origin: string, host: string): boolean => {
  if (!URL.canParse(origin)) return false
  const url = new URL(origin)
  return url.protocol === 'http:' && url.host === host
}

/**
 * Why a server with sign-in off may not bind `host`, or `undefined` when it may: a bind other machines reach would hand
 * every one of them the owner's page.
 */
const remoteBindRefusal = (host: string): { readonly problem: string; readonly hint: string } | undefined =>
  OwnerTokens.isLoopbackHost(host)
    ? undefined
    : {
        problem: `web-auth is off, so binding ${host} would let every machine that reaches it use this installation without signing in`,
        hint: 'Turn sign-in on with `notre plugins enable web-auth`, or serve this machine only with `notre config set server.host 127.0.0.1`.',
      }

export class LocalSignIn {
  /** Sign-in is off when the owner switched `web-auth` off and the page is served (with web-app off there is no page). */
  static readonly off = (config: { readonly plugins: { readonly builtin: BuiltinEntries } }): boolean =>
    config.plugins.builtin['web-auth']?.enabled === false && config.plugins.builtin['web-app']?.enabled !== false

  /**
   * `local-page` while `web-auth` is on, the page is served and the server binds loopback, unless the owner asked for
   * sign-in here too (`web-auth.localSignIn`) or named the origin browsers reach it at (`web-auth.publicUrl`: a proxy
   * forwards other machines to this loopback bind).
   */
  static readonly mode = (config: {
    readonly plugins: { readonly builtin: BuiltinEntries }
    readonly server: { readonly host: string; readonly lan?: { readonly enabled: boolean; readonly host: string } }
  }): LocalMode => {
    if (LocalSignIn.off(config)) return 'no-sign-in'
    const thisMachineReaches =
      OwnerTokens.isLoopbackHost(config.server.host) || (config.server.lan?.enabled === true && config.server.host === config.server.lan.host)
    if (config.plugins.builtin['web-app']?.enabled === false || !thisMachineReaches) return 'sign-in'
    const settings = Schema.decodeUnknownOption(WebAuthLocal)(config.plugins.builtin['web-auth']?.config ?? {})
    if (Option.isNone(settings)) return 'sign-in'
    return settings.value.localSignIn === true || settings.value.publicUrl !== undefined ? 'sign-in' : 'local-page'
  }

  /**
   * A request a browser on this machine made at a loopback name, not one a proxy forwarded from elsewhere. The connected
   * socket decides, not the Host header: on a LAN bind a visitor can send `Host: 127.0.0.1`, never a loopback peer.
   */
  static readonly fromThisMachine = (request: HttpServerRequest.HttpServerRequest): boolean =>
    OwnerTokens.isLoopbackHost(splitHost(request.headers['host'] ?? '').name) &&
    !forwarded(request) &&
    Option.match(request.peerAddress, { onNone: () => true, onSome: peer => OwnerTokens.isLoopbackHost(peer.replace(/^::ffff:/u, '')) })

  /** `notre serve` says it before booting, and the server again on a live rebind. */
  static readonly remoteBindRefusal = remoteBindRefusal

  static readonly refuseRemoteBind = (config: NotrecodeConfig, file: string) => {
    const refusal = remoteBindRefusal(config.server.host)
    return refusal === undefined ? Effect.void : Effect.fail(invalidConfig({ file, ...refusal }))
  }

  /**
   * Who the page speaks for: the participant of the owner credential `notre serve` minted, so the owner's own authority
   * applies to it; the installation's participant when there is none.
   */
  static readonly participantOf = (config: NotrecodeConfig): Participant =>
    config.server.tokens.find(token => token.token === OwnerTokens.reference)?.participant ?? config.participant

  /** The credential's transport identity: the installation's participant, so the owner's own authority applies to it. */
  static readonly authenticated = (local: LocalCredential): Authenticated => ({ participant: local.participant, scope: {} })

  /**
   * The DNS-rebinding and tunnel guard: a request whose `Host` is not a loopback name, whose `Origin` is another site, or
   * that a proxy or tunnel forwarded, was not made by a page this machine opened at its own address. `undefined` lets the request through. `exactOrigin` (for
   * `/web/local`) also refuses a page on another loopback port, such as a dev server on this machine.
   */
  static readonly foreignRequest = (options: {
    readonly request: HttpServerRequest.HttpServerRequest
    readonly fallbackPort: number
    readonly mode: Exclude<LocalMode, 'sign-in'>
    readonly exactOrigin: boolean
  }): HttpServerResponse.HttpServerResponse | undefined => {
    const hostHeader = options.request.headers['host'] ?? ''
    const host = splitHost(hostHeader)
    const origin = options.request.headers['origin']
    const originAllowed = origin === undefined || (options.exactOrigin ? ownOrigin(origin, hostHeader) : loopbackOrigin(origin))
    if (OwnerTokens.isLoopbackHost(host.name) && originAllowed && !forwarded(options.request)) return undefined
    // The port the browser reached is this server's, whatever name it used to get here.
    const port = host.port === '' ? String(options.fallbackPort) : host.port
    const open = `Open http://127.0.0.1:${port} or http://localhost:${port} on this machine`
    return HttpServerResponse.jsonUnsafe(
      options.mode === 'no-sign-in'
        ? {
            error: 'this server signs nobody in, so it only answers pages opened at its own loopback address',
            hint: `${open}, or turn sign-in on with \`notre plugins enable web-auth\`.`,
          }
        : {
            error: 'only a page opened at this server’s own loopback address gets its credential without signing in',
            hint: `${open}, or sign this browser in with a link from \`notre web sign-in\`.`,
          },
      { status: 403, headers: noStore },
    )
  }

  /** `GET /web/local`: the page's credential, read by the page's own script; another site's script is refused above. */
  static readonly session = (local: LocalCredential): HttpServerResponse.HttpServerResponse =>
    HttpServerResponse.jsonUnsafe(
      { token: local.token, participant: { id: local.participant.id, kind: local.participant.kind } },
      { status: 200, headers: noStore },
    )

  /**
   * `GET /web/local` on a server where browsers sign in: nothing here, said without an error status, so the page's probe
   * leaves no failed request in its console before it shows the sign-in screen.
   */
  static readonly none = (): HttpServerResponse.HttpServerResponse => HttpServerResponse.empty({ status: 204, headers: noStore })

  /** 256 random bits, hex: as strong as a minted owner token, and gone with the process. */
  static readonly mintToken = (): string => [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('')
}
