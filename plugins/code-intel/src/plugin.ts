import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { claimApprovalIssuer } from '@notrecode/kernel/approval-claim'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { claimSpawnSlot, releaseSpawnSlot } from '@notrecode/tools-core/spawn-guard'
import { Digest } from 'effect/crypto'
import { ChildProcessSpawner } from 'effect/process'
import { vcsSnapshotRelease } from '@notrecode/workspace/vcs-source-contracts'
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import {
  CodeIntelSettings,
  codeActions,
  codeApplyAction,
  codeDefinition,
  codeDiagnostics,
  codeHover,
  codeIntelOperations,
  codeOutline,
  codeReferences,
  codeRename,
  codeRenamePreview,
  codeSymbols,
  defaults,
} from './contracts.ts'
import { Diagnostics } from './diagnostics.ts'
import { codeIntelFinalizers } from './finalize.ts'
import { Formatting } from './format.ts'
import { makeServerPool } from './lsp/servers.ts'
import { Navigation, SnapshotOwners } from './navigation.ts'
import { Refactor } from './refactor.ts'
import { problemsPanel } from './ui-metadata.ts'

/** Its panel (N6): the diagnostics of the files a thread changed, and a Refresh that reads them again. */
const problemsUi = contributeUi({ plugin: 'code-intel', entries: [problemsPanel] })

/** The part of host-monitor's `machine.processes` answer the snapshot pool's memory cap reads. */
const ProcessMemory = Schema.Struct({
  processes: Schema.Array(Schema.Struct({ pid: Schema.Number, ppid: Schema.Number, memoryBytes: Schema.NullOr(Schema.Number) })),
})
const decodeProcessMemory = Schema.decodeUnknownOption(ProcessMemory)

/**
 * Resident bytes per server pid, its child processes included (a wrapper script's real server is its child), read from
 * host-monitor's `machine.processes` so one plugin owns the process table. Without host-monitor, or when the read fails,
 * the map is empty and the memory cap waits for the count cap.
 */
const memoryOf = Effect.fn('server memory read')(function* (pids: ReadonlyArray<number>) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('machine.processes')))) return new Map<number, number>()
  const report = yield* kernel.invokeEncoded('machine.processes', { scope: 'all', sort: 'memory', limit: 2000 }).pipe(Effect.option)
  const table = Option.flatMap(report, decodeProcessMemory)
  if (Option.isNone(table)) return new Map<number, number>()
  const children = new Map<number, Array<{ readonly pid: number; readonly memoryBytes: number }>>()
  for (const row of table.value.processes) {
    const siblings = children.get(row.ppid) ?? []
    siblings.push({ pid: row.pid, memoryBytes: row.memoryBytes ?? 0 })
    children.set(row.ppid, siblings)
  }
  const own = new Map(table.value.processes.map(row => [row.pid, row.memoryBytes ?? 0]))
  const subtree = (pid: number, seen: Set<number>): number => {
    if (seen.has(pid)) return 0
    seen.add(pid)
    return (own.get(pid) ?? 0) + (children.get(pid) ?? []).reduce((sum, child) => sum + subtree(child.pid, seen), 0)
  }

  return new Map(pids.filter(pid => own.has(pid)).map(pid => [pid, subtree(pid, new Set())]))
})

/** The settings the caller passed are not `CodeIntelSettings`, so every operation would run half configured. */
class CodeIntelOptionsInvalid extends Schema.TaggedError<CodeIntelOptionsInvalid>()('CodeIntelOptionsInvalid', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Fix the code-intel settings under plugins.builtin.code-intel.config in `notre config edit`, or drop code-intel from the generation.'),
    ),
  ),
}) {}

/**
 * Format-on-write (`finalize` on the tools-core file mutations), LSP diagnostics (`code.diagnostics`, `code.symbols`),
 * preview-first refactors (`code.renamePreview`, `code.rename`, `code.actions`, `code.applyAction`) and the Problems panel
 * (`ui.contributions`). Needs `FileSystem`, `Path` and `ChildProcessSpawner` (all in `NodeServices.layer`) from the entry
 * point; language servers start lazily on the first matching edit and stop with the plugin scope.
 */
