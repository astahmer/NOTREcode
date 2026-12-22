import { Effect, Option, Schema } from 'effect'
import type { CliServerRoute } from '@notrecode/runtime-contracts/exposure-presentation'
import type { CliFailure } from './errors.ts'
import type { CliRequirements } from './runtime.ts'
import type { ServerTarget } from './server-call.ts'
import { version } from './version.ts'

/**
 * Reaching the installation's running server without booting a runtime, shared by the generated commands and `notre ops
 * run`. Only types are imported statically: a thin client's bundle must never contain a project runtime.
 */

const InputFields = Schema.Record(Schema.String, Schema.Unknown)
type InputFields = typeof InputFields.Type

/**
 * Whether this home's running server must receive a local call, as its exposure declares (`CliNaming.server`). A landing
 * is a durable run plus a claimed target: forked into a one-shot `notre` it dies with the process, and the entry it claimed
 * waits for a restart that may never come. An operation that declares nothing stays in this process: a call sent to the
 * server carries no caller thread, so a fleet ledger row would lose `by=thread-<id>`.
 */
export const ownedCall = (call: { readonly route: CliServerRoute | undefined; readonly input: unknown }) => {
  if (call.route === undefined) return false
  const fields = Option.getOrElse(Schema.decodeUnknownOption(InputFields)(call.input), (): InputFields => ({}))
  const only = Object.entries(call.route.only ?? {})
  return (
    (call.route.set ?? []).every(field => fields[field] !== undefined) &&
    only.every(([field, values]) => {
      const value = fields[field]
      return value === undefined || (typeof value === 'string' && values.includes(value))
    })
  )
}

/** A `Remote` target either way: the token-less one reads the installation's server or a paired one, the other already names one. */
export type RemoteCallTarget = {
  readonly _tag: 'Remote'
  readonly url: string | undefined
  readonly server?: string | undefined
  readonly token?: string | undefined
}

/** The server an explicit target names, built without a runtime: a thin client has none to resolve the installation's. */
const explicitServer = (target: { readonly url: string; readonly token: string }): ServerTarget => ({
  url: target.url.replace(/\/$/u, ''),
  token: target.token,
  client: { kind: 'cli', name: 'notre', version },
})

/**
 * Runs `use` against the installation's running server. Its address and token come from the config files and the secret
 * store (`thinServerTarget`), with no runtime; only a token a backend store keeps (keychain, 1Password) boots the core
 * profile to reach it. `./remote.ts` and `./runtime.ts` are imported on demand so that a thin client's bundle never
 * contains a project runtime: its own target branch below reads no configuration at all.
 */
export const onServer = <A, E = never>(
  target: RemoteCallTarget,
  use: (server: ServerTarget) => Effect.Effect<A, CliFailure | E, CliRequirements>,
): Effect.Effect<A, CliFailure | E, CliRequirements> => {
  if (target.token !== undefined) return use(explicitServer({ url: target.url ?? '', token: target.token }))
  const booted = Effect.flatMap(
    Effect.promise(() => import('./runtime.ts')),
    runtime =>
      runtime.withCoreRuntime(
        ({ runtime: booted }) =>
          Effect.flatMap(
            Effect.promise(() => import('./remote.ts')),
            remote => Effect.flatMap(remote.serverTarget({ url: target.url, server: target.server, config: booted.config }), use),
          ),
        // The server target resolves a `secret:` reference, which only this profile's store can answer.
        { pluginLoad: 'off', secrets: true },
      ),
  )
  return Effect.flatMap(
    Effect.promise(() => import('./remote.ts')),
    remote => Effect.flatMap(remote.thinServerTarget({ url: target.url, server: target.server }), thin => (Option.isSome(thin) ? use(thin.value) : booted)),
  )
}
