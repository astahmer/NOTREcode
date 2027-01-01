import { definePlugin } from '@notrecode/kernel/plugin'
import { Secrets, type SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { PluginControl, RuntimeConfig, TrustStore, type TrustStoreShape } from '@notrecode/runtime-contracts/services'
import { Effect, Redacted, Schema } from 'effect'
import { TriggersConfig } from './settings.ts'

/** The kernel services the triggers plugin reaches: each generation's setup fills them in. */
interface TriggerServices {
  secrets?: SecretsShape
  trust?: TrustStoreShape
  project?: string | null
  serving?: Effect.Effect<boolean>
}

/**
 * The wake primitive (`triggers.*`, `wake.me`). It loads lazily; nothing runs until a trigger exists and a long-lived
 * entry (`notre serve`, `notre triggers run`, the REPL) opens `triggers.run`.
 */
export const triggersBuiltin = {
  id: 'triggers',
  description:
    'Triggers: wake an agent or start an action on timers, runs, threads, processes, tests, events, webhooks, polls or scripts.',
  enabledByDefault: true,
  config: TriggersConfig,
  manifest: {
    tags: ['agents', 'integrations'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads', 'runs'] },
    capabilities: { operations: ['triggers.*', 'wake.*'], permissions: ['process', 'net'] as const },
  },
  // A served installation keeps its triggers firing for as long as it serves, unless `supervise` is off.
  serves: [
    {
      operation: 'triggers.run',
      hint: 'the trigger supervisor stopped; restart notre serve, or run notre triggers run',
      when: (config: Schema.Json) => {
        const decoded = Schema.decodeUnknownOption(TriggersConfig)(config)
        return decoded._tag === 'Some' && decoded.value.supervise !== false
      },
    },
  ],
  load: async (config: TriggersConfig) => {
    const { triggersPlugin } = await import('./plugin.ts')
    // Filled by each generation's setup; the inner plugin is built once so its supervisor is shared across generations.
    const services: TriggerServices = {}
    const inner = triggersPlugin({
      ...(config.maxDepth === undefined ? {} : { maxDepth: config.maxDepth }),
      ...(config.reconcileIntervalMillis === undefined ? {} : { reconcileInterval: config.reconcileIntervalMillis }),
      ...(config.restartDelayMillis === undefined ? {} : { restartDelay: config.restartDelayMillis }),
      ...(config.checkpointIntervalMillis === undefined ? {} : { checkpointInterval: config.checkpointIntervalMillis }),
      ...(config.quietLimitMillis === undefined ? {} : { quietLimit: config.quietLimitMillis }),
      ...(config.threadAutomations === undefined ? {} : { threadAutomations: config.threadAutomations }),
      ...(config.pullRequestEvents === undefined ? {} : { pullRequestEvents: config.pullRequestEvents }),
      resolveSecret: ref =>
        services.secrets === undefined
          ? Effect.fail('no secrets service')
          : services.secrets.resolve(ref).pipe(
              Effect.map(Redacted.value),
              Effect.mapError(error => error.message),
            ),
      serving: Effect.suspend(() => services.serving ?? Effect.succeed(true)),
      project: Effect.suspend(() => {
        const directory = services.project
        const trust = services.trust
        if (directory === undefined || directory === null || trust === undefined) return Effect.succeed(undefined)
        return trust.status(directory).pipe(
          Effect.map(report => ({ directory, trusted: report.status === 'trusted' })),
          Effect.orElseSucceed(() => ({ directory, trusted: false })),
        )
      }),
    })
    return [
      definePlugin({
        id: inner.id,
        version: inner.version,
        operations: inner.operations ?? [],
        setup: Effect.gen(function* () {
          services.secrets = yield* Secrets
          services.trust = yield* TrustStore
          services.project = (yield* RuntimeConfig).project
          services.serving = (yield* PluginControl).holdsAddress
          return yield* inner.setup
        }),
      }),
    ]
  },
}
