import { contribute } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { SecretBackendFailure, secretBackends, secretsBackendGet, secretsBackendNames } from '@notrecode/runtime-contracts/secret-backends'
import { Context, Effect, Redacted } from 'effect'
import { SecureRandom } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { askOwner, type RunDeps } from './run.ts'

const backend = 'owner-machine'

/**
 * A read-only store that holds the listed aliases on the owner machine: each read asks the owner over the signed peer
 * channel with a key made for that read, needs an approved grant there for this machine and scope, and keeps nothing
 * here. Its reads run inside the `secrets.backend.get` seam, which carries the kernel the peer call needs, so the store
 * registers its own seam impls instead of a context-free `SecretBackend`. Last in the lookup order: a local copy wins.
 */
export const ownerMachineStore = (options: {
  readonly crypto: RunDeps['crypto']
  readonly url: string
  readonly secrets: ReadonlyArray<string>
  readonly scope: string
}) => {
  const random = Context.get(options.crypto, SecureRandom.SecureRandom)
  const read = Effect.fn('secret owner machine read')(function* (alias: string) {
    if (!options.secrets.includes(alias)) return { value: null }
    yield* Effect.annotateCurrentSpan({ alias, backend })
    const asked = yield* askOwner({
      crypto: options.crypto,
      owner: options.url,
      scope: options.scope,
      secrets: [alias],
      // This installation reads its own configuration for its owner, who is `local` on every machine.
      run: { id: `read_${Base64Url.encode(yield* random.randomBytes(9))}`, owner: 'local' },
      retryMs: 1_000,
      waitMs: 0,
    }).pipe(Effect.mapError(error => new SecretBackendFailure({ backend, message: error.message, hint: error.hint })))
    const value = asked.values.get(alias)
    asked.values.clear()

    return { value: value === undefined ? null : Redacted.make(value) }
  })

  return [
    whenLoaded(
      contribute(secretBackends).finalize({
        name: `backend-${backend}`,
        map: report =>
          Effect.succeed({
            order: report.order,
            writeTo: report.writeTo,
            backends: [
              ...report.backends.filter(row => row.id !== backend),
              {
                id: backend,
                label: 'Owner machine',
                kind: 'vault' as const,
                state: 'ready' as const,
                writable: false,
                location: options.url,
                next: null,
                order: 95,
              },
            ],
          }),
      }),
    ),
    whenLoaded(contribute(secretsBackendGet).impl({ name: backend, match: { keys: [backend] }, run: input => read(input.alias) })),
    whenLoaded(contribute(secretsBackendNames).impl({ name: backend, match: { keys: [backend] }, run: () => Effect.succeed({ names: [...options.secrets] }) })),
  ]
}
