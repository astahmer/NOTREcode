import { contributeEach } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { Context, Effect, FileSystem, Layer, Option, Path, Ref, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { cloneOperations } from './clone-contracts.ts'
import { cloneContributions } from './clone.ts'
import { workspaceOperations } from './contracts.ts'
import { vcsOperations } from './vcs-contracts.ts'
import { vcsSourceOperations } from './vcs-source-contracts.ts'
import { makeGit } from './git.ts'
import { gitGuardContributions } from './git-guard.ts'
import { localMainGuardContributions } from './local-main-guard.ts'
import { tscMemoryGuardContributions } from './tsc-memory-guard.ts'
import { endlessReadGuardContributions } from './endless-read-guard.ts'
import { liveStoreGuardContributions } from './live-store-guard.ts'
import { type AutoLandingNotice, landingContributions } from './landing.ts'
import { messageAnchorContributions } from './message-anchor.ts'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { publishAutoLanded } from './notification.ts'
import { makeJj } from './jj.ts'
import { gitLockLeftovers } from './git-lock-leftovers.ts'
import { jjFetchGuard } from './jj-fetch-guard.ts'
import { jjWorkspaceLeftovers } from './jj-leftovers.ts'
import { freeDiskBytes } from '@notrecode/storage/free-disk'
import { landingHere, makePoolKeeper } from './pool-keeper.ts'
import { makePoolStore } from './pool-store.ts'
import { WorkspaceLeftovers } from './leftover-actions.ts'
import { entries as catalogRows } from './exposures.ts'
import { shellTrailerContributions } from './shell-trailers.ts'
import { fileVerdicts, memoryVerdicts } from './landed-verdicts.ts'
import { makeRecipeStore, makeStore, migrationLedger, migrations } from './store.ts'
import { startContributions } from './start.ts'
import {
  changesCard,
  historyTab,
  landCommand,
  missingWorkspaceNotice,
  pullRequestPanel,
  pullRequestsPanel,
  pullRequestsPhonePlace,
  pullRequestsTab,
  repositoryPullRequestPanel,
  revisionChip,
  revisionCodeChip,
  revisionCommitChip,
  threadPrChip,
  folderGit,
  turnLand,
  vcsHistoryPanel,
  workspaceChip,
  workspacesPanel,
} from './ui-metadata.ts'

/** What one `landing.*` change says about an entry: its id, and where it stands. */
const LandingCompletion = Schema.Struct({ id: Schema.String, status: Schema.String })
const decodeLandingCompletion = Schema.decodeUnknownOption(LandingCompletion)

import type { ForgeSetting } from './pull-requests.ts'
import { repositoryPullRequestContributions, repositoryPullRequestExposures } from './repository-pull-requests.ts'
import { pullRequestLedger } from './pull-request-fetch.ts'
import { vcsHistoryContributions } from './vcs-history.ts'
import { folderVcsContributions } from './folder-vcs.ts'
import { makePullRequestPublisher } from './pull-requests.ts'
import { type AutoWorkspace, workspaceContributions } from './workspaces.ts'

export interface WorkspaceOptions {
  /** Revision a new workspace branches from unless `workspaces.create` names one. Default `main`. */
  readonly base?: string
  /**
   * Provision a workspace when `threads.create` creates the thread, instead of waiting for `workspaces.create`.
   * Off by default: an installation that wants per-thread isolation passes the project root here.
   */
  readonly autoWorkspace?: AutoWorkspace | undefined
  /** A new workspace is refused while its disk has less than this many GB free; 0 never refuses. Default 6. */
  readonly minFreeGb?: number | undefined
  /** Reads the free bytes of the disk that holds a folder; a test answers its own. */
  readonly freeBytes?: ((directory: string) => Effect.Effect<number, unknown>) | undefined
  /** Spare workspaces kept made ahead, by project folder. Absent or 0 keeps none. */
  readonly pool?: Readonly<Record<string, number>> | undefined
  /** Free bytes on the disk that holds a folder; a test names them, because its host may be short of space. */
  readonly freeDiskBytes?: ((folder: string) => Effect.Effect<number, unknown>) | undefined
  /** Parent directory for `thread-<id>` workspace folders. Default `<project>/../<project name>-threads`. */
  readonly workspacesDirectory?: string | undefined
  /**
   * Parent directory for each generation's shell trailer configs, for example under the installation home, so a process
   * that dies without running its finalizers leaves them where its owner's cleanup removes them. Default the host's
   * temporary directory.
   */
  readonly trailerDirectory?: string
  /** The installation home: a file "Save files" copied there no longer keeps its workspace. */
  readonly home?: string | undefined
  /** The installation home and the user's `HOME`: a shell command that removes one of the home's live stores is refused. */
  readonly liveStores?: { readonly home: string; readonly userHome: string } | undefined
  /**
   * Extra environment for the `jj` and `git` child processes, for example `JJ_USER` / `JJ_EMAIL` or `GIT_AUTHOR_NAME`.
   * Merged over the host's.
   */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** The `git` executable and its environment/timeout; defaults to `git` on `PATH` with the `environment` above. */
  readonly git?: {
    readonly command?: string
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly timeoutMs?: number
  }
  /**
   * The VCS graph (`vcs.*`) reads a jj repository through jj. False reads a colocated checkout through git, as a plain
   * git repository is read. Default true; a machine without `jj` reads every repository through git either way.
   */
  readonly vcsJj?: boolean | undefined
  /**
   * Where `vcs.snapshot` exports commits for language servers. Default `$NOTRECODE_HOME/cache/vcs-snapshots`, else
   * `~/.notrecode/cache/vcs-snapshots`; a test passes a scratch folder.
   */
  readonly snapshotDirectory?: string | undefined
  /**
   * The file that keeps which commits main already holds under another id, so the first history read after a restart does
   * not compare them all again. Unset keeps the answers in memory only.
   */
  readonly landedVerdictsFile?: string | undefined
  /** The `jj` executable; `jj` on `PATH` by default. */
  readonly command?: string
  /** Ordinary JJ commands time out after 60 s by default. Workspace checkout waits for JJ to exit. */
  readonly timeoutMs?: number
  /**
   * A recipe setup command still running after this long is killed with its process group. Default 10 min: installing
   * dependencies in a fresh workspace is the slow case, and a shorter default would abandon a working setup.
   */
  readonly setupTimeoutMs?: number
  /** A `projects.clone` still running after this long is killed and its folder removed. Default 30 min: a large repository on a slow link. */
  readonly cloneTimeoutMs?: number
  /**
   * `thread.pullRequest.open` and `thread.pullRequest.list`. Absent keeps publishing off: the operations refuse with the
   * one config command that turns them on. Each forge has its own `secret:ALIAS` reference, resolved server-side and
   * sent to that forge only, never a token, and its own API origin.
   */
  readonly pullRequests?:
    | {
        readonly github?: ForgeSetting | undefined
        readonly gitlab?: ForgeSetting | undefined
        /** The transport; the fetch client by default. */
        readonly http?: HttpClient.HttpClient | undefined
      }
    | undefined
}

/** What a clone runs with: the plugin's own `jj` and `git` executables and environment. */
const cloneDependencies = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly options: Pick<WorkspaceOptions, 'command' | 'environment' | 'git' | 'cloneTimeoutMs'>
}) => ({
  spawner: input.spawner,
  fs: input.fs,
  path: input.path,
  jjCommand: input.options.command ?? 'jj',
  gitCommand: input.options.git?.command ?? 'git',
  environment: Object.assign({}, input.options.environment, input.options.git?.environment),
  timeoutMs: input.options.cloneTimeoutMs ?? 30 * 60_000,
})

