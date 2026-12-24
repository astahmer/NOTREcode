import { Host } from '@notrecode/host'
import { contributeHttpStream } from '@notrecode/runtime-contracts/http-streams'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import {
  approvalModePanel,
  filesGoToFileCommand,
  filesMentionSource,
  filesOpenCommand,
  filesPaletteScope,
  filesPanel,
  filesPathOpener,
  openPathFallback,
  pagePathOpener,
  revealPageCommand,
  filesDownloadCommand,
  downloadPathOpener,
  searchFilesFallback,
} from './ui-metadata.ts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SharedServerEnvironment } from '@notrecode/runtime-contracts/shared-server'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Exit, Option, Record } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  anyPathOperations,
  downloadOperations,
  fsDownloadRoute,
  shellEnvironment,
  shellGuardOperations,
  shellThreadOperations,
  toolOperations,
  workspaceReadRoots,
  workspaceRoot,
} from './contracts.ts'
import { type FileChangedOptions, makeFileChanged, resolveFileChanged } from './file-changed.ts'
import { fsContributions } from './fs-tools.ts'
import { makeGrepChild } from './grep-child.ts'
import { defaultLimits, type ToolLimits } from './limits.ts'
import { makeReadLedger } from './read-ledger.ts'
import { makeReadReceiptStore } from './read-receipts-store.ts'
import { revealFile } from './reveal-file.ts'
import { type ResolvedSandbox, resolveSandbox, type SandboxOptions } from './sandbox-settings.ts'
import { sandboxContributions } from './sandbox.ts'
import { contextEnv } from './context-env.ts'
import { sharedServerEnvironment } from './shared-server-environment.ts'
import { type ShellOptions, shellContributions } from './shell.ts'
import { shellGuardContribution } from './shell-guard.ts'
import { folderAsk, toolBodies, toolViews } from './tool-views.ts'
import { makeResolver, Workspace } from './workspace.ts'

/** The project a thread was started in, read from its record; none when the thread or the threads plugin is not there. */
const threadProject = (thread: string | undefined) =>
  thread === undefined
    ? Effect.succeed(undefined)
    : invoke(threadsGet, { thread }).pipe(
        Effect.exit,
        Effect.map(exit => (Exit.isSuccess(exit) ? (exit.value.project ?? undefined) : undefined)),
      )

export interface ToolsCoreOptions {
  readonly limits?: Partial<ToolLimits>
  readonly shell?: Partial<ShellOptions>
  /** The OS sandbox around `shell.run`. Absent or `mode: off` adds nothing to the call. */
  readonly sandbox?: SandboxOptions
  /** Tell the next step which files it read changed on disk since. Off by default: `enabled` adds the contribution. */
  readonly fileChanged?: FileChangedOptions
  /**
   * Export the calling turn's context (`NOTRE_THREAD_ID`, `NOTRE_RUN_ID`, …) into every `shell.run`, so a nested `notre` call
   * targets the same run and project. Off by default: a kernel that is not the CLI's exports nothing.
   */
  readonly turnContext?: { readonly project: string } | undefined
  /** The installation's own identity: the one caller `fs.reveal` opens a file manager for. Default `{ id: 'local', kind: 'human' }`. */
  readonly localParticipant?: Participant | undefined
  /**
   * Absolute folders reads may reach beyond the workspace root (`~` is the user's home), served as `workspace.readRoots`.
   * Empty by default, keeping reads inside the workspace root.
   */
  readonly readRoots?: ReadonlyArray<string> | undefined
  /**
   * The folder `fs.open`'s `~` starts from, and the root whose hidden folders stay closed. The process's `HOME` by
   * default (a server's own user); a test pins a scratch home so it never looks at the real one.
   */
  readonly home?: string | undefined
  /** How long a `shell.guard` claim holds its slot when its release never comes. */
  readonly shellGuardLeaseMs?: number | undefined
}

