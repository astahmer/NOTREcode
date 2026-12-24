import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { RuntimeDefaults } from '@notrecode/runtime-contracts/services'
import { Effect, Layer, Option, type Types } from 'effect'
import { type ApprovalsOptions, approvalsPlugin } from './approvals.ts'
import type { ToolsConfig } from './builtin.ts'
import {
  anyPathOperations,
  ApprovalMode,
  downloadOperations,
  approvalOperations,
  shellGuardOperations,
  shellMutations,
  shellThreadOperations,
  toolOperations,
} from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { processEnvironment, toolsCorePlugin, type ToolsCoreOptions } from './plugin.ts'
import { ShellJobs } from './shell.ts'
import { shellGuardContribution } from './shell-guard.ts'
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

/** Starting or stopping a long-running process is a command like `shell.run`: only `full-auto` lets an agent do it unasked. */
const commandOperations = [...shellMutations.map(operation => operation.id), 'processes.start', 'processes.stop', 'processes.restart', 'processes.input']

/**
 * The `tools` entry's plugins. The tools read the project and the installation's participant from the runtime at setup,
 * and export the calling turn's context (`NOTRE_THREAD_ID`, `NOTRE_CLI`, …) into every `shell.run`, so a nested `notre`
 * call targets the same run and project.
 */
export const toolsPlugins = (config: ToolsConfig) => {
  const tools = definePlugin({
    id: 'tools-core',
    version: '1.0.0',
    operations: [...toolOperations, ...anyPathOperations, ...downloadOperations, ...shellGuardOperations, ...shellThreadOperations],
    setup: Effect.gen(function* () {
      const project = Option.getOrNull(yield* Effect.serviceOption(RuntimeLocations))?.project ?? null
      // No project, nothing to resolve in: the file and shell tools stay off (their operations stay declared and the
      // agent's tool list leaves them out), but the environment an external CLI agent starts from still exists.
      // The spawn guard a launched Claude Code or Codex session's shell hook claims through needs no project either.
      if (project === null) return [processEnvironment(), yield* shellGuardContribution()]
      const participant = Option.getOrNull(yield* Effect.serviceOption(RuntimeDefaults))?.participant
      const settings: ToolsCoreOptions = {
        readRoots: config.readRoots,
        localParticipant: participant,
        turnContext: { project },
        shell: { timedOutToBackground: config.shellTimedOutToBackground, detachAfterMs: config.shellDetachAfterMs },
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
      const defaultMode = Option.getOrNull(yield* Effect.serviceOption(RuntimeDefaults))?.approvalMode
      const options: Types.Mutable<ApprovalsOptions> = {
        commands: commandOperations,
        riskAdvice: config.riskAdvice,
        threadMode: thread => resolveSetting({ key: 'approvals.mode', threadId: thread, schema: ApprovalMode, threadOnly: true }),
      }
      if (defaultMode !== undefined) options.defaultMode = defaultMode

      return yield* approvalsPlugin(options).setup
    }),
  })
  return [withCatalog(tools), approvals]
}