/**
 * One workspace per thread (a jj workspace, or a git worktree for a plain git repository), beside the project, with
 * integrate and remove as operations and a `workspace.root`
 * implementation that scopes the file and shell tools to the calling thread's workspace. A project's
 * `.notrecode/workspace.json` recipe provisions each new workspace: untracked files copied from the project, setup
 * commands, and a per-workspace port offset exported as `NOTRECODE_PORT_<NAME>`.
 *
 * Setup needs the `SqlClient` the entry point provides (the workspace records), plus `FileSystem`, `Path` and
 * `ChildProcessSpawner` (all in `NodeServices.layer`). It contributes to `workspace.root`, which `@notrecode/tools-core`
 * defines, so load both in the same kernel.
 */
export const workspacePlugin = (options: WorkspaceOptions = {}) =>
  definePlugin({
    id: 'workspace',
    version: '0.1.0',
    operations: workspaceOperations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      yield* migrate({ plugin: migrationLedger, migrations })
      const jj = yield* makeJj({
        command: options.command ?? 'jj',
        environment: options.environment ?? {},
        timeoutMs: options.timeoutMs ?? 60_000,
      })
      const git = yield* makeGit({
        command: options.git?.command ?? 'git',
        environment: Object.assign({}, options.environment, options.git?.environment),
        timeoutMs: options.git?.timeoutMs ?? options.timeoutMs ?? 60_000,
      })
      const store = makeStore(sql)
      // One set of answers for the History view, Land and the workspace list: each pair of commits is compared once.
      const landedVerdicts = options.landedVerdictsFile === undefined ? memoryVerdicts() : yield* fileVerdicts({ fs, path }, options.landedVerdictsFile)
      const messageAnchors = yield* messageAnchorContributions({ store })
      // The jj config files that tag a commit made in an agent's own shell: one directory per generation, removed with it,
      // and never inside a workspace, where a commit would snapshot it. A machine that cannot make one keeps every other
      // workspace operation: only the trailer is off.
      const trailerParent = options.trailerDirectory
      const trailerConfigs = yield* Effect.acquireRelease(
        (trailerParent === undefined
          ? fs.makeTempDirectory({ prefix: 'notrecode-shell-trailers-' })
          : fs
              .makeDirectory(trailerParent, { recursive: true })
              .pipe(Effect.andThen(fs.makeTempDirectory({ directory: trailerParent, prefix: 'shell-trailers-' })))
        ).pipe(Effect.orElseSucceed(() => undefined)),
        directory => (directory === undefined ? Effect.void : fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore)),
      )
      const pullRequests =
        options.pullRequests === undefined
          ? undefined
          : {
              forges: { github: options.pullRequests.github, gitlab: options.pullRequests.gitlab },
              http: options.pullRequests.http ?? Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient),
            }

      // Auto's landings announce themselves once the queue completes them. The table is what makes an entry Auto's: a
      // landing a person asked for is never in it, and the entry's own id is the key a replay publishes under.
      const autoLandings = yield* Ref.make<ReadonlyMap<string, AutoLandingNotice>>(new Map())
      const announceAutoLanding = (notice: AutoLandingNotice) => Ref.update(autoLandings, table => new Map([...table, [notice.entryId, notice]]))
      const forgetAutoLanding = (entryId: string) =>
        Ref.update(autoLandings, table => {
          const next = new Map(table)
          next.delete(entryId)
          return next
        })
      const announceLanding = (notice: AutoLandingNotice) =>
        publishAutoLanded({
          thread: notice.thread,
          entryId: notice.entryId,
          title: `Landed “${notice.title}” on ${notice.base}`,
          body: `Landed by Auto as integration ${notice.entryId.slice(0, 8)} onto ${notice.base} in ${notice.name}. To take it back: \`jj revert -r '${notice.changeId}' --onto ${notice.base}\` in ${notice.project}. To stop it, turn Auto off for ${notice.name} in Workspaces.`,
        })
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const handle = yield* KernelHandle
          yield* Effect.flatMap(handle.ready, kernel =>
            Effect.gen(function* () {
              if (Option.isNone(yield* Effect.option(kernel.operation('integrations.watch')))) return
              yield* kernel.streamEncoded('integrations.watch', {}).pipe(
                Stream.runForEach(element =>
                  Effect.gen(function* () {
                    const watched = Option.getOrUndefined(decodeLandingCompletion(element))
                    if (watched === undefined) return
                    const notice = (yield* Ref.get(autoLandings)).get(watched.id)
                    if (notice === undefined) return
                    // A line still in the queue is not an outcome: nothing to tell, and nothing to forget yet either.
                    if (watched.status === 'landed') {
                      yield* forgetAutoLanding(watched.id)
                      yield* announceLanding(notice)
                      return
                    }
                    if (watched.status !== 'queued' && watched.status !== 'running') yield* forgetAutoLanding(watched.id)
                  }).pipe(Effect.provideService(Kernel, kernel)),
                ),
                Effect.catchCause(cause => Effect.logWarning('workspace: the auto landing watch stopped', { cause: String(cause) })),
              )
            }),
          )
        }),
      )

      const poolStore = makePoolStore(sql)
      const keeper = yield* makePoolKeeper({ path, store: poolStore, sizes: options.pool ?? {} })
      const { contributions, refillSpares } = workspaceContributions({
        store,
        recipes: makeRecipeStore(sql),
        jj,
        git,
        spawner,
        fs,
        path,
        home: options.home,
        base: options.base ?? 'main',
        workspacesDirectory: options.workspacesDirectory,
        autoWorkspace: options.autoWorkspace,
        setupTimeoutMs: options.setupTimeoutMs ?? 10 * 60_000,
        minFreeGb: options.minFreeGb ?? 6,
        freeBytes: options.freeBytes ?? freeDiskBytes,
        spares: { freeBytes: options.freeDiskBytes ?? freeDiskBytes, store: poolStore, sizeOf: keeper.sizeOf, used: keeper.used, isLanding: landingHere },
        landedVerdicts,
        pullRequests,
      })
      // Only a server makes spare workspaces: a one-shot command would end halfway through one.
      const lifetime = yield* HostLifetime
      if (lifetime.takesRuns === true)
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            const handle = yield* KernelHandle
            yield* Effect.flatMap(handle.ready, kernel =>
              keeper.keep({ refill: refillSpares, stopped: lifetime.handedOver ?? Effect.succeed(false) }).pipe(Effect.provideService(Kernel, kernel)),
            )
          }).pipe(
            Effect.catchCause(cause => Effect.logWarning('workspace pool: spare workspaces are no longer made until the next start', { cause: String(cause) })),
          ),
        )

      return [
        // The harness catalog's workspace, vcs and project rows, next to the plugin that owns them (composition wave 6c):
        // `defaults: true` keeps their `harnessDefault` mark, so `mcp.defaultExposures: false` still drops them.
        whenLoaded(exposeTools({ name: 'workspace-catalog', defaults: true, entries: catalogRows })),
        whenLoaded(exposeTools({ name: 'workspace-repository-pull-requests', defaults: true, entries: repositoryPullRequestExposures })),
        ...contributions,
        ...repositoryPullRequestContributions({
          jj,
          git,
          fs,
          path,
          forges: pullRequests?.forges ?? {},
          http: pullRequests?.http,
        }),
        // The landing board: every project's workspaces, what each needs to land, and a project's Land all.
        ...landingContributions({ store, jj, git, fs, announceAutoLanding, spare: keeper.spare }),
        // A project from a remote: the picker's Clone a repository….
        ...cloneContributions(cloneDependencies({ spawner, fs, path, options })),
        // Where a new thread works: the start bar's options, the remembered choice per project, a thread with its workspace.
        ...startContributions({ sql, jj, git, fs, path, base: options.base ?? 'main' }),
        // A command an agent runs itself gets the environment that makes jj stamp its own commit trailer.
        ...shellTrailerContributions({ store, jj, fs, path, directory: trailerConfigs }),
        // A destructive git command in a colocated checkout is refused before it runs: jj could not undo it.
        ...gitGuardContributions({ fs, path }),
        // Agents land through the queue: a shell command that moves or publishes local main is refused before it runs.
        ...localMainGuardContributions({ fs, path }),
        // TypeScript 7's tsc grows past 15 GB uncapped: a shell command that starts it without GOMEMLIMIT is refused.
        ...tscMemoryGuardContributions,
        // `read -t 8 < /dev/zero` never times out in zsh and crashes it at 1 GiB: an agent waiting that way is refused.
        ...endlessReadGuardContributions,
        // An agent's cleanup once took `~/.notrecode/artifacts` for a cache: removing a live store is refused.
        ...(options.liveStores === undefined ? [] : liveStoreGuardContributions(options.liveStores)),
        // An agent's message carries the revision it was written against, so a file it names opens as it read then.
        ...messageAnchors.map(whenLoaded),
        // Its leftover kinds: contributed only when the leftovers plugin is in the generation too.
        ...jjWorkspaceLeftovers({ jj, fs, path, spawner, home: options.home, pool: poolStore }),
        ...gitLockLeftovers({ jj, fs, path, spawner }),
        // `notre doctor` warns when a fetch in a known repository would drop commits agents still hold.
        jjFetchGuard({ jj, fs }),
        ...WorkspaceLeftovers.detail({ jj, git, fs, path, home: options.home }),
        ...WorkspaceLeftovers.land({ jj }),
        ...WorkspaceLeftovers.abandon({ jj }),
        // The VCS graph: one repository's history and its writes, through git, or jj when the repository is jj's.
        ...vcsHistoryContributions({
          jj,
          git,
          fs,
          path,
          jjBackend: options.vcsJj ?? true,
          snapshotDirectory: options.snapshotDirectory,
          landedVerdicts,
          pullRequests,
          pullRequestLedgerFile: yield* pullRequestLedger,
        }),
        // A thread with no workspace of its own: its project folder's status, commit, push and pull request.
        ...folderVcsContributions({
          jj,
          git,
          fs,
          path,
          jjBackend: options.vcsJj ?? true,
          load: store.get,
          publisher: makePullRequestPublisher({ jj, git, forges: pullRequests?.forges ?? {}, http: pullRequests?.http }),
        }),
        // Its panels, chips and card, added by id: workspace never depends on the layout package.
        contributeUi({
          plugin: 'workspace',
          entries: [
            pullRequestPanel,
            pullRequestsPanel,
            pullRequestsPhonePlace,
            repositoryPullRequestPanel,
            vcsHistoryPanel,
            workspacesPanel,
            pullRequestsTab,
            historyTab,
            workspaceChip,
            turnLand,
            revisionChip,
            revisionCodeChip,
            revisionCommitChip,
            landCommand,
            changesCard,
            threadPrChip,
            folderGit,
            missingWorkspaceNotice,
          ],
        }),
      ]
    }),
  })

