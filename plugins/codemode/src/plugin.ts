import { claimApprovalIssuer } from '@notrecode/kernel/approval-claim'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, type FileSystem, Option, type Path, type Scope } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { allowedOperations } from './allowlist.ts'
import { codeApi, codemodeOperations, codeRun, type CodemodeSettings, type ToolMode } from './contracts.ts'
import { declarationsCache } from './declarations.ts'
import { makeJournal } from './journal.ts'
import { makeProgramRunner } from './program.ts'
import { toolModeContribution } from './tool-mode.ts'
import { defaultLimits } from './sandbox.ts'

interface CodemodeOptions {
  /** Node binary for the sandbox process. Defaults to the one running notrecode. */
  readonly nodePath?: string
}

/**
 * Code mode: `codemode.run` runs a TypeScript program against the typed API of the caller's operations in a sandboxed
 * Node process and `codemode.api` returns that API as declarations. Setup needs `SqlClient` (the replay journal),
 * `ChildProcessSpawner` and `Path`; the sandbox module loads on the first program (or at setup with `prestart` on).
 */
export const codemodePlugin = (settings: CodemodeSettings = {}, options: CodemodeOptions = {}) =>
  definePlugin({
    id: 'codemode',
    version: '0.1.0',
    operations: codemodeOperations,
    setup: Effect.gen(function* () {
      const limits = { ...defaultLimits, ...settings.limits }
      const build = Effect.gen(function* () {
        const { makeSandbox } = yield* Effect.promise(() => import('./sandbox.ts'))
        return yield* makeSandbox({
          ...options,
          wrapper: settings.wrapper ?? [],
          prestart: settings.prestart ?? false,
          backend: settings.backend ?? 'process',
          limits,
        })
      })
      type SandboxServices = ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
      const sandbox = yield* Effect.flatMap(Effect.context<SandboxServices>(), context => Effect.cached(Effect.provideContext(build, context)))
      // `prestart` asks for an idle child at setup; every other configuration starts nothing before the first program.
      if (settings.prestart === true) yield* sandbox
      const journal = yield* makeJournal({ retentionMs: settings.journalRetentionMs ?? 7 * 24 * 60 * 60 * 1000 })
      // Resuming a parked program issues the grant for its pending call; without the issuer it stays parked.
      const approvals = Option.getOrUndefined(yield* claimApprovalIssuer)
      const runner = yield* Effect.cached(
        Effect.map(sandbox, onSandbox => makeProgramRunner({ sandbox: onSandbox, journal, limits, approvals, searchInside: settings.searchInside ?? false })),
      )

      const run = contribute(codeRun).impl({
        name: 'sandbox',
        strength: 'default',
        run: input => Effect.flatMap(runner, each => each.run(input)),
      })
      const declarationsOf = declarationsCache()
      const api = contribute(codeApi).impl({
        name: 'declarations',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const allowed = yield* allowedOperations(input.operations)
            const generation = (yield* (yield* Kernel).generation).id

            const generated = declarationsOf(generation, allowed.declared)
            return { declarations: generated.text, operations: generated.operations, skipped: [...allowed.skipped, ...generated.skipped] }
          }),
      })
      return [run, api]
    }),
  })

/**
 * The agent-loop integration, a separate plugin because it extends `models.invoke`: load it next to the models plugin
 * and agent-loop. It applies `toolMode` / `agents` from the same settings; without it every agent stays in `tools` mode.
 */
export const codemodeToolModePlugin = (
  settings: CodemodeSettings = {},
  options: { readonly threadMode?: (thread: string) => Effect.Effect<Option.Option<ToolMode>, never, Kernel> } = {},
) =>
  definePlugin({
    id: 'codemode-tool-mode',
    version: '0.1.0',
    setup: Effect.sync(() => [
      toolModeContribution({
        searchInside: settings.searchInside ?? false,
        toolMode: settings.toolMode ?? 'tools',
        agents: settings.agents ?? {},
        threadMode: options.threadMode,
        backend: settings.backend ?? 'process',
      }),
    ]),
  })
