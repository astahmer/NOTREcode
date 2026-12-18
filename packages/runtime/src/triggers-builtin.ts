import { RuntimeConfig, TrustStore, type TrustStoreShape } from '@notrecode/runtime-contracts/services'
import { definePlugin } from '@notrecode/kernel/plugin'
import { TriggersConfig } from '@notrecode/triggers/settings'
import { Effect, Redacted, Schema } from 'effect'
import type { BuiltinPlugin } from './builtins.ts'
import { builtin } from './builtin.ts'
import { Secrets, type SecretsShape } from './secrets.ts'
import { loadPlugin } from './plugin-loader.ts'

/** The kernel services the triggers plugin reaches: each generation's setup fills them in. */
interface TriggerServices {
  secrets?: SecretsShape
  trust?: TrustStoreShape
  project?: string | null
}

/**
 * The wake primitive (`triggers.*`, `wake.me`). It loads lazily; nothing runs until a trigger exists and a long-lived
 * entry (`notre serve`, `notre triggers run`) opens `triggers.run`. A function, so `builtins.ts` (which this module
 * imports `builtin` from) can call it while building its list.
 */
const triggersBuiltins = (): ReadonlyArray<BuiltinPlugin> => [
  builtin({
    id: 'triggers',
    description:
      'Wake anything on anything: triggers (source + filter + action) over timers, runs, threads, processes, tests, events, webhooks, polls and scripts; wake.me.',
    enabledByDefault: true,
    config: TriggersConfig,
    manifest: {
      tags: ['agents', 'integrations'],
      area: 'models',
      requires: { plugins: ['threads', 'runs'] },
      capabilities: { operations: ['triggers.*', 'wake.*'], permissions: ['process', 'net'] },
    },
    // A served installation keeps its triggers firing for as long as it serves, unless `supervise` is off.
    serves: [
      {
        operation: 'triggers.run',
        hint: 'the trigger supervisor stopped; restart notre serve, or run notre triggers run',
        when: config => {
          const decoded = Schema.decodeUnknownOption(TriggersConfig)(config)
          return decoded._tag === 'Some' && decoded.value.supervise !== false
        },
      },
    ],
    load: async config => {
      const { triggersPlugin } = await loadPlugin('@notrecode/triggers')
      // Filled by each generation's setup; the inner plugin is built once so its supervisor is shared across generations.
      const services: TriggerServices = {}
      const inner = triggersPlugin({
        ...(config.maxDepth === undefined ? {} : { maxDepth: config.maxDepth }),
        ...(config.reconcileIntervalMillis === undefined ? {} : { reconcileInterval: config.reconcileIntervalMillis }),
        ...(config.restartDelayMillis === undefined ? {} : { restartDelay: config.restartDelayMillis }),
        ...(config.threadAutomations === undefined ? {} : { threadAutomations: config.threadAutomations }),
        resolveSecret: ref =>
          services.secrets === undefined
            ? Effect.fail('no secrets service')
            : services.secrets.resolve(ref).pipe(
                Effect.map(Redacted.value),
                Effect.mapError(error => error.message),
              ),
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
            return yield* inner.setup
          }),
        }),
      ]
    },
  }),
]

/** Whether the server profile keeps the trigger supervisor running. */
const superviseTriggers = (config: {
  readonly plugins: { readonly builtin: Readonly<Record<string, { readonly enabled?: boolean; readonly config?: unknown } | undefined>> }
}) => {
  const entry = config.plugins.builtin['triggers']
  if (entry?.enabled === false) return false
  const decoded = Schema.decodeUnknownOption(TriggersConfig)(entry?.config ?? {})
  return decoded._tag === 'Some' && decoded.value.supervise !== false
}

/** The triggers built-in, and what the server profile reads from its config. */
export const TriggersRuntime = { builtins: triggersBuiltins, supervise: superviseTriggers }