/** The VCS graph's own entries: its panel and the timeline's revision chips, every one when no slot is asked. */
const vcsSlotEntries = (input: { readonly entries: ReadonlyArray<unknown>; readonly slot: string | undefined }): ReadonlyArray<unknown> => {
  if (input.slot === undefined) return [...input.entries, pullRequestsPanel, pullRequestsPhonePlace, vcsHistoryPanel, revisionChip, revisionCodeChip]
  return [...input.entries, ...[revisionChip, revisionCodeChip, pullRequestsPhonePlace].filter(item => item.slot === input.slot)]
}

/**
 * The VCS graph alone (`vcs.*` and its panel), for a kernel that needs no thread workspace records (no `SqlClient`):
 * each thread's graph reads the repository of the folder the thread was started in. Same plugin id as the full plugin.
 */
export const vcsGraphPlugin = (
  options: Pick<WorkspaceOptions, 'command' | 'environment' | 'git' | 'timeoutMs' | 'vcsJj' | 'cloneTimeoutMs' | 'snapshotDirectory'> = {},
) =>
  definePlugin({
    id: 'workspace',
    version: '0.1.0',
    operations: [...vcsOperations, ...vcsSourceOperations, ...cloneOperations],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const jj = yield* makeJj({ command: options.command ?? 'jj', environment: options.environment ?? {}, timeoutMs: options.timeoutMs ?? 60_000 })
      const git = yield* makeGit({
        command: options.git?.command ?? 'git',
        environment: Object.assign({}, options.environment, options.git?.environment),
        timeoutMs: options.git?.timeoutMs ?? options.timeoutMs ?? 60_000,
      })
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      return [
        // The harness catalog's workspace, vcs and project rows, next to the plugin that owns them (composition wave 6c):
        // `defaults: true` keeps their `harnessDefault` mark, so `mcp.defaultExposures: false` still drops them.
        whenLoaded(exposeTools({ name: 'workspace-catalog', defaults: true, entries: catalogRows })),
        ...vcsHistoryContributions({
          jj,
          git,
          fs,
          path,
          jjBackend: options.vcsJj ?? true,
          snapshotDirectory: options.snapshotDirectory,
          pullRequestLedgerFile: yield* pullRequestLedger,
        }),
        ...cloneContributions(cloneDependencies({ spawner, fs, path, options })),
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-vcs-graph',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
              Effect.succeed(vcsSlotEntries({ entries, slot: input.slot })),
          }),
        }),
      ]
    }),
  })
