import { Host } from '@maocode/host'
import { contributeUi } from '@maocode/runtime-contracts/ui'
import {
  approvalModePanel,
  filesGoToFileCommand,
  filesMentionSource,
  filesOpenCommand,
  filesPaletteScope,
  filesPanel,
  filesPathOpener,
  revealPageCommand,
} from './ui-metadata.ts'
import { contribute, CurrentInvocation, definePlugin, type Participant } from '@maocode/kernel'
import { SharedServerEnvironment } from '@maocode/runtime-contracts/shared-server'
import { Effect, Option } from 'effect'
import { SqlClient } from 'effect/sql'
import { shellEnvironment, toolOperations, workspaceReadRoots, workspaceRoot } from './contracts.ts'
import { type FileChangedOptions, makeFileChanged, resolveFileChanged } from './file-changed.ts'
import { fsContributions } from './fs-tools.ts'
import { defaultLimits, type ToolLimits } from './limits.ts'
import { makeReadLedger } from './read-ledger.ts'
import { makeReadReceiptStore } from './read-receipts-store.ts'
import { revealFile } from './reveal-file.ts'
import { type ResolvedSandbox, resolveSandbox, type SandboxOptions } from './sandbox-settings.ts'
import { sandboxContributions } from './sandbox.ts'
import { contextEnv } from './context-env.ts'
import { sharedServerEnvironment } from './shared-server-environment.ts'
import { type ShellOptions, shellContributions } from './shell.ts'
import { folderAsk, toolBodies, toolViews } from './tool-views.ts'
import { makeResolver, Workspace } from './workspace.ts'

export interface ToolsCoreOptions {
  readonly limits?: Partial<ToolLimits>
  readonly shell?: Partial<ShellOptions>
  /** The OS sandbox around `shell.run`. Absent or `mode: off` adds nothing to the call. */
  readonly sandbox?: SandboxOptions
  /** Tell the next step which files it read changed on disk since. Off by default: `enabled` adds the contribution. */
  readonly fileChanged?: FileChangedOptions
  /**
   * Export the calling turn's context (`MAO_THREAD_ID`, `MAO_RUN_ID`, …) into every `shell.run`, so a nested `mao` call
   * targets the same run and project. Off by default: a kernel that is not the CLI's exports nothing.
   */
  readonly turnContext?: { readonly project: string } | undefined
  /** The installation's own identity: the one caller `fs.reveal` opens a file manager for. Default `{ id: 'local', kind: 'human' }`. */
  readonly localParticipant?: Participant | undefined
  /**
   * Absolute folders reads may reach beyond the workspace root (`~` is the user's home), served as `workspace.readRoots`.
   * Default `['~']`: a file of another project shows in the thread. `[]` keeps every read inside the workspace root.
   */
  readonly readRoots?: ReadonlyArray<string> | undefined
}

/** `~` and `~/…` against the user's home; anything not absolute afterwards is dropped, never resolved against a cwd. */
const expandedRoots = (roots: ReadonlyArray<string>, home: string | undefined) =>
  roots.flatMap(root => {
    const expanded = root === '~' || root.startsWith('~/') ? (home === undefined ? undefined : home + root.slice(1)) : root
    return expanded !== undefined && expanded.startsWith('/') ? [expanded.replace(/(?<=.)\/+$/u, '')] : []
  })

/**
 * File and shell tools as operations. Needs `FileSystem`, `Path`, `ChildProcessSpawner` (all in `NodeServices.layer`),
 * `Workspace` and `ShellJobs` from the entry point. Approval is a separate plugin (`approvalsPlugin`).
 */
export const toolsCorePlugin = (options: ToolsCoreOptions = {}) =>
  definePlugin({
    id: 'tools-core',
    version: '1.0.0',
    operations: toolOperations,
    setup: Effect.gen(function* () {
      const workspace = yield* Workspace
      const limits = { ...defaultLimits, ...options.limits }
      const resolve = yield* makeResolver
      // A thread started in a folder (`threads.create` with an absolute project, checked there) works in that folder;
      // every other call works in the installation's own root. A folder deleted since makes the tools refuse with a
      // recovery hint, never fall back to another directory.
      const root = contribute(workspaceRoot).impl({
        name: 'installation-root',
        strength: 'default',
        run: () =>
          Effect.map(CurrentInvocation, invocation => {
            const project = invocation.scope.project
            return { root: project !== undefined && project.startsWith('/') ? project : workspace.root }
          }),
      })
      const reads = contribute(workspaceReadRoots).impl({
        name: 'configured',
        strength: 'default',
        run: () =>
          Effect.gen(function* () {
            const home = (yield* (yield* Host).env).HOME
            return { roots: expandedRoots(options.readRoots ?? ['~'], home === '' ? undefined : home) }
          }),
      })
      const fileChanged = resolveFileChanged(options.fileChanged)
      // One ledger for both: the guard reads it, and the reminder reads the same receipts. Off, no receipt carries a
      // read time and the generation gets no contribution. With storage (the CLI, a server) the receipts outlive this
      // process, so an approval that resumes the turn in another process still knows what the thread read; without one
      // (a browser page, a bare kernel) they are this process's own.
      const sql = yield* Effect.serviceOption(SqlClient.SqlClient)
      const receipts = Option.isSome(sql) ? yield* makeReadReceiptStore(sql.value) : undefined
      const ledger = makeReadLedger(receipts === undefined ? { readAt: fileChanged.enabled } : { readAt: fileChanged.enabled, store: receipts })
      const changed = fileChanged.enabled ? yield* makeFileChanged(fileChanged, ledger) : undefined
      const files = yield* fsContributions({ resolve, ledger, limits })
      const reveal = yield* revealFile({ resolve, localParticipant: options.localParticipant })
      const shell = yield* shellContributions({ resolve, limits, shell: options.shell })
      const sandbox: ResolvedSandbox = resolveSandbox(options.sandbox)
      const sandboxed = yield* sandboxContributions({ resolve, sandbox })
      // This process's environment is the fallback: a shared server replaces it per thread with the attached terminal's.
      const environment = contribute(shellEnvironment).impl({
        name: 'process-environment',
        strength: 'default',
        run: () =>
          Effect.gen(function* () {
            const env = yield* (yield* Host).env
            return { env: Object.fromEntries(Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]]))) }
          }),
      })
      // A kernel the shared server booted reads its sessions: the terminal a thread is bound to answers instead of this
      // process's environment. Every other kernel (a one-shot command, the dev app, a test) has no shared server, so the
      // process environment is the only answer and nothing is added.
      const sessions = yield* Effect.serviceOption(SharedServerEnvironment)
      const context = options.turnContext === undefined ? [] : [yield* contextEnv(options.turnContext)]
      return [
        root,
        reads,
        ...context,
        ...files,
        reveal,
        ...shell,
        ...sandboxed,
        environment,
        ...(Option.isSome(sessions) ? [sharedServerEnvironment(sessions.value)] : []),
        ...(changed?.contributions ?? []),
        // How the timeline draws these tools' rows: this plugin's own, as any plugin contributes its tools'.
        contributeUi({
          plugin: 'tools-core',
          entries: [
            ...toolViews,
            ...toolBodies,
            folderAsk,
            approvalModePanel,
            filesPanel,
            filesOpenCommand,
            filesGoToFileCommand,
            filesPathOpener,
            filesMentionSource,
            filesPaletteScope,
            revealPageCommand,
          ],
        }),
      ]
    }),
  })
