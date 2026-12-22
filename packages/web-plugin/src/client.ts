import type { TransportClient } from '@notrecode/transport/client'
import { Context, Predicate } from 'effect'

/** The host's existing connection. All calls keep the same kernel checks as the page's other calls. */
export class KernelClient extends Context.Service<KernelClient, TransportClient>()('notrecode/web/KernelClient') {}

const bases = new WeakMap<TransportClient, TransportClient>()

/**
 * The page's one connection, under the copies the shell hands each island (`plugin-island.ts`, which wraps their calls):
 * a page-wide cache keys on `of`, which a per-island copy would otherwise split.
 */
export class Connection {
  static readonly derived = (options: { readonly base: TransportClient; readonly derived: TransportClient }): TransportClient => {
    bases.set(options.derived, Connection.of(options.base))

    return options.derived
  }

  static readonly of = (client: TransportClient): TransportClient => bases.get(client) ?? client
}

/**
 * Whether a call was refused because this page's credential may not reach the operation at all (the server's exposure
 * or the credential's ceiling, both refused by the transport). Retrying cannot help, so a contribution whose read is
 * refused this way has nothing to show this person. A policy's refusal (a guest without a steer grant) is not this:
 * it answers a person's own action, which must say why — and neither is a connection at its in-flight limit or a
 * session that stopped being current: those carry their own `by` (`transport/limits`, `transport/session`) so that
 * this predicate means exactly “lands here and not for this credential”.
 */
export const isNotExposed = (error: unknown): boolean =>
  Predicate.isTagged(error, 'OperationDenied') && Predicate.hasProperty(error, 'by') && error.by === 'transport'

/**
 * The idempotency key a confirm button sends with its write (`idempotencyKeyField` in `@notrecode/kernel/idempotency-key`), so a double press or
 * a retry after a lost answer acts once (owner 2026-12-11). `of` names an intent by what it acts on — the run and the
 * approval a card answers, the preview a land confirms — so every press of the same confirm sends the same key with no
 * state to keep; `fresh` is for a form whose intent has no such name (adding an account, creating an invite): make it
 * when the form opens, keep it across a retry, and make a new one once the write succeeded. It reads `getRandomValues`:
 * a page on plain HTTP over the LAN or a tailnet is not a secure context and has no `randomUUID`, so a send there threw.
 */
export class Intent {
  static readonly of = (...parts: ReadonlyArray<string>) => parts.join(':').slice(0, 128)
  static readonly fresh = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}
