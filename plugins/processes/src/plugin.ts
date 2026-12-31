import { LaunchPriority } from '@notrecode/host'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Config, Effect, Option, Path, Schema } from 'effect'
import { makeAttention, pollAttention } from './attention.ts'
import { processOperations } from './contracts.ts'
import { frameProbeClient, frameProbeContribution } from './frame-probe.ts'
import { makeSpawnGuard } from './guard.ts'
import type { CommandLimit } from './limits.ts'
import { processContributions } from './processes.ts'
import { makeSupervisorClient, type SupervisorClientOptions } from './supervisor/client.ts'
import { processStatusLines } from './status-lines.ts'
import { processStatusRows } from './status-rows-read.ts'
import {
  portsChip,
  previewCommands,
  previewReviewAction,
  previewPanel,
  processesBand,
  processesPanel,
  processesStatusItem,
  processRowsItem,
  processToolViews,
} from './ui-metadata.ts'

const processUi = contributeUi({
  plugin: 'processes',
  entries: [
    processesPanel,
    portsChip,
    processRowsItem,
    processesBand,
    previewPanel,
    ...previewCommands,
    previewReviewAction,
    ...processToolViews,
    processesStatusItem,
  ],
})

export interface ProcessesOptions {
  /**
   * Installation home the supervisor state lives under: `<home>/processes`. Default `NOTRECODE_HOME`, else
   * `$HOME/.notrecode` (the same resolution `packages/runtime` uses).
   */
  readonly home?: string
  /** How long one control request may take. Default 10 s. */
  readonly requestTimeoutMs?: number | undefined
  /** How long a freshly spawned supervisor may take to answer. Default 15 s. */
  readonly spawnTimeoutMs?: number | undefined
  /** How often `processes.follow` polls. Default 100 ms. */
  readonly followPollMs?: number | undefined
  /** Spawn a specific program instead of the TypeScript supervisor entry (for a bundled installation). */
  readonly command?: SupervisorClientOptions['command']
  /**
   * Turn the terminal notifications a process prints (OSC 9/99/777) into inbox rows for whoever started it. Default
   * true; `false` only strips the escapes from `processes.logs`/`follow`.
   */
  readonly terminalNotifications?: boolean | undefined
  /** How often the logs of started processes are read for those escapes. Default 1000 ms. */
  readonly notifyPollMs?: number | undefined
  /** Per-command limits for processes notrecode spawns or that its threads own, e.g. `tsrs` at most 1. */
  readonly limits?: ReadonlyArray<CommandLimit> | undefined
  /**
   * The niceness a process an agent's thread owns starts at, and every command it starts with it (`processPriority`):
   * the same setting `agent-runtimes` reads for the CLIs it launches. Null, or a platform without `nice`, starts it at
   * this server's own priority; a process a person starts (`notre processes start`) always stays there.
   */
  readonly processPriority?: number | null | undefined
  /** How long the supervisor waits with nothing running and no request before it stops. Default 10 min. */
  readonly supervisorIdleExitMs?: number | undefined
}

/** Setup cannot pick the directory the supervisor's state lives in: neither the option nor the environment named one. */
class ProcessesHomeMissing extends Schema.TaggedError<ProcessesHomeMissing>()('ProcessesHomeMissing', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `NOTRECODE_HOME`, else `$HOME/.notrecode`; the same rule `packages/runtime` resolves the config directory with. */
const resolveHome = Effect.fn('home resolve')(function* (configured: string | undefined) {
  if (configured !== undefined) return configured
  const explicit = yield* Config.option(Config.String('NOTRECODE_HOME'))
  if (Option.isSome(explicit)) return explicit.value
  const userHome = yield* Config.option(Config.String('HOME'))
  if (Option.isSome(userHome)) return `${userHome.value}/.notrecode`
  return yield* Effect.fail(
    new ProcessesHomeMissing({
      message: 'neither NOTRECODE_HOME nor HOME is set',
      hint: 'Pass `home` to processesPlugin, or set NOTRECODE_HOME to the folder notrecode keeps its data in.',
    }),
  )
})

/**
 * Long-running processes (dev servers, watchers) owned by a small detached supervisor per installation, so they
 * survive harness restarts and plugin hot reloads. The plugin only finds, starts and talks to that supervisor: the
 * supervisor's own process table and log files are what a new kernel reattaches to.
 *
 * Setup needs `FileSystem`, `Path` and `ChildProcessSpawner` (all in `@effect/platform-node`'s `NodeServices.layer`).
 * Operations are contributed, so the CLI, the web UI and agents reach the same `processes.*` operations.
 */
export const processesPlugin = (options: ProcessesOptions = {}) =>
  // `processes.shutdown` and the `process` leftovers kind live in `processesSupervisorPlugin`, which stays loaded while
  // this one is disabled: the supervisor and what it runs outlive this plugin on purpose.
  definePlugin({
    id: 'processes',
    version: '0.1.0',
    operations: processOperations,
    setup: Effect.gen(function* () {
      const home = yield* resolveHome(options.home)
      const path = yield* Path.Path
      // Where a declared process's scratch lives: beside the supervisor state, so a restart finds the same declarations.
      const scratchDirectory = path.join(home, 'processes', 'scratch')
      const client = yield* makeSupervisorClient({
        home,
        requestTimeoutMs: options.requestTimeoutMs,
        spawnTimeoutMs: options.spawnTimeoutMs,
        command: options.command,
        idleExitMs: options.supervisorIdleExitMs,
        priority: LaunchPriority.chosen(options.processPriority),
      })
      // Attach on boot when a supervisor already runs (a restart or a hot reload); never spawn here, so loading the
      // plugin in a kernel that does no process work costs one file read and no process.
      yield* client.attach.pipe(Effect.ignore)
      const guard = makeSpawnGuard({ limits: options.limits ?? [], client })
      const probe = frameProbeContribution(yield* frameProbeClient)
      if (options.terminalNotifications === false)
        return [
          ...(yield* processContributions({ client, home, followPollMs: options.followPollMs ?? 100, scratchDirectory, guard })),
          probe,
          processUi,
          processStatusLines,
          processStatusRows,
        ]
      const attention = yield* makeAttention({ home })
      yield* Effect.forkScoped(pollAttention({ attention, handle: yield* KernelHandle, every: options.notifyPollMs ?? 1_000 }))

      return [
        ...(yield* processContributions({ client, home, followPollMs: options.followPollMs ?? 100, attention, scratchDirectory, guard })),
        probe,
        processUi,
        processStatusLines,
        processStatusRows,
      ]
    }),
  })
