/**
 * Who an agent is, wherever it shows (M33, VISION §6 items 32-33): one identity per agent per installation, the same in
 * every turn and thread. A turn acts as `agent:<handle>` (`agent-loop`'s `participantIdOf`), which is unique only inside
 * its installation: two installations both have a `default`. The identity therefore adds the installation's did, the
 * Ed25519 key peers already verify: `agent:<handle>@<did>`. A handle is lowercase letters, digits and dashes and a did
 * has no `@`, so the split is unambiguous. Pure, so a reader can reason about an identity without a kernel.
 */

const prefix = 'agent:'

/** The parts of an agent identity: the handle its turns act as, and the installation that runs it. */
export interface AgentIdentityParts {
  readonly handle: string
  readonly installation: string
}

export class AgentIdentity {
  /** The identity of `handle` on `installation` (a did). */
  static readonly key = (parts: AgentIdentityParts): string => `${prefix}${parts.handle}@${parts.installation}`

  /**
   * An identity read back: `agent:<handle>@<did>` names its installation; a bare `agent:<handle>`, the id a turn acts as,
   * is the reader's own installation (`installation: null`). Anything else is not an agent identity.
   */
  static readonly parse = (id: string): { readonly handle: string; readonly installation: string | null } | null => {
    if (!id.startsWith(prefix)) return null
    const rest = id.slice(prefix.length)
    const at = rest.indexOf('@')
    if (at === -1) return rest === '' ? null : { handle: rest, installation: null }
    const handle = rest.slice(0, at)
    const installation = rest.slice(at + 1)
    return handle === '' || !installation.startsWith('did:') ? null : { handle, installation }
  }

  /** The id a turn of this agent acts as on its own installation: `agent:<handle>`. */
  static readonly participantOf = (handle: string): string => `${prefix}${handle}`
}
