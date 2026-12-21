import type { Participant, ScopeChain } from '@notrecode/kernel/invocation'
import { Context, Effect, Layer } from 'effect'
import { Unauthenticated } from './errors.ts'

/** Who a token speaks for. The server stamps it into `CurrentInvocation`; a payload can never claim another identity. */
export interface Authenticated {
  readonly participant: Participant
  readonly scope: ScopeChain
  /**
   * The operation ids this caller may use, when the server's exposure is per caller (a paired device, a scoped token).
   * The transport passes it as the kernel's `CallerGrant`, so an operation that spends the owner's resources can refuse
   * a caller granted the operation but not what it starts. Absent means no restriction beyond the exposure itself.
   */
  readonly granted?: ReadonlySet<string>
  /**
   * The most this credential may call, whatever the server exposes; checked with the exposure on every call. A guest
   * credential minted by an invitation carries its exposure group here, so an operation the server serves but the
   * invitation never named is refused as "not exposed". Absent means no restriction beyond the exposure itself.
   */
  readonly ceiling?: ReadonlySet<string>
  /**
   * Run again before every call on the connection this token opened. A credential revoked or expired after `Hello` is
   * then refused on its very next call, whatever operation it names. Absent: the token is checked once, at `Hello`.
   */
  readonly recheck?: Effect.Effect<void, Unauthenticated>
  /**
   * The browser login this credential is (its `web.sessions` id), when a browser session presented it. The connection
   * registry keeps it so `clients.revoke` can end that login, not only the socket.
   */
  readonly login?: string
  /**
   * This credential is the installation owner's own (the token `notre serve` minted, or a browser session speaking for
   * that participant). The transport passes it as the kernel's `CallerOwner`, so a read that withholds other
   * participants' rows from a restricted caller still shows them to the owner at their own machine.
   */
  readonly owner?: boolean
}

/** Where a token was presented: a credential bound to one origin refuses the others. */
export interface Presentation {
  /** The request's `Host`, when it came over HTTP or a WebSocket upgrade; absent on a relay channel or an in-memory pipe. */
  readonly host?: string | undefined
}

/** Maps a bearer token to a participant and its scope. Replace the layer to plug in sessions, API keys or signed tokens. */
export class Authenticate extends Context.Service<
  Authenticate,
  { readonly authenticate: (token: string, presentation?: Presentation) => Effect.Effect<Authenticated, Unauthenticated> }
>()('notrecode/transport/Authenticate') {}

/** A fixed token table, for tests and single-user local installations. */
export const layerStaticTokens = (tokens: ReadonlyMap<string, Authenticated>) =>
  Layer.succeed(Authenticate, {
    authenticate: token => {
      const found = tokens.get(token)
      return found ? Effect.succeed(found) : Effect.fail(new Unauthenticated({ reason: 'unknown token; check the token the client connects with' }))
    },
  })