/**
 * This process's environment as `shell.environment`: the default a project runtime uses, and the only tool contribution
 * a runtime without a project keeps, so an external CLI agent still has the environment it starts from.
 */
export const processEnvironment = () =>
  contribute(shellEnvironment).impl({
    name: 'process-environment',
    strength: 'default',
    run: () =>
      Effect.gen(function* () {
        const env = yield* (yield* Host).env

        return { env: Record.filter(env, (value): value is string => value !== undefined) }
      }),
  })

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
    operations: [...toolOperations, ...anyPathOperations, ...downloadOperations, ...shellGuardOperations, ...shellThreadOperations],
    setup: Effect.gen(function* () {
      const workspace = yield* Workspace
      const limits = { ...defaultLimits, ...options.limits }
      const resolve = yield* makeResolver
      // A thread started in a folder (`threads.create` with an absolute project, checked there) works in that folder;
      // every other call works in the installation's own root. A folder deleted since makes the tools refuse with a
      // recovery hint, never fall back to another directory. A call that names a thread works in the project the thread's
      // record names: the page's Files panel reads `{ thread }` with the server's own project in its scope (the shared
      // server's token), and showed the installation's checkout for a thread started in another project. A turn's scope
      // already carries its thread's project, so it reads the same folder.
      const root = contribute(workspaceRoot).impl({
        name: 'installation-root',
        strength: 'default',
        run: () =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const recorded = yield* threadProject(invocation.scope.thread)

            const project = recorded !== undefined && recorded.startsWith('/') ? recorded : invocation.scope.project

            return { root: project !== undefined && project.startsWith('/') ? project : workspace.root }
          }),
      })
      const reads = contribute(workspaceReadRoots).impl({
        name: 'configured',
        strength: 'default',
        run: () =>
          Effect.gen(function* () {
            const home = (yield* (yield* Host).env).HOME

            return { roots: expandedRoots(options.readRoots ?? [], home === '' ? undefined : home) }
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
      const home =
        options.home === undefined
          ? Effect.gen(function* () {
              const env = yield* (yield* Host).env

              return env.HOME === undefined || env.HOME === '' ? '/' : env.HOME
            })
          : Effect.succeed(options.home)
      const files = yield* fsContributions({ resolve, ledger, limits, home, grepChild: yield* makeGrepChild() })
      const reveal = yield* revealFile({ resolve, localParticipant: options.localParticipant })
      const guard = yield* shellGuardContribution({ leaseMs: options.shellGuardLeaseMs })
      const sandbox: ResolvedSandbox = resolveSandbox(options.sandbox)
      const shell = yield* shellContributions({ resolve, limits, shell: options.shell, sandboxed: sandbox.mode !== 'off' })
      const sandboxed = yield* sandboxContributions({ resolve, sandbox })
      // This process's environment is the fallback: a shared server replaces it per thread with the attached terminal's.
      const environment = processEnvironment()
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
        guard,
        ...sandboxed,
        environment,
        ...(Option.isSome(sessions) ? [sharedServerEnvironment(sessions.value)] : []),
        ...(changed?.contributions ?? []),
        // A Download link's bytes over plain HTTP, so a browser saves a file of any size the way it saves any other.
        contributeHttpStream({
          plugin: 'tools-core',
          entries: [
            {
              ...fsDownloadRoute,
              operation: 'fs.downloadBytes',
              description: 'One file a Download link names, as bytes; the ticket in the URL is the credential and lives a few minutes.',
              authorization: 'plugin-link',
              query: ['ticket'],
              contentType: { default: 'application/octet-stream' },
              statuses: { FsDownloadExpired: 410, FileNotFound: 404 },
            },
          ],
        }),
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
            pagePathOpener,
            filesDownloadCommand,
            downloadPathOpener,
            filesMentionSource,
            filesPaletteScope,
            // A query nothing matched: search the files for it, or open it when it spells a path.
            searchFilesFallback,
            openPathFallback,
            revealPageCommand,
          ],
        }),
      ]
    }),
  })
