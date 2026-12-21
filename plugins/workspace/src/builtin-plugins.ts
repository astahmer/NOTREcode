import { definePlugin } from '@notrecode/kernel/plugin'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { RuntimeLocations, runtimeHome } from '@notrecode/runtime-contracts/profile'
import { Config, Effect, Option, Schema } from 'effect'
import type { WorkspaceConfig } from './builtin.ts'
import { workspaceOperations } from './contracts.ts'
import { workspacePlugin } from './plugin.ts'

/**
 * The `workspace` entry's plugin. The shell trailer configs live under the installation home: a server killed before
 * its finalizers run leaves them where removing the home removes them, not in the host's temporary directory. A new
 * thread gets its workspace when the config says so, per thread when the thread has its own value.
 */
export const workspaceEntryPlugin = (config: WorkspaceConfig) =>
  definePlugin({
    id: 'workspace',
    version: '0.1.0',
    operations: workspaceOperations,
    setup: Effect.gen(function* () {
      const home = yield* runtimeHome
      const project = Option.getOrNull(yield* Effect.serviceOption(RuntimeLocations))?.project ?? null
      const userHome = yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
      return yield* workspacePlugin({
        pullRequests: config.pullRequests,
        trailerDirectory: `${home}/shell-trailers`,
        liveStores: Option.getOrUndefined(Option.map(userHome, found => ({ home, userHome: found }))),
        autoWorkspace:
          project === null
            ? undefined
            : {
                projectRoot: project,
                when: scope =>
                  scope.thread === undefined
                    ? Effect.succeed(config.autoWorkspace ?? false)
                    : Effect.map(
                        resolveSetting({ key: 'workspace.autoWorkspace', threadId: scope.thread, schema: Schema.Boolean, threadOnly: true }),
                        Option.getOrElse(() => config.autoWorkspace ?? false),
                      ),
              },
      }).setup
    }),
  })
