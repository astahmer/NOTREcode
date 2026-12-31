import { Effect } from 'effect'
import { type FederationStorageFailure, type HostRecord, InvalidRecord, type SignedCapability, type SignedHostRecord, UnknownResource } from './contracts.ts'
import type { KeyIdentities } from '@notrecode/runtime-contracts/key-identity'
import { ResourceIds } from './resources.ts'
import type { FederationStore } from './store.ts'

/** Capability and host-record rules, shared by the plugin and by callers that verify a record themselves. */
export class Records {
  /** Returns why the capability does not authorize the call, or undefined. Needs only the owner key embedded in the id. */
  static readonly capabilityDenial = (options: {
    readonly identities: KeyIdentities['Service']
    readonly signed: SignedCapability
    readonly resource: string
    readonly grantee: string
    readonly operation: string
    readonly now: number
  }): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      const capability = options.signed.capability
      const owner = ResourceIds.ownerOf(options.resource)
      if (capability.resource !== options.resource) return 'capability is for another resource'
      if (owner === undefined || capability.issuer !== owner) return 'capability was not issued by the resource owner'
      if (!(yield* options.identities.verify({ did: capability.issuer, payload: capability, signature: options.signed.signature })))
        return 'capability signature is invalid'

      if (capability.grantee !== options.grantee) return 'capability was granted to another participant'
      if (!capability.operations.includes(options.operation)) return `capability does not include ${options.operation}`
      if (capability.expiresAt <= options.now) return 'capability expired; ask the owner for a new invitation'
      return undefined
    })

  /** A host record is trusted only when the resource owner's key signed it: no directory, no central authority. */
  static readonly verifyHostRecord = (identities: KeyIdentities['Service'], signed: SignedHostRecord): Effect.Effect<HostRecord, InvalidRecord> =>
    Effect.gen(function* () {
      const owner = ResourceIds.ownerOf(signed.record.resource)
      if (owner === undefined) {
        return yield* new InvalidRecord({
          reason: `host record ${signed.record.resource} does not name an owner key`,
          hint: 'ignore the record; only a record signed by the resource owner can redirect a resource',
        })
      }
      if (!(yield* identities.verify({ did: owner, payload: signed.record, signature: signed.signature }))) {
        return yield* new InvalidRecord({
          reason: `host record for ${signed.record.resource} is not signed by its owner key`,
          hint: 'ignore the record and ask the owner for an invitation; an unsigned record cannot redirect a resource',
        })
      }

      return signed.record
    })

  /**
   * Stores an owner-signed host record if it is newer than the known one. Replaying the same record is idempotent; two
   * different records at the same version mean the owner signed competing redirects, which is rejected, never guessed.
   */
  static readonly announceHostRecord = (options: {
    readonly identities: KeyIdentities['Service']
    readonly store: FederationStore
    readonly signed: SignedHostRecord
  }): Effect.Effect<void, InvalidRecord | FederationStorageFailure> =>
    Effect.gen(function* () {
      const record = yield* Records.verifyHostRecord(options.identities, options.signed)
      const known = yield* options.store.hostRecord(record.resource)
      if (known !== undefined && known.record.version > record.version) return
      if (known !== undefined && known.record.version === record.version && known.signature !== options.signed.signature) {
        return yield* new InvalidRecord({
          reason: `conflicting host records at version ${record.version}; the owner must sign a newer one`,
          hint: 'ask the owner to re-resolve and issue a newer host record, then retry',
        })
      }
      yield* options.store.saveHostRecord(options.signed)
    })

  /** Only the installation that owns a resource can grant, revoke or redirect it: the owner key signs those statements. */
  static readonly requireOwner = (options: { readonly resource: string; readonly did: string }): Effect.Effect<void, UnknownResource> =>
    ResourceIds.ownerOf(options.resource) === options.did
      ? Effect.void
      : Effect.fail(
          new UnknownResource({
            resource: options.resource,
            reason: 'only the resource owner installation can sign grants, revocations and redirects',
            hint: `ask the owner for this resource; its key is the one embedded in ${options.resource}`,
          }),
        )
}
