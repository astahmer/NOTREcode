import type { JsonObject } from '@notrecode/runtime-contracts/services'
import { localParticipant, type Participant } from '@notrecode/kernel/invocation'
import { OwnerAuthorities } from '@notrecode/runtime-contracts/owner-authority'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ConfiguredParticipant } from './config.ts'
import { ConfigStores } from './config-store.ts'
import { HomeSecrets } from './secrets.ts'

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Json))

const StoredToken = Schema.Struct({ token: Schema.String, participant: ConfiguredParticipant })

const randomToken = () => [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('')

export interface OwnerToken {
  readonly minted: boolean
  /** The `secret:ALIAS` reference recorded under `server.tokens`; never the value. */
  readonly token: string
  readonly participant: Participant
}

/** The installation's server owner token: where it lives, when an address may mint it, and the minting itself. */
export class OwnerTokens {
  /** The alias the minted owner token is stored under, as a file in `<home>/secrets` and as `secret:SERVER_OWNER`. */
  static readonly alias = OwnerAuthorities.tokenAlias

  /** The `secret:ALIAS` reference the minted owner token is recorded under: how a config names the owner's credential. */
  static readonly reference = OwnerAuthorities.tokenReference

  static readonly isConnectableHost = OwnerAuthorities.isConnectableHost

  static readonly isLoopbackHost = OwnerAuthorities.isLoopbackHost

  /** The participant an installation serves as: its configured one, else the local participant. */
  static readonly participantOf = (installation: Readonly<Record<string, Schema.Json>>): Participant => {
    const configured = installation['participant']
    const decoded = configured === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(ConfiguredParticipant)(configured))
    return decoded ?? { id: localParticipant.id, kind: localParticipant.kind }
  }

  /**
   * Ensures this installation has an owner token for its server. With `server.tokens` already set it reports the first
   * entry unchanged; with none it mints a random value, writes it to `<home>/secrets/SERVER_OWNER` (0600) and records
   * `{ token: "secret:SERVER_OWNER", participant }` under `server.tokens`, so the token survives a restart without an
   * exported variable. The value never crosses this boundary.
   */
  static readonly ensure = (options: {
    readonly home: string
    readonly participant: Participant
  }): Effect.Effect<OwnerToken, unknown, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const store = yield* ConfigStores.file({ home: options.home })
      const document = Option.getOrElse(yield* store.read({ scope: 'installation' }), (): JsonObject => ({}))
      const server = isRecord(document['server']) ? document['server'] : {}
      const stored = Array.isArray(server['tokens']) ? server['tokens'] : []
      const first = stored.flatMap(entry => (isRecord(entry) ? [entry] : []))[0]
      const decoded = first === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(StoredToken)(first))
      if (decoded !== undefined) return { minted: false, token: decoded.token, participant: decoded.participant } satisfies OwnerToken
      const token = OwnerTokens.reference
      yield* HomeSecrets.write({ directory: path.join(options.home, 'secrets'), alias: OwnerTokens.alias, value: randomToken() })
      const next: JsonObject = {
        ...document,
        server: { ...server, tokens: [{ token, participant: { id: options.participant.id, kind: options.participant.kind } }] },
      }
      yield* store.write({ scope: 'installation' }, next)

      return { minted: true, token, participant: options.participant } satisfies OwnerToken
    }).pipe(Effect.withSpan('server owner token'))
}
