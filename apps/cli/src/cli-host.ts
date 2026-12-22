import { Config, type Context, Effect, Option, Path, Redacted } from 'effect'
import {
  type CliHostRuntime,
  type CliHostServer,
  type CliHostShape,
  type CliHostSharedServerMode,
  type CliHostSlot,
  failure,
  type Output,
  type PlatformServices,
} from '@notrecode/cli-plugin'
import { cliErrors } from './errors.ts'
import type { CliRequirements } from './runtime.ts'

/**
 * The CLI's {@link CliHostShape}: the commands that run through a plugin manifest's `cli` rows reach the CLI's own
 * installation services through this one seam. Every member captures the caller's context and loads the runtime and
 * shared-server modules only when a command actually asks for them, so a command that never reads the host pays nothing
 * at start-up.
 */
export const makeCliHost = (context: Context.Context<CliRequirements>): CliHostShape => {
  const provided = <A, E>(effect: Effect.Effect<A, E, CliRequirements>): Effect.Effect<A, E> => Effect.provideContext(effect, context)

  const home: CliHostShape['home'] = Effect.gen(function* () {
    const path = yield* Path.Path
    const explicit = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>())))
    if (explicit !== undefined && explicit !== '') return path.resolve(explicit)
    const userHome = Option.getOrUndefined(yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>())))

    return userHome === undefined || userHome === '' ? undefined : path.join(userHome, '.notrecode')
  }).pipe(provided)

  const withRuntime: CliHostShape['withRuntime'] = <A, E>(use: (runtime: CliHostRuntime) => Effect.Effect<A, E, PlatformServices | Output>) =>
    Effect.gen(function* () {
      const runtimeModule = yield* Effect.promise(() => import('./runtime.ts'))
      const runtimePackage = yield* Effect.promise(() => import('@notrecode/runtime'))

      return yield* runtimeModule.withCliRuntime(
        ({ kernel, runtime, project }) => {
          const participant = runtime.config.participant

          return use({
            kernel,
            participant,
            project,
            invocation: () => runtimePackage.localInvocation({ participant, project }),
          })
        },
        // The installation's own `plugins.load`: this runtime stays open as long as the command does.
        { pluginLoad: 'config' },
      )
    }).pipe(provided, Effect.mapError(cliErrors.renderError))

  const serverToken: CliHostShape['serverToken'] = options =>
    Effect.gen(function* () {
      const runtimeModule = yield* Effect.promise(() => import('./runtime.ts'))

      return yield* runtimeModule.withCliRuntime(({ runtime }) =>
        Effect.gen(function* () {
          const runtimePackage = yield* Effect.promise(() => import('@notrecode/runtime'))
          const secrets = yield* runtimePackage.Secrets
          const { serversOf } = yield* Effect.promise(() => import('./servers-config.ts'))
          const { sameAddress } = yield* Effect.promise(() => import('@notrecode/runtime-contracts/servers'))

          const tokenValue = (value: string, holder: string) =>
            value.startsWith('secret:')
              ? secrets.resolve(value).pipe(
                  Effect.map(Redacted.value),
                  Effect.mapError(cause =>
                    failure(
                      `the token behind ${holder} cannot be read: ${cause.message}`,
                      'Store that value again (a secret store holds the variable the alias names), or pass a token from its server.tokens in the variable --token-env names.',
                      'not_found',
                    ),
                  ),
                )
              : Effect.succeed(value)

          if (options.envToken !== undefined && options.envToken !== '') return Redacted.make(yield* tokenValue(options.envToken, `$${options.tokenEnv}`))
          const paired = (yield* serversOf(runtime.config)).find(entry => sameAddress(entry.url, options.url))
          if (paired !== undefined) return Redacted.make(yield* tokenValue(paired.token, `the pairing for ${paired.name}`))
          const own = runtime.config.server.tokens[0]
          if (own !== undefined) return Redacted.make(yield* tokenValue(own.token, 'server.tokens'))

          return yield* failure(
            `${options.url} needs a token: this installation has no pairing for that address`,
            `Pair it with \`notre servers add <name> ${options.url} --code <code>\` (\`notre web login\` on that server prints the code), then run \`notre tui --url ${options.url}\` again; or put a token from its server.tokens in $${options.tokenEnv}.`,
            'invalid_value',
          )
        }),
      )
    }).pipe(provided, Effect.mapError(cliErrors.renderError))

  const sharedServer: CliHostShape['sharedServer'] = options =>
    Effect.gen(function* () {
      const { sharedServer: attach } = yield* Effect.promise(() => import('./shared-server/attach.ts'))
      const attached = yield* attach({
        project: options.project,
        mode: options.mode,
        ...(options.env === undefined ? {} : { env: options.env }),
      })

      // The daemon's own address, not `found.url`: that one already carries `?project=`, and the client appends the
      // project it wants (`apps/tui/src/cli/thin-tui.ts` `attach`).
      return Option.map(attached, (found): CliHostServer => ({ url: found.server.url, token: Redacted.make(found.token), build: found.server.build }))
    }).pipe(provided)

  const daemonBuild: CliHostShape['daemonBuild'] = options =>
    Effect.gen(function* () {
      const { sharedServerSlots } = yield* Effect.promise(() => import('./shared-server/attach.ts'))
      const info = yield* sharedServerSlots.daemonInfo({ url: options.url, token: Redacted.value(options.token) })

      return Option.map(info, found => found.build)
    }).pipe(provided)

  const buildKey: CliHostShape['buildKey'] = Effect.gen(function* () {
    const { buildKey: keyOf } = yield* Effect.promise(() => import('./shared-server/build-id.ts'))

    return yield* keyOf
  }).pipe(provided, Effect.mapError(cliErrors.renderError))

  const sharedServerMode: CliHostShape['sharedServerMode'] = options =>
    Effect.gen(function* () {
      const { readSharedServerSetting } = yield* Effect.promise(() => import('./shared-server/setting.ts'))

      return yield* readSharedServerSetting({ env: options.env }).pipe(Effect.orElseSucceed((): CliHostSharedServerMode => 'auto'))
    }).pipe(provided)

  const asksOtherBoot: CliHostShape['asksOtherBoot'] = Effect.gen(function* () {
    const { asksOtherBoot: asks } = yield* Effect.promise(() => import('./shared-server/setting.ts'))

    return yield* asks
  }).pipe(provided)

  const serverSlots: CliHostShape['serverSlots'] = Effect.gen(function* () {
    const resolved = yield* home
    if (resolved === undefined)
      return yield* failure(
        'No installation home: neither NOTRECODE_HOME nor HOME is set.',
        'Set NOTRECODE_HOME to the directory `notre` keeps its state in, then run `notre logs` again.',
        'missing_required',
      )
    const { sharedServerSlots } = yield* Effect.promise(() => import('./shared-server/attach.ts'))
    const slots = yield* sharedServerSlots.allSlots(resolved)

    return slots.map((slot): CliHostSlot => ({
      directory: slot.paths.directory,
      log: slot.paths.log,
      build: slot.server.build,
      pid: slot.server.pid,
      startedAt: slot.server.startedAt,
    }))
  }).pipe(provided)

  const openSetupPage: CliHostShape['openSetupPage'] = options =>
    Effect.gen(function* () {
      const { setupWeb } = yield* Effect.promise(() => import('./commands/setup-web.ts'))

      return yield* setupWeb({ port: options.port })
    }).pipe(provided, Effect.mapError(cliErrors.renderError))

  return { home, withRuntime, serverToken, sharedServer, daemonBuild, buildKey, sharedServerMode, asksOtherBoot, serverSlots, openSetupPage }
}
