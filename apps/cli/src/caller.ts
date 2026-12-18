import { WireError } from '@notrecode/kernel/errors'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Schema, Stream } from 'effect'
import { cliErrors, type CliFailure } from './errors.ts'
import { ServerCalls, serverTarget } from './remote.ts'
import type { RemoteTarget } from './remote-flags.ts'
import type { CliEnvironment, CliRequirements, CliRuntimeOptions } from './runtime.ts'

import type { CallerShape as Caller } from '@notrecode/cli-plugin'
export type { CallerShape as Caller } from '@notrecode/cli-plugin'

const isWireError = Schema.is(WireError)

/** This process's kernel behind a `Caller`, for a command that can also run the same calls on a server. */
export const callerOf = (kernel: KernelShape): Caller => ({
  remote: false,
  invoke: (operation, input) => kernel.invoke(operation, input).pipe(Effect.mapError(cliErrors.renderError)),
  invokeTyped: (operation, input) =>
    kernel.invoke(operation, input).pipe(Effect.mapError(error => (isWireError(error) ? cliErrors.renderError(error) : error))),
  invokeEncoded: (operationId, input) =>
    kernel.invokeEncoded(operationId, input).pipe(
      Effect.flatMap(output => Schema.decodeUnknownEffect(Schema.Json)(output)),
      Effect.mapError(cliErrors.renderError),
    ),
  stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.mapError(cliErrors.renderError)),
  streamEncoded: (operationId, input) => kernel.streamEncoded(operationId, input).pipe(Stream.mapError(cliErrors.renderError)),
})

/**
 * Runs `use` with a caller for `target`, so a hand-written command makes one code path work in both places. Local
 * boots the profile the command asks for (its capabilities included). Remote boots only the core profile, because all it
 * needs is `server.host:server.port` and the token, then sends one `POST /invoke/<id>` per call (and opens the WebSocket
 * transport per stream): the work runs there.
 * `E` is an operation's own error a command reacts to (`invokeTyped`); the runtime renders it either way.
 */
export const withCaller = <A, E = never>(
  target: RemoteTarget,
  profile: CliRuntimeOptions,
  use: (caller: Caller) => Effect.Effect<A, CliFailure | E, CliEnvironment>,
): Effect.Effect<A, CliFailure | E, CliRequirements> =>
  // Imported on demand: a command that routes to a server through `onServer` imports this module and must load no runtime.
  Effect.flatMap(
    Effect.promise(() => import('./runtime.ts')),
    runtime =>
      target._tag === 'Remote'
        ? runtime.withCoreRuntime(
            ({ runtime: booted }) =>
              Effect.flatMap(serverTarget({ url: target.url, server: target.server, config: booted.config }), server => use(ServerCalls.caller(server))),
            // The paired token is a `secret:` reference: this profile resolves it, so it needs the store behind it.
            { pluginLoad: 'off', secrets: true },
          )
        : runtime.withCliRuntime(({ kernel }) => use(callerOf(kernel)), profile),
  )