export const codeIntelPlugin = (options: CodeIntelSettings = {}) =>
  definePlugin({
    id: 'code-intel',
    version: '0.1.0',
    operations: codeIntelOperations,
    setup: Effect.gen(function* () {
      // First statement: the claim closes when setup ends, and an approved rename resumes only with its issuer.
      const approvals = Option.getOrUndefined(yield* claimApprovalIssuer)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const settings = yield* Schema.decodeUnknownEffect(CodeIntelSettings)(options).pipe(
        Effect.mapError(error => new CodeIntelOptionsInvalid({ message: `code-intel options do not decode: ${error.message}` })),
      )
      const scope = yield* Effect.scope
      const kernelHandle = yield* KernelHandle
      const inKernel = <A>(effect: Effect.Effect<A, never, Kernel>) =>
        Effect.flatMap(kernelHandle.ready, kernel => effect.pipe(Effect.provideService(Kernel, kernel)))
      const guard = {
        claim: (command: string) => inKernel(claimSpawnSlot(command)),
        release: (ticket: string) => inKernel(releaseSpawnSlot(ticket)),
      }
      const pool = yield* makeServerPool({ fs, path, spawner, settings, scope, guard })
      // Servers in commit snapshots (a pull request's head, a change's base) live in their own pool, capped by count and
      // by memory, so opening a review never stops the server a thread edits with; each export is held while one runs.
      const owners = new SnapshotOwners()
      const navigation = settings.navigation ?? {}
      const snapshots = yield* makeServerPool({
        fs,
        path,
        spawner,
        settings,
        scope,
        guard,
        limits: {
          maxServers: navigation.maxServers ?? defaults.navigationMaxServers,
          idleTimeoutMs: navigation.idleTimeoutMs ?? defaults.navigationIdleTimeoutMs,
          maxMemoryBytes: (navigation.maxMemoryMb ?? defaults.navigationMaxMemoryMb) * 1024 * 1024,
          forgetVanished: true,
        },
        memoryOf: pids => inKernel(memoryOf(pids)),
        // Checked when the forked release runs: a request on the same commit may have started a server there since.
        onRootStopped: (root): Effect.Effect<void> => inKernel(owners.release(root, (): boolean => snapshots.roots().includes(root))),
      })
      const digest = Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)

      const deps = {
        fs,
        path,
        spawner,
        settings,
        mutations: settings.fileMutations !== false,
        pool,
        formatters: (settings.formatting?.formatters ?? []).map(Formatting.resolveConfigured),
        detect: settings.formatting?.detect ?? true,
      }
      const refactor = {
        pool,
        fs,
        path,
        settings,
        digestHex: (data: Uint8Array) => digest.digestHex(Digest.sha256, data),
        approvals,
      }
      const diagnostics = contribute(codeDiagnostics).impl({
        name: 'diagnostics',
        strength: 'default',
        run: input => Diagnostics.run(deps, input),
      })
      const symbols = contribute(codeSymbols).impl({
        name: 'symbols',
        strength: 'default',
        run: input => Diagnostics.symbols(deps, input),
      })
      const renamePreview = contribute(codeRenamePreview).impl({
        name: 'rename-preview',
        strength: 'default',
        run: input => Refactor.renamePreview(refactor, input),
      })
      const rename = contribute(codeRename).impl({
        name: 'rename',
        strength: 'default',
        run: input => Refactor.rename(refactor, input),
      })
      const actions = contribute(codeActions).impl({
        name: 'actions',
        strength: 'default',
        run: input => Refactor.actions(refactor, input),
      })
      const applyAction = contribute(codeApplyAction).impl({
        name: 'apply-action',
        strength: 'default',
        run: input => Refactor.applyAction(refactor, input),
      })
      const nav = { live: pool, snapshots, fs, path, settings, owners }
      const definition = contribute(codeDefinition).impl({ name: 'definition', strength: 'default', run: input => Navigation.definition(nav, input) })
      const references = contribute(codeReferences).impl({ name: 'references', strength: 'default', run: input => Navigation.references(nav, input) })
      const hover = contribute(codeHover).impl({ name: 'hover', strength: 'default', run: input => Navigation.hover(nav, input) })
      const outline = contribute(codeOutline).impl({ name: 'outline', strength: 'default', run: input => Navigation.outline(nav, input) })
      // A removed export takes its servers with it: they would answer from a folder that no longer exists.
      const released = whenLoaded(
        contribute(vcsSnapshotRelease).observe({
          name: 'forget-released-snapshot',
          tap: event => (event._tag === 'Succeeded' && event.output.removed && event.output.path !== null ? snapshots.forget(event.output.path) : Effect.void),
        }),
      )
      return [
        // Bound only while tools-core is loaded: without it code-intel still loads, navigation and diagnostics included.
        ...(deps.mutations ? codeIntelFinalizers(deps).map(whenLoaded) : []),
        diagnostics,
        symbols,
        renamePreview,
        rename,
        actions,
        applyAction,
        definition,
        references,
        hover,
        outline,
        released,
        problemsUi,
      ]
    }),
  })
