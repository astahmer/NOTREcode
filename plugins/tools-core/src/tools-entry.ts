import { Participants } from '@notrecode/kernel/invocation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { RuntimeDefaults } from '@notrecode/runtime-contracts/services'
import { Effect, Layer, Option, Schema, type Types } from 'effect'
import { SqlClient } from 'effect/sql'
import { type ApprovalsOptions, approvalsPlugin, type ThreadModes } from './approvals.ts'
import type { ToolsConfig } from './builtin.ts'
import {
  anyPathOperations,
  ApprovalMode,
  ApprovalModeNotSaved,
  downloadOperations,
  approvalOperations,
  historyOperations,
  shellGuardOperations,
  shellThreadOperations,
  toolOperations,
} from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { ModeNotSaved } from './mode-not-saved.ts'
import { toolsCorePlugin, type ToolsCoreOptions } from './plugin.ts'
import { makeProjectModes } from './project-modes.ts'
import { ShellJobs } from './shell.ts'
import { Workspace } from './workspace.ts'

/**
 * The harness catalog's tools-core rows ride on this entry's setup, contributed here rather than from `plugin.ts`: every
 * tools unit test loads that module, and pulling the exposure contract into it would grow the fan-in past its cap (G15).
 */
const withCatalog = <R>(plugin: Plugin<R>): Plugin<R> => ({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.map(plugin.setup, contributions => [
    ...contributions,
    whenLoaded(exposeTools({ name: 'tools-core-catalog', defaults: true, entries: catalogRows })),
  ]),
})

const modeSetting = 'approvals.mode'

/**
 * A thread's mode is its own `approvals.mode` setting, whichever way a person sets it: the panel, `approvals set-mode` or
 * `config set --thread`. One that is there but cannot be read asks.
 */
const threadModes: ThreadModes = {
  of: thread =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      // Without the configuration no thread has a mode of its own, and the ones below it still decide.
      if (Option.isNone(yield* Effect.option(kernel.operation(configResolve.id)))) return Option.none<ApprovalMode>()
      const resolved = yield* kernel.invoke(configResolve, { key: modeSetting, threadId: thread })
      if (resolved.value === null || resolved.source !== 'thread') return Option.none<ApprovalMode>()

      return Option.some(yield* Schema.decodeUnknownEffect(ApprovalMode)(resolved.value))
    }).pipe(
      Effect.catchCause(cause =>
        Effect.as(Effect.logWarning(`the approval mode of thread ${thread} could not be read, so it asks`, cause), Option.some<ApprovalMode>('ask')),
      ),
    ),
  save: (thread, mode) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if (Option.isNone(yield* Effect.option(kernel.operation('config.set')))) return yield* ModeNotSaved.withoutSettings
      const where = { key: modeSetting, scope: 'thread', thread } as const
      yield* mode === null
        ? Participants.asPartOf('tools-core')(kernel.invokeEncoded('config.unset', where))
        : Participants.asPartOf('tools-core')(kernel.invokeEncoded('config.set', { ...where, value: mode }))
    }).pipe(Effect.mapError(error => (error instanceof ApprovalModeNotSaved ? error : ModeNotSaved.from(error)))),
}

/**
 * The `tools` entry's plugins. The tools read the project and the installation's participant from the runtime at setup,
 * and export the calling turn's context (`NOTRE_THREAD_ID`, `NOTRE_CLI`, …) into every `shell.run`, so a nested `notre`
 * call targets the same run and project.
 */
export const toolsPlugins = (config: ToolsConfig) => {
  const tools = definePlugin({
    id: 'tools-core',
    version: '1.0.0',
    operations: [...toolOperations, ...anyPathOperations, ...downloadOperations, ...shellGuardOperations, ...shellThreadOperations, ...historyOperations],
    setup: Effect.gen(function* () {
      const project = Option.getOrNull(yield* Effect.serviceOption(RuntimeLocations))?.project ?? null
      const participant = Option.getOrNull(yield* Effect.serviceOption(RuntimeDefaults))?.participant
      const settings: ToolsCoreOptions = {
        readRoots: config.readRoots,
        localParticipant: participant,
        turnContext: { project: project ?? undefined },
        shell: { warningMs: config.shellWarningMs, timedOutToBackground: config.shellTimedOutToBackground, detachAfterMs: config.shellDetachAfterMs },
        ...(config.shellMaxBackgroundJobs === undefined ? {} : { limits: { shellMaxBackgroundJobs: config.shellMaxBackgroundJobs } }),
      }
      const plugin = toolsCorePlugin(config.sandbox === undefined ? settings : { ...settings, sandbox: config.sandbox })
      const services = yield* Layer.build(Layer.mergeAll(Workspace.layer(project), ShellJobs.layer))
      return yield* Effect.provide(plugin.setup, services)
    }),
  })
  /**
   * The default approval policy, with its default mode read from the installation's `approvals.mode` (a project may
   * tighten it; the runtime rebuilds this plugin when it changes) and each thread's own `approvals.mode` read per guarded
   * call through `config.resolve`. The tools plugin itself stays policy-free, so a different policy can replace this entry.
   */
  const approvals = definePlugin({
    id: 'approvals',
    version: '1.0.0',
    operations: approvalOperations,
    setup: Effect.gen(function* () {
      const defaults = Option.getOrNull(yield* Effect.serviceOption(RuntimeDefaults))
      const options: Types.Mutable<ApprovalsOptions> = {
        riskAdvice: config.riskAdvice,
      }
      if (defaults?.approvalMode !== undefined) options.defaultMode = defaults.approvalMode
      if (defaults?.approvalCycle !== undefined) options.cycle = defaults.approvalCycle
      if (defaults?.cycleFullAccess !== undefined) options.cycleFullAccess = defaults.cycleFullAccess
      if (defaults?.autoReview !== undefined) options.autoReview = defaults.autoReview
      if (defaults?.approvalPresets !== undefined) options.presets = defaults.approvalPresets
      const sql = yield* Effect.serviceOption(SqlClient.SqlClient)
      if (Option.isSome(sql)) options.projectModes = yield* makeProjectModes(sql.value)
      options.threadModes = threadModes

      return yield* approvalsPlugin(options).setup
    }),
  })
  return [withCatalog(tools), approvals]
}
