import { contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'
import { FederatedRequest } from './contracts.ts'
import type { FederationStore } from './store.ts'

/**
 * Multiplayer M54 (VISION §6 item 21, open since M49): a person of this installation writes in a thread another
 * installation hosts as the key kept here for them (`participant:<id>`, `PeerClient.resolveSigner`), so the host's copy
 * of their message, their caret in its composer and their typing come back under that key's did. The did stays the
 * author everywhere (it is who the host recorded); only its profile is read as the person's own here, so their own
 * installation shows their name, colour and picture instead of an unknown device (`device ·<tail>`).
 */

const resolveOperation = 'participants.resolve'
const personPrefix = 'participant:'

const ResolveInput = Schema.Struct({ ids: Schema.Array(Schema.String) })
const decodeResolveInput = Schema.decodeUnknownOption(ResolveInput)
const ResolveAnswer = Schema.Struct({ profiles: Schema.Array(Schema.Record(Schema.String, Schema.Json)) })
const decodeResolveAnswer = Schema.decodeUnknownOption(ResolveAnswer)

/**
 * The local person a did signs for, or the did itself. An agent's key is left alone: its messages already read under
 * its local id (`localAuthors`), and an agent is no person.
 */
const personOf = (store: Pick<FederationStore, 'nameByDid'>, id: string): Effect.Effect<string> =>
  id.startsWith('did:key:')
    ? store.nameByDid(id).pipe(
        Effect.map(name =>
          name === undefined || !name.startsWith(personPrefix) || name.startsWith(`${personPrefix}agent:`) ? id : name.slice(personPrefix.length),
        ),
        Effect.orElseSucceed(() => id),
      )
    : Effect.succeed(id)

/** Profiles asked by a did this installation signs with for one of its people: that person's profile, under the did. */
export const ownSignerProfiles = (store: Pick<FederationStore, 'nameByDid'>): EachContribution =>
  contributeEach({
    select: operation => operation.id === resolveOperation,
    build: () => ({
      phase: 'around',
      name: 'own-signer-profiles',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          // SAFETY: `participants.resolve` is a query: what comes next is an effect, never a stream.
          const resolve = (ids: unknown) => next(ids) as Effect.Effect<unknown, unknown, Kernel>
          const asked = Option.getOrUndefined(decodeResolveInput(input))
          // A peer's own request is answered as asked: whose key a did is stays this installation's business.
          if (asked === undefined || Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return yield* resolve(input)
          const people = yield* Effect.forEach(asked.ids, id => personOf(store, id), { concurrency: 4 })
          if (people.every((person, index) => person === asked.ids[index])) return yield* resolve(input)
          const answer = yield* resolve({ ...input, ids: people })

          const read = Option.getOrUndefined(decodeResolveAnswer(answer))
          if (read === undefined) return answer
          // SAFETY: `decodeResolveAnswer` accepted the answer, so it is an object; its other fields are kept as they came.
          return {
            ...(answer as object),
            profiles: read.profiles.map((profile, index) => {
              const id = asked.ids[index]
              return id === undefined || id === people[index] ? profile : { ...profile, participant: id }
            }),
          }
        }),
    }),
  })
