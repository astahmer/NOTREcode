import { LaunchPriority } from '@notrecode/host'
import { Schema } from 'effect'
import { SpawnLimits } from './limits.ts'

export const ProcessesConfig = Schema.Struct({
  requestTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 120_000 }))).annotate({
    description: 'How long a supervisor request may take, in milliseconds. Default 10 000.',
  }),
  spawnTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 120_000 }))).annotate({
    description: 'How long starting the supervisor may take, in milliseconds. Default 15 000.',
  }),
  supervisorIdleExitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 86_400_000 }))).annotate({
    description: 'How long the supervisor waits with no process running and no request before it stops, in milliseconds. Default 600 000.',
  }),
  followPollMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 10_000 }))).annotate({
    description: 'How often `processes logs -f` reads new output, in milliseconds. Default 100.',
  }),
  terminalNotifications: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Turn the notifications a process prints (OSC 9/99/777) into inbox rows for whoever started it. Default true.',
    default: true,
  }),
  notifyPollMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 60_000 }))).annotate({
    description: 'How often the supervisor reads the OSC notifications a process printed. Default 1 000 ms.',
  }),
  limits: Schema.optionalKey(Schema.Array(SpawnLimits.CommandLimit)).annotate({
    description:
      'Per-command limits for processes notrecode spawns or that its threads own, e.g. `[{ command: "tsrs", max: 1 }, { command: "vitest", max: 1 }]`. A spawn past the limit is refused (or queued up to `waitMs`) with a clear notice, and the Host panel flags surplus processes it finds.',
  }),
  // The same setting `agent-runtimes` reads for the CLIs it launches: this half covers a process an agent's thread owns.
  processPriority: Schema.optionalKey(LaunchPriority.setting),
})
export type ProcessesConfig = typeof ProcessesConfig.Type

export const ProcessesSupervisorConfig = Schema.Struct({
  requestTimeoutMs: ProcessesConfig.fields.requestTimeoutMs,
  spawnTimeoutMs: ProcessesConfig.fields.spawnTimeoutMs,
})
export type ProcessesSupervisorConfig = typeof ProcessesSupervisorConfig.Type

/** The `processes` built-in entry, as data. The supervisor lives under the installation home the runtime resolved. */
export const processesBuiltin = {
  id: 'processes',
  description: 'Long-running processes (dev servers, watchers) under a detached supervisor that survives restarts.',
  enabledByDefault: true,
  // Every server surface turns it on (`ServerStarts`); the distribution ships it off.
  startsOnServer: 'always' as const,
  config: ProcessesConfig,
  manifest: { area: 'advanced' as const, tags: ['observability'] as const },
  // A served installation replaces an idle supervisor left by an older build once it serves.
  serves: [
    {
      operation: 'processes.replaceIdle',
      hint: 'the idle supervisor was not replaced; the next terminal still starts one, or run `notre processes shutdown --yes` to replace it now',
    },
  ],
  load: async (config: ProcessesConfig) => {
    const { processesEntryPlugin } = await import('./builtin-plugins.ts')
    return [processesEntryPlugin(config)]
  },
}

/** Stays loaded while `processes` is disabled, so the supervisor and what it runs can still be listed and stopped. */
export const processesSupervisorBuiltin = {
  id: 'processes-supervisor',
  description: 'Stops the processes supervisor (processes.shutdown) and lists its leftover processes, also while processes is disabled.',
  enabledByDefault: true,
  // Every server surface turns it on (`ServerStarts`); the distribution ships it off.
  startsOnServer: 'always' as const,
  config: ProcessesSupervisorConfig,
  manifest: { area: 'advanced' as const, tags: ['observability'] as const },
  load: async (config: ProcessesSupervisorConfig) => {
    const { supervisorEntryPlugin } = await import('./builtin-plugins.ts')
    return [supervisorEntryPlugin(config)]
  },
}
