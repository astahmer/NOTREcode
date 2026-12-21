import type { Participant } from '@notrecode/kernel/invocation'

const ipv4 = (host: string): ReadonlyArray<number> | undefined => {
  const parts = host.split('.')
  if (parts.length !== 4) return undefined
  const octets = parts.map(part => (/^\d{1,3}$/u.test(part) ? Number(part) : Number.NaN))
  return octets.every(octet => Number.isInteger(octet) && octet >= 0 && octet <= 255) ? octets : undefined
}

/**
 * The owner credential's own authority: the participant it speaks for. Such a credential reaches every operation this
 * process registers — what a local CLI call reaches — whatever `server.expose` says.
 */
export interface OwnerAuthority {
  /** The participant the minted owner token speaks for; its browser sessions inherit the same authority. */
  readonly participantId: string
}

/** The slice of the installation config the owner's scope depends on; `Pick<NotrecodeConfig, 'server'>` satisfies it. */
export interface OwnerAuthorityConfig {
  readonly server: {
    readonly host: string
    /** `server.lan`: the local network the owner turned on is a network they named, like the tailnet. */
    readonly lan?: { readonly enabled: boolean; readonly host: string }
    readonly tokens: ReadonlyArray<{ readonly token: string; readonly participant: Pick<Participant, 'id'> }>
  }
}

/** Who the installation's owner credential speaks for, and which binds keep that authority. */
export class OwnerAuthorities {
  /** The alias the minted owner token is stored under, as a file in `<home>/secrets` and as `secret:SERVER_OWNER`. */
  static readonly tokenAlias = 'SERVER_OWNER'

  /** The `secret:ALIAS` reference the minted owner token is recorded under: how a config names the owner's credential. */
  static readonly tokenReference = `secret:${OwnerAuthorities.tokenAlias}`

  /**
   * An address `notre serve` may bind without asking for a token first: loopback, or a tailnet address (CGNAT 100.64/10 or
   * a MagicDNS `*.ts.net` name). Anything else can be reached from a network the owner did not name, so the server must
   * keep refusing an empty `server.tokens` there.
   */
  static readonly isConnectableHost = (host: string): boolean => {
    if (OwnerAuthorities.isLoopbackHost(host)) return true
    const normalized = host.toLowerCase().replace(/^\[/u, '').replace(/\]$/u, '')
    if (normalized.endsWith('.ts.net')) return true
    const octets = ipv4(normalized)
    if (octets === undefined) return false
    // 100.64.0.0/10: the tailnet range. 100 at any other second octet is public.
    return octets[0] === 100 && octets[1] !== undefined && octets[1] >= 64 && octets[1] <= 127
  }

  /**
   * A name only this machine answers to: `localhost` (and `*.localhost`), `127.0.0.0/8` or `::1`. Nothing on a network
   * resolves to it, so a server that signs nobody in may bind it, and a request naming any other host was not typed here.
   */
  static readonly isLoopbackHost = (host: string): boolean => {
    const normalized = host.toLowerCase().replace(/^\[/u, '').replace(/\]$/u, '')
    if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true
    if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true
    return ipv4(normalized)?.[0] === 127
  }

  /** The bind is the LAN address the owner turned on (`server.lan`), not a public address they typed. */
  static readonly namedLan = (server: OwnerAuthorityConfig['server']): boolean => server.lan?.enabled === true && server.host === server.lan.host

  /**
   * Who the installation's owner credential is, or `undefined` when this installation has none.
   *
   * `server.expose` is the list of operations *other* callers may call — guests, peers, paired devices, a browser session
   * that is not the owner's. The owner at their own machine is not such a caller: the credential `notre serve` minted (and
   * every browser session speaking for that participant) reaches every operation the local CLI reaches, whether or not
   * the owner ever listed it, so a served palette row or a settings panel never hits "not exposed" while `notre` on the same
   * home works. Human-only decisions keep their own rules: an operation that asks a person still asks.
   *
   * Deliberately narrow in the other direction: a bind anyone else can reach is not the owner at their machine, so it
   * keeps today's behavior, where `server.expose` is the most any credential may call.
   */
  static readonly of = (config: OwnerAuthorityConfig): OwnerAuthority | undefined => {
    const owner = config.server.tokens.find(token => token.token === OwnerAuthorities.tokenReference)
    if (owner === undefined) return undefined
    // A public bind is reached from a network the owner did not name: the owner's full authority stays with loopback, the
    // tailnet and the LAN they turned on.
    if (!OwnerAuthorities.isConnectableHost(config.server.host) && !OwnerAuthorities.namedLan(config.server)) return undefined
    return { participantId: owner.participant.id }
  }
}
