import { contribute, type Contribution, type EachContribution } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { threadsArchiveHolds, threadsGet, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { runsList } from '@notrecode/runs/contracts'
import { orNoFolder, WorkspaceRootMissing, workspaceReadRoots, workspaceRoot } from '@notrecode/tools-core/contracts'
import { Clock, Config, type Duration, Effect, Exit, FileSystem, Match, Option, Path } from 'effect'
import { threadOrProject } from '@notrecode/runtime-contracts/registered-project'
import type { HttpClient } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import { removeFolder } from './folder-removal.ts'
import { freshOrRecorded } from './jj-snapshots.ts'
import {
  GitCommandFailed,
  JjCommandFailed,
  WorkspaceStorageFailure,
  type Revision,
  WorkspaceDiskLow,
  WorkspaceExists,
  WorkspaceHasChanges,
  WorkspaceHasIgnoredFiles,
  WorkspaceInUse,
  WorkspaceIoFailure,
  WorkspaceMissingDirectory,
  WorkspaceNotFound,
  WorkspaceProjectNotFound,
  type WorkspaceSetupFailed,
  type WorkspaceRepo,
  type WorkspaceRepoDiff,
  type WorkspaceRepoPaths,
  type WorkspacePathChange,
  type WorkspaceRepoIntegration,
  type WorkspaceRepoRevision,
  type WorkspaceRepoSnapshot,
  type WorkspaceRepoStatus,
  type WorkspaceStackUnit,
  workspacesBase,
  workspacesBranch,
  workspacesChanges,
  workspacesProjectChanges,
  workspacesCreate,
  workspacesDiff,
  workspacesGet,
  workspacesForgeInspection,
  workspacesIntegrate,
  workspacesList,
  workspacesPaths,
  WorkspaceRecipeInvalid,
  workspacesProject,
  workspacesRecipe,
  workspacesRemove,
  workspacesRepairBase,
  workspacesRevision,
  workspacesSnapshot,
  workspacesStack,
  workspacesStackDrop,
  workspacesStackLand,
  WorkspaceStackUnsupported,
  workspacesStatus,
  type Workspace,
  type WorkspaceCreateError,
  type WorkspaceCreated,
  baseBookmarkName,
  localBaseBookmark,
  workspaceRepos,
} from './contracts.ts'
import { JjBase } from './base.ts'
import { makeKeptRead } from './known-answer.ts'
import { forgetBookmarks } from './bookmark-removal.ts'
import { FolderProcesses } from './folder-processes.ts'
import { workspaceLeftovers } from './leftovers.ts'
import { checkout } from './checkout.ts'
import { type OriginalBytes, repairStackConflict, stackRepairRootEnv } from './conflict-repair.ts'
import type { Git } from './git.ts'
import { Ignored } from './ignored-files.ts'
import type { Jj } from './jj.ts'
import { RemovalLock } from './removal-lock.ts'
import { makePool } from './pool.ts'
import type { PoolStore } from './pool-store.ts'
import { projectValue, resolveProject, type ResolvedProject, type ResolvedRepo } from './project.ts'
import { WorkspaceRecipes, type RecipeDefinition, type RecipeRefusal } from './recipe.ts'
import { runSetupCommands } from './provision.ts'
import { ForgeReads, type ForgeSettings, pullRequestContributions } from './pull-requests.ts'
import type { RecipeStore, WorkspaceStore } from './store.ts'
import { withTrailers } from './trailers.ts'
import type { VcsBackend } from './vcs-backend.ts'
import { gitVcsBackend } from './vcs-git.ts'
import { jjUnpushed, jjVcsBackend } from './vcs-jj.ts'
import { makeLandedCopies } from './landed-copies.ts'
import type { LandedVerdicts } from './landed-verdicts.ts'
import type { VcsFileChange } from './vcs-contracts.ts'
import { JjState } from '@notrecode/runtime-contracts/jj-state'
import { PersonGate, type PersonGateStep } from '@notrecode/runtime-contracts/person-only'
import { TextKit } from '@notrecode/runtime-contracts/text'
/** The reads `registeredProject` makes: the installation's own project and the registered ones. */
const projectReads = { info: 'runtime.info', list: 'projects.list' } as const

/**
 * Which project a `workspaces.create` or `workspaces.recipe` call acts on, and where that answer came from: a refusal
 * names the way out only when the caller did not name the path, because only the caller can point at this machine.
 */
type TargetProject =
  | { readonly source: 'explicit'; readonly project: string }
  | { readonly source: 'thread'; readonly project: string; readonly thread: string }
  | { readonly source: 'default'; readonly project: string }

/**
 * How long the Changes card waits for jj to record the folder before it takes the last recording. The card and the line
 * above the composer give up on it after 5 s and then show nothing; an idle repository answers in about 0.1 s.
 */
const changesWait: Duration.Input = '1 second'

/** A storage error's own one line, for a message that names what could not be read. */
const reasonOfStorage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export interface AutoWorkspace {
  /** Absolute path of the project new threads get a workspace in (a repository, a folder of repositories, or a .code-workspace file). */
  readonly projectRoot?: string
  /** Revision the workspace branches from; defaults to the plugin's `base`. */
  readonly base?: string
  /**
   * Decides per call instead of always: `{}` when `threads.create` runs (the project and installation setting), `{ thread }`
   * before a message is posted to a thread that has no workspace yet (that thread's own setting). Without it every new
   * thread gets one.
   */
  readonly when?: (scope: { readonly thread?: string }) => Effect.Effect<boolean, never, Kernel>
}

export interface WorkspaceDependencies {
  readonly store: WorkspaceStore
  readonly recipes: RecipeStore
  readonly jj: Jj
  readonly git: Git
  /** Provided by the plugin setup, so a setup command spawns without asking the kernel for another service. */
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** The installation home, where "Save files" puts its copies; without it a saved file still keeps its folder. */
  readonly home?: string | undefined
  /** Revision a new workspace branches from unless the caller names one. */
  readonly base: string
  /** Where `thread-<id>` directories go; `undefined` means `<project>/../<project name>-threads`. */
  readonly workspacesDirectory: string | undefined
  /** When set, `threads.create` provisions the thread's workspace; `undefined` keeps creation explicit. */
  readonly autoWorkspace: AutoWorkspace | undefined
  /** A new workspace is refused while its disk has less than this many GB free; 0 never refuses. */
  readonly minFreeGb: number
  readonly freeBytes: (directory: string) => Effect.Effect<number, unknown>
  /** A setup command still running after this long is killed. Default 10 min. */
  readonly setupTimeoutMs: number
  /** The spare workspaces of the projects that keep some. */
  readonly spares: {
    /** Free bytes on the disk that holds a folder. */
    readonly freeBytes: (folder: string) => Effect.Effect<number, unknown>
    readonly store: PoolStore
    /** How many a project keeps; 0 is none. */
    readonly sizeOf: (project: string) => number
    /** A new workspace was made in a project that keeps spares. */
    readonly used: (project: string) => Effect.Effect<void>
    readonly isLanding: Effect.Effect<boolean, { readonly message: string }, Kernel>
  }
  /** The landed-copy answers this installation keeps; without them they last as long as the plugin. */
  readonly landedVerdicts?: LandedVerdicts | undefined
  /** `thread.pullRequest.*`: absent keeps publishing off; each forge's own `secret:ALIAS` and the transport publish through. */
  readonly pullRequests?:
    | {
        readonly forges: ForgeSettings
        readonly http: HttpClient.HttpClient
      }
    | undefined
}

const sanitize = (thread: string): string => {
  const cleaned = thread.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '')
  return cleaned.length > 0 ? cleaned : 'anonymous'
}

type ProvisionError = WorkspaceCreateError | InvokeError

/** A JJ workspace name is also a directory name, so the thread id is reduced to path-safe characters. */
const workspaceName = (thread: string): string => `thread-${sanitize(thread)}`

const missingDirectory = (workspace: Workspace) =>
  new WorkspaceMissingDirectory({
    thread: workspace.thread,
    path: workspace.path,
    hint: 'The recorded folder is gone. `workspaces.remove` with `force: true` removes the workspace, then `workspaces.create` starts a new one.',
  })

/** A git repository that a thread workspace branches: its base is a branch, or a submodule's pinned commit. */
const isGit = (repo: WorkspaceRepo) => repo.vcs === 'git'

/** The name a repository's JJ workspace (or git branch) gets, so `remove` can find it again without another column. */
const repoWorkspaceName = (workspace: Pick<Workspace, 'name' | 'repos'>, repo: WorkspaceRepo) =>
  workspace.repos.length === 0 ? workspace.name : `${workspace.name}-${repo.name}`

const clipPatch = (output: string, maxBytes: number) => {
  // The runners keep the end of an output past their bound: drop the partial file at its head.
  const clipped = output.startsWith('… (')
  const full = clipped ? output.slice(Math.max(0, output.indexOf('\ndiff --git ') + 1)) : output
  if (full.length <= maxBytes) return { patch: full, truncated: clipped }
  // Cut at the last file header that fits, so every file kept is whole.
  const cut = full.lastIndexOf('\ndiff --git ', maxBytes)
  return { patch: cut <= 0 ? '' : full.slice(0, cut), truncated: true }
}

/**
 * Per-thread workspaces as kernel operations, plus the `workspace.root` implementation that points the file and shell
 * tools at the calling thread's workspace. A project spans one repository (the default, unchanged) or several: a folder
 * of repositories, a `.code-workspace` file, or a git repository with submodules. Every JJ and git call runs in the
 * directory it applies to, never in the host's own working directory.
 */
export const workspaceContributions = ({
  store,
  recipes,
  jj,
  git,
  spawner,
  fs,
  path,
  home,
  base,
  workspacesDirectory,
  autoWorkspace,
  minFreeGb,
  freeBytes,
  setupTimeoutMs,
  spares,
  landedVerdicts,
  pullRequests,
}: WorkspaceDependencies) => {
  // The VCS seam: one backend per VCS, chosen per repository. A workspace's lifecycle (create, remove, integrate, stack)
  // stays with its own backend; every read and snapshot below goes through these two objects instead of branching.
  const jjBackend = jjVcsBackend(jj, makeLandedCopies(jj, undefined, landedVerdicts))
  const gitBackend = gitVcsBackend(git)
  const vcsOf = (vcs: WorkspaceRepo['vcs']): VcsBackend => (vcs === 'jj' ? jjBackend : gitBackend)

  const directoryOf = (project: string, name: string, explicit: string | undefined): string => {
    if (explicit !== undefined) return path.resolve(explicit)
    const parent = workspacesDirectory === undefined ? path.join(path.dirname(project), `${path.basename(project)}-threads`) : path.resolve(workspacesDirectory)
    return path.join(parent, name)
  }

  // An unreadable folder is treated as missing: the recovery is the same (`workspaces.remove` with `force: true`).
  const directoryExists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false))

  // A folder that lost its checkout (deleted, then recreated by a tool writing scratch files into it) is as gone as a
  // missing one: every VCS call inside it fails with "no repo here".
  const checkoutExists = (workspace: Workspace) =>
    workspace.vcs === 'multi' ? directoryExists(workspace.path) : directoryExists(path.join(workspace.path, workspace.vcs === 'jj' ? '.jj' : '.git'))

  const requireDirectory = (workspace: Workspace) =>
    Effect.flatMap(checkoutExists(workspace), exists => (exists ? Effect.void : Effect.fail(missingDirectory(workspace))))

  const resolve = (project: string): Effect.Effect<ResolvedProject, WorkspaceProjectNotFound> => resolveProject({ fs, path }, project)

  /**
   * A registered project's own checkout in figures (`workspaces.projectChanges`), kept per folder: git or jj answer behind
   * the page, which gets the last figures or "not known yet" within a second. Read-only on the person's own checkout: jj
   * reads the working copy as last recorded, never snapshots it.
   */
  const projectFigures = makeKeptRead((folder: string) =>
    Effect.gen(function* () {
      const project = yield* resolve(folder)
      // A submodule's work is the superproject's gitlink: counting both would count it twice.
      const repos = project.repos.filter(repo => repo.role !== 'submodule')
      const reads = yield* Effect.forEach(
        repos,
        repo =>
          Effect.all({
            files: vcsOf(repo.vcs).changedFiles({ cwd: repo.project, base: repo.base ?? base }, { ignoreWorkingCopy: true }),
            log: vcsOf(repo.vcs).log({ cwd: repo.project, base: repo.base ?? base }, { ignoreWorkingCopy: true }),
          }),
        { concurrency: 1 },
      )
      // The lines are each revision's own, summed, as a thread's details card counts its workspace.
      const revisions = reads.flatMap(read => read.log.revisions)
      const [only] = repos
      const branch =
        project.kind === 'single' && only !== undefined ? yield* ForgeReads.branch({ jj, git }, { vcs: only.vcs, path: only.project, repos: [] }) : null

      return {
        branch,
        base: only?.base ?? base,
        files: reads.reduce((sum, read) => sum + read.files.length, 0),
        added: revisions.reduce((sum, revision) => sum + (revision.stats?.additions ?? 0), 0),
        removed: revisions.reduce((sum, revision) => sum + (revision.stats?.deletions ?? 0), 0),
      }
    }).pipe(Effect.withSpan('project figures read')),
  )

  /**
   * Which project a call acts on, read on the installation that runs it:
   *
   * 1. the path the caller named, which has to exist here;
   * 2. the project the thread recorded when it was created — an absolute path only, since a relative one is a label;
   * 3. this installation's own workspace root, asked with the thread scope removed so `workspace.root` answers its
   *    installation default instead of the thread workspace the contribution above would return.
   *
   * Nothing comes from the caller's directory: a paired client's paths mean nothing here, and substituting them created
   * workspaces beside a checkout this installation cannot even see.
   */
  const targetProject = (
    thread: string,
    project: string | undefined,
  ): Effect.Effect<TargetProject, WorkspaceProjectNotFound | WorkspaceStorageFailure | InvokeError, Kernel> =>
    Effect.gen(function* () {
      if (project !== undefined) return { project: path.resolve(project), source: 'explicit' }
      const kernel = yield* Kernel
      const recorded = yield* kernel.invoke(threadsGet, { thread }).pipe(
        Effect.map(threadRecord => threadRecord.project),
        // A thread that is not recorded yet (or `preview`, which names no thread) records no project.
        Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)),
        // A storage failure is not "no project recorded": creating a workspace somewhere else would hide it.
        Effect.catchTag('ThreadsStorageFailure', error =>
          Effect.fail(
            new WorkspaceStorageFailure({
              message: `thread ${thread} could not be read for the project it records: ${reasonOfStorage(error)}`,
              hint: 'Check that NOTRECODE_HOME is writable and that `notre doctor` reports no storage problem, then pass `--project <path>` naming the project.',
            }),
          ),
        ),
      )
      if (recorded !== null && path.isAbsolute(recorded)) return { project: recorded, source: 'thread', thread }
      const invocation = yield* CurrentInvocation
      const { thread: _scoped, ...scope } = invocation.scope
      const answer = yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation({ ...invocation, scope }), Effect.exit)
      if (Exit.isSuccess(answer)) return { project: answer.value.root, source: 'default' }
      return yield* Effect.fail(
        new WorkspaceProjectNotFound({
          project: '(none)',
          hint: 'This installation registers no default workspace root. Pass `--project <path>` naming a repository, a folder of repositories or a .code-workspace file on this machine.',
        }),
      )
    })

  /**
   * The project a create or a preview runs in. A path the caller named is reported as it is; one this call worked out is
   * reported with the way out of it, because only the caller can name a project on this machine.
   */
  const targetOf = (target: TargetProject, command: string) =>
    Effect.mapError(resolve(target.project), error =>
      target.source === 'explicit'
        ? error
        : new WorkspaceProjectNotFound({
            project: error.project,
            hint: `${error.hint} Or run \`${command} --project <path>\` naming a project on the machine that runs the call${
              target.source === 'thread'
                ? `, instead of the project thread ${target.thread} records`
                : ', instead of this installation’s default workspace root'
            }.`,
          }),
    )

  /**
   * Where a thread's automatic workspace starts: the project the thread records when that is an absolute path on this
   * machine, else the installation's own root. Never a relative label, and never the caller's project: a thread started
   * in another repository (or a subagent sub-thread) gets its workspace in that thread's repository.
   */
  const autoWorkspaceProject = (recorded: string | null | undefined): string | undefined =>
    recorded !== null && recorded !== undefined && path.isAbsolute(recorded) ? recorded : autoWorkspace?.projectRoot

  /** A recorded workspace with its member repositories: the single-repo case still pays no extra query. */
  const load = (thread: string): Effect.Effect<Workspace, WorkspaceNotFound | WorkspaceStorageFailure> =>
    Effect.gen(function* () {
      const workspace = yield* store.get(thread)

      if (workspace.vcs !== 'multi') return workspace
      return { ...workspace, repos: yield* store.repos(thread) }
    })

  /**
   * The one repository a stack runs on: stacking several threads on one scratch bookmark needs a single-repo jj project
   * whose base is a local bookmark. Anything else is refused with the way out (one entry at a time).
   */
  const stackRepo = (workspace: Workspace): Effect.Effect<WorkspaceRepo, WorkspaceStackUnsupported> =>
    Effect.gen(function* () {
      const [repo] = workspaceRepos(workspace)
      const unsupported = (reason: string) =>
        new WorkspaceStackUnsupported({
          thread: workspace.thread,
          reason,
          hint: 'Land this queue one entry at a time (`integration-queue.batchSize: 1`): a batch stacks one jj repository onto its base bookmark.',
        })
      if (workspace.repos.length > 0 || repo === undefined) return yield* Effect.fail(unsupported(`${workspace.project} is a multi-repo project`))
      if (repo.vcs !== 'jj') return yield* Effect.fail(unsupported(`${repo.project} is a git repository, whose branch has no scratch bookmark`))

      return repo
    })

  /** The forge read of one workspace: its GitHub origin, current bookmark and empty working copy. */
  const inspectForge = ForgeReads.inspection({
    load,
    requireDirectory,
    jj,
    git,
  })

  /**
   * The workspace's own revisions above its base in log order (newest first), for one repository: `all` of them, and those
   * left to land, without the ones the base already holds under a new commit id. `behind`: how many the base gained since.
   */
  const workOf = (
    repo: WorkspaceRepo,
    options: {
      readonly ignoreWorkingCopy?: boolean
      /** Past this wait for a fresh recording, the revisions as jj last recorded them, with `late`. Git records nothing first. */
      readonly freshWithin?: Duration.Input
    } = {},
  ): Effect.Effect<
    { readonly all: ReadonlyArray<Revision>; readonly toLand: ReadonlyArray<Revision>; readonly behind: number; readonly late: boolean },
    JjCommandFailed | GitCommandFailed
  > =>
    Effect.gen(function* () {
      const backend = vcsOf(repo.vcs)
      const where = { cwd: repo.path, base: repo.base }
      const asked = backend.log(where, { ignoreWorkingCopy: options.ignoreWorkingCopy === true })
      const {
        answer: { revisions, behind },
        late,
      } =
        options.freshWithin === undefined || isGit(repo)
          ? { answer: yield* asked, late: false }
          : yield* freshOrRecorded({ within: options.freshWithin, fresh: asked, recorded: backend.log(where, { ignoreWorkingCopy: true }) })
      const landed = yield* backend.landedCopies(where, revisions)

      return { all: revisions, toLand: revisions.filter(revision => !landed.has(revision.changeId)), behind, late }
    })

  const revisionsOf = (repo: WorkspaceRepo, options: { readonly ignoreWorkingCopy?: boolean } = {}) => Effect.map(workOf(repo, options), work => work.toLand)

  /** The answer's `behind` over its repositories; left out while the base holds nothing new. */
  const behindOf = (counts: ReadonlyArray<number>): { readonly behind?: number } => {
    const behind = counts.reduce((sum, count) => sum + count, 0)
    return behind === 0 ? {} : { behind }
  }

  /** The operation heads of a jj repository; none for a git one, which is then always read in full. */
  const operationHead = (repo: WorkspaceRepo) =>
    isGit(repo)
      ? Effect.succeed(Option.none<string>())
      : JjState.operationHeads(repo.path).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))

  /**
   * The Changes card's file count and branch per thread, each kept under what it depends on. The context column asks every
   * 30 s and after every tool call.
   *
   * The files are counted from the fork point to the thread's own `@`. Its revisions above the base name both, and every
   * ask reads those anyway, recording the folder first: the thread's next edit gives `@` a new commit id, while the work
   * of the other workspaces changes nothing here. The branch is a bookmark, which moves without any of these revisions, so
   * it counts only while the whole repository stands still (`operationHead`).
   */
  const keptFiles = new Map<string, { readonly key: string; readonly files: number }>()
  const keptBranch = new Map<string, { readonly key: string; readonly branch: string | null }>()
  /** When each thread's folder last answered fresh (epoch ms): how old an answer from the last recording can be. */
  const freshAt = new Map<string, number>()

  /** What a repository changed against its base, working copy and untracked files included, as VS Code's Changes list reads it. */
  const changedFiles = (
    repo: WorkspaceRepo,
    options: { readonly ignoreWorkingCopy?: boolean; readonly at?: string | undefined } = {},
  ): Effect.Effect<ReadonlyArray<VcsFileChange>, JjCommandFailed | GitCommandFailed> =>
    vcsOf(repo.vcs).changedFiles({ cwd: repo.path, base: repo.base }, { ignoreWorkingCopy: options.ignoreWorkingCopy === true, at: options.at })

  /**
   * The same change, exactly as the VCS names it: a rename keeps both endpoints, so a claim check compares the old file
   * a task removed and the new one it wrote (G10 of plans/work/swarm.md). A display list would show `{old => new}` as
   * one path and let a task remove a file outside its claim.
   */
  const exactChangedFiles = (repo: WorkspaceRepo, from: string): Effect.Effect<ReadonlyArray<WorkspacePathChange>, JjCommandFailed | GitCommandFailed> =>
    vcsOf(repo.vcs).exactChangedFiles({ cwd: repo.path }, from)

  /** A git worktree's edits before their first commit, counted as the one revision jj would hold them in. */
  const uncommittedEdits: Revision = { changeId: 'uncommitted', commitId: '', description: 'edits no commit holds yet', conflicted: false, empty: false }

  /**
   * The workspace's own non-empty revisions above its base, working-copy edits included, for every repository, unless their
   * content already reached the base; a jj revision a remote bookmark reaches is pushed, not pending. `ignoreWorkingCopy`
   * reads the working copy as its last command recorded it, skipping the snapshot: what a count that nobody deletes on takes.
   */
  const pendingRevisions = (
    workspace: Workspace,
    options: { readonly ignoreWorkingCopy?: boolean } = {},
  ): Effect.Effect<ReadonlyArray<{ readonly repo: WorkspaceRepo; readonly revisions: ReadonlyArray<Revision> }>, JjCommandFailed | GitCommandFailed> =>
    Effect.forEach(
      // A submodule's commits are recorded by the superproject's gitlink, so the superproject is what holds unintegrated
      // work; counting the submodule too would refuse a removal the integration already covered.
      workspaceRepos(workspace).filter(repo => repo.role !== 'submodule'),
      repo =>
        Effect.gen(function* () {
          const committed = (yield* revisionsOf(repo, options)).filter(revision => !revision.empty)
          // jj records edits in `@`; git records nothing until a commit, and a removal deletes the worktree by force.
          const unlanded = isGit(repo) && (yield* git.dirty(repo.path)) ? [uncommittedEdits, ...committed] : committed
          const revisions = isGit(repo) ? unlanded : yield* jjUnpushed(jj, { cwd: repo.path, revisions: unlanded })
          if (revisions.length === 0) return { repo, revisions }
          // The land queue rewrites what it lands: content already in the base is landed work under new commit ids.
          const landed = yield* vcsOf(repo.vcs).reachedBase({ cwd: repo.path, base: repo.base }, { ignoreWorkingCopy: true })

          return { repo, revisions: landed ? [] : revisions }
        }),
      { concurrency: 1 },
    )

  /** The folder a thread's tools run in; undefined when it has none. */
  const folderOfThread = (thread: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation

      return yield* kernel.invoke(workspaceRoot, {}).pipe(
        withInvocation({ ...invocation, scope: { ...invocation.scope, thread } }),
        Effect.map((found): string | undefined => found.root),
        Effect.orElseSucceed(() => undefined),
        orNoFolder(() => Effect.undefined),
      )
    })

  /**
   * Who still works in a workspace: the thread's runs that are queued, running or waiting on an approval (a runs plugin
   * that is not loaded answers none), other jj workspaces whose `@` is one of its revisions above the base or builds on
   * them, and processes that work in it or hold a file open there. Removing it under any of them deletes the folder it works in.
   */
  const holdersOf = (workspace: Workspace) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const runs = yield* kernel
        .invoke(runsList, { states: ['queued', 'running', 'waitingApproval'], threadId: workspace.thread, limit: 20 })
        .pipe(Effect.orElseSucceed(() => []))
      const others = yield* Effect.forEach(
        workspaceRepos(workspace).filter(repo => repo.role !== 'submodule' && !isGit(repo)),
        repo =>
          JjBase.readThrough(jj, { cwd: repo.path, base: repo.base }, base =>
            jj
              .text(['log', '--no-graph', '-r', `working_copies() & descendants(roots((${base})..@)) ~ @`, '-T', 'working_copies ++ "\\n"'], {
                cwd: repo.path,
                ignoreWorkingCopy: true,
              })
              .pipe(
                Effect.map(text =>
                  text
                    .split(/\s+/u)
                    .filter(name => name.length > 0)
                    .map(name => `${repo.name}: jj workspace ${name}`),
                ),
              ),
          ),
        { concurrency: 1 },
      )

      const processes = yield* FolderProcesses.workingIn({ fs, spawner }, workspace.path)
      // A thread without a workspace of its own can work in this one: a side chat, a subagent that shares its folder.
      const working = yield* kernel.invoke(runsList, { states: ['queued', 'running', 'waitingApproval'], limit: 1000 }).pipe(Effect.orElseSucceed(() => []))
      const guests = yield* Effect.filter(working, run => {
        const thread = run.threadId
        return thread === null || thread === workspace.thread ? Effect.succeed(false) : Effect.map(folderOfThread(thread), folder => folder === workspace.path)
      })

      return [
        ...runs.map(run => `run ${run.runId} (${run.state})`),
        ...guests.map(run => `run ${run.runId} (${run.state}) of thread ${run.threadId}, which works in this folder`),
        ...others.flat(),
        ...processes,
      ]
    })

  const ioFailure = (target: string) => (error: { readonly message: string }) =>
    new WorkspaceIoFailure({
      path: target,
      message: error.message,
      hint: 'Check that the parent folder is writable and that no process holds a file open inside the workspace.',
    })

  /** Why provisioning failed, in one readable clause; the failing operation's error keeps the recovery hint. */
  const reasonOf = (error: ProvisionError): string =>
    Match.value(error).pipe(
      Match.tag('WorkspaceExists', exists => `the thread already has a workspace at ${exists.path}`),
      Match.tag('WorkspaceProjectNotFound', missing => `${missing.project} is not a repository, a folder of repositories, or a .code-workspace file`),
      Match.tag('WorkspaceStorageFailure', 'WorkspaceDiskLow', failed => failed.message),
      Match.tag('WorkspaceIoFailure', io => `${io.path}: ${io.message}`),
      Match.tag('JjCommandFailed', 'GitCommandFailed', failed => `${failed.command} failed (exit ${failed.exitCode}): ${failed.stderr.trim()}`),
      Match.tag('WorkspaceRecipeInvalid', recipe => `${recipe.file ?? 'the recipe'}: ${recipe.problem}`),
      Match.tag(
        'WorkspaceSetupFailed',
        setup =>
          `setup command \`${setup.command}\` exited ${setup.exitCode}${setup.output.trim() === '' ? '' : `: ${setup.output.trim().split('\n').slice(-3).join(' | ')}`}`,
      ),
      Match.orElse(other => other._tag),
    )

  const hintOf = (error: ProvisionError): string =>
    'hint' in error && error.hint !== undefined
      ? error.hint
      : 'Inspect the repository with `jj workspace list` or `git worktree list`, then call workspaces.create for the thread.'

  /**
   * Tracked paths as one repository sees them, so a copy glob never overwrites a versioned file. A listing the VCS output
   * bound cut short is refused before the set is built: a path missing from the dropped head or tail would read as
   * untracked, and the recipe would copy the project's version over it.
   */
  const trackedFiles = (repo: ResolvedRepo) => vcsOf(repo.vcs).trackedFiles({ project: repo.project })

  interface RepoCopyPlan {
    readonly repo: ResolvedRepo
    /** Repository root the globs resolve against; `undefined` when the repository is not checked out yet. */
    readonly root: string | undefined
    readonly files: ReadonlyArray<string>
    readonly withheld: ReadonlyArray<string>
  }

  interface RecipePlan {
    readonly definition: RecipeDefinition
    readonly source: string | undefined
    readonly slot: number
    readonly copies: ReadonlyArray<RepoCopyPlan>
    /** Display paths: a multi-repo project prefixes each copied file with its repository name. */
    readonly files: ReadonlyArray<string>
    /** Display paths of the matches a secret deny-list kept out, same prefixing as `files`. */
    readonly withheld: ReadonlyArray<string>
    /**
     * What the project's trust verdict held back, present only in a project the runtime does not trust. The caller
     * reports it in the create output: a log line is not where a person or an agent looks after a call.
     */
    readonly refusal: RecipeRefusal | undefined
  }

  /** Slots that creates in flight hold before their recipe rows record them: two creates at once never pick the same one. */
  const reservedSlots = new Map<string, Set<number>>()
  const reserveSlot = (project: string, used: ReadonlyArray<number>) => {
    const held = reservedSlots.get(project) ?? new Set<number>()
    const slot = WorkspaceRecipes.nextSlot([...used, ...held])
    reservedSlots.set(project, held.add(slot))
    return slot
  }
  const releaseSlot = (project: string, slot: number) => {
    const held = reservedSlots.get(project)
    if (held === undefined) return
    held.delete(slot)
    if (held.size === 0) reservedSlots.delete(project)
  }

  /**
   * What creating a workspace will provision: the project's recipe, the lowest free slot, and the untracked files its
   * copy globs match in each member repository. Shared by `workspaces.create` and `workspaces.recipe`, so a preview and
   * the real run agree.
   */
  const planRecipe = (
    project: ResolvedProject,
    slotFor: (used: ReadonlyArray<number>) => number = WorkspaceRecipes.nextSlot,
  ): Effect.Effect<RecipePlan, WorkspaceRecipeInvalid | WorkspaceIoFailure | WorkspaceStorageFailure | JjCommandFailed | GitCommandFailed, Kernel> =>
    Effect.gen(function* () {
      const loaded = yield* WorkspaceRecipes.load({ fs, path, project: project.root })
      const multi = project.kind === 'multi'
      // With nothing to copy there is no reason to spawn VCS commands: a plain create stays as fast as before.
      const copies: ReadonlyArray<RepoCopyPlan> =
        loaded.definition.copy.length === 0
          ? project.repos.map(repo => ({ repo, root: undefined, files: [], withheld: [] }))
          : yield* Effect.forEach(
              project.repos,
              repo =>
                Effect.gen(function* () {
                  if (!(yield* directoryExists(repo.project))) return { repo, root: undefined, files: [], withheld: [] } satisfies RepoCopyPlan
                  const { root, tracked } = yield* trackedFiles(repo)
                  const matched = yield* WorkspaceRecipes.matchCopy({
                    fs,
                    path,
                    project: root,
                    patterns: loaded.definition.copy,
                    tracked,
                    allowSecrets: loaded.definition.allowSecrets,
                  })

                  return { repo, root, files: matched.files, withheld: matched.withheld } satisfies RepoCopyPlan
                }),
              { concurrency: 1 },
            )

      const display = (file: string, copy: RepoCopyPlan) => (multi ? `${copy.repo.name}/${file}` : file)
      const files = copies.flatMap(copy => copy.files.map(file => display(file, copy)))
      const withheld = copies.flatMap(copy => copy.withheld.map(file => display(file, copy)))
      // Picked last, once nothing else can fail: a create's `slotFor` reserves the slot it answers.
      const slot = slotFor(yield* recipes.usedSlots(project.root))

      return { definition: loaded.definition, source: loaded.source, slot, copies, files, withheld, refusal: loaded.refusal }
    })

  /** A repository's worktree path inside the thread workspace root. */
  const repoDirectory = (root: string, repo: ResolvedRepo): string =>
    repo.from === undefined || repo.relative === undefined ? path.join(root, repo.name) : path.join(root, repo.from, repo.relative)

  interface PlannedRepo {
    readonly repo: ResolvedRepo
    readonly directory: string
    /** The revision this repository starts from: the requested base, or a submodule's pinned commit. */
    readonly base: string
    /** A submodule's superproject, once it is created. */
    readonly from: string | undefined
  }

  /** The repositories a workspace will branch and where each one goes, submodules' pinned commits resolved. */
  const planRepos = (
    project: ResolvedProject,
    root: string,
    requestedBase: string,
  ): Effect.Effect<ReadonlyArray<PlannedRepo>, GitCommandFailed | JjCommandFailed> =>
    Effect.gen(function* () {
      const byName = new Map(project.repos.map(repo => [repo.name, repo]))
      return yield* Effect.forEach(
        project.repos,
        repo =>
          Effect.gen(function* () {
            const directory = project.kind === 'multi' ? repoDirectory(root, repo) : root
            if (repo.role !== 'submodule' || repo.from === undefined || repo.relative === undefined) {
              return { repo, directory, base: requestedBase, from: undefined } satisfies PlannedRepo
            }
            const superproject = byName.get(repo.from)
            const pinned =
              superproject === undefined
                ? null
                : yield* git.pinnedCommit({ project: superproject.project, path: repo.relative }).pipe(Effect.orElseSucceed(() => null))

            return { repo, directory, base: pinned ?? requestedBase, from: repo.from } satisfies PlannedRepo
          }),
        { concurrency: 1 },
      )
    })

  const discardCheckouts = (workspace: Pick<Workspace, 'name' | 'path' | 'repos'>, created: ReadonlyArray<WorkspaceRepo>) =>
    Effect.gen(function* () {
      for (const repo of created.toReversed()) {
        if (repo.role === 'submodule') continue
        if (isGit(repo)) {
          yield* git.worktreeRemove({ project: repo.project, path: repo.path }).pipe(Effect.ignore)
          yield* git.branchDelete({ project: repo.project, branch: workspace.name }).pipe(Effect.ignore)
        } else {
          yield* jj.text(['workspace', 'forget', repoWorkspaceName(workspace, repo)], { cwd: repo.project, ignoreWorkingCopy: true }).pipe(Effect.ignore)
        }
      }
      yield* removeFolder({ fs, spawner }, workspace.path).pipe(Effect.ignore)
    })

  const discard = (workspace: Workspace, created: ReadonlyArray<WorkspaceRepo>): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* discardCheckouts(workspace, created)
      yield* store.remove(workspace.thread).pipe(Effect.ignore)
      yield* recipes.remove(workspace.thread).pipe(Effect.ignore)
    })

  /** Copies the recipe's untracked files into each repository, exports the ports and runs setup in the workspace root. */
  const setUp = (
    workspace: Pick<Workspace, 'thread' | 'path' | 'repos'>,
    plan: RecipePlan,
    options: { readonly background: boolean },
  ): Effect.Effect<void, WorkspaceIoFailure | WorkspaceSetupFailed> =>
    Effect.gen(function* () {
      const environment = WorkspaceRecipes.environment({
        definition: plan.definition,
        slot: plan.slot,
        workspacePath: workspace.path,
        thread: workspace.thread,
      })
      yield* Effect.forEach(
        plan.copies,
        copy =>
          Effect.gen(function* () {
            if (copy.root === undefined || copy.files.length === 0) return
            const target = workspace.repos.find(repo => repo.name === copy.repo.name)?.path ?? workspace.path
            yield* WorkspaceRecipes.copyInto({ fs, path, project: copy.root, workspacePath: target, files: copy.files })
          }),
        { concurrency: 1, discard: true },
      )
      yield* runSetupCommands({
        spawner,
        thread: workspace.thread,
        commands: plan.definition.setup,
        cwd: workspace.path,
        environment,
        timeoutMs: setupTimeoutMs,
        background: options.background,
      })
    })

  /**
   * Everything after the worktrees exist: set the workspace up, unless it was before this thread got it, then record the
   * slot. A failure at any step discards the workspace, so the caller either gets a ready workspace or an error with
   * nothing left behind.
   */
  const provision = (
    workspace: Workspace,
    plan: RecipePlan,
    created: ReadonlyArray<WorkspaceRepo>,
    isSetUp: boolean,
  ): Effect.Effect<Workspace, ProvisionError> =>
    Effect.gen(function* () {
      if (!isSetUp) yield* setUp(workspace, plan, { background: false })
      yield* recipes.insert({
        thread: workspace.thread,
        project: workspace.project,
        slot: plan.slot,
        definition: plan.definition,
        files: plan.files,
        withheld: plan.withheld,
        createdAt: yield* Clock.currentTimeMillis,
      })

      return { ...workspace, slot: plan.slot, definition: plan.definition, files: plan.files }
    }).pipe(Effect.tapError(() => discard(workspace, created)))

  /**
   * A repository can already hold a JJ workspace named for a thread that has no record: a creation interrupted before
   * its record landed. A stray with no changes is forgotten and its folder removed so the create can run; one holding
   * work, or ignored files no commit carries, is refused with the folder named, and nothing in it is deleted.
   */
  const clearStrayWorkspaces = (thread: string, planned: ReadonlyArray<PlannedRepo>, multi: boolean): Effect.Effect<void, WorkspaceCreateError> =>
    Effect.gen(function* () {
      for (const { repo } of planned) {
        if (repo.vcs === 'git') continue
        const name = multi ? `${workspaceName(thread)}-${repo.name}` : workspaceName(thread)
        const listed = yield* jj.text(['workspace', 'list', '-T', 'name ++ "\\t" ++ root ++ "\\n"'], {
          cwd: repo.project,
          ignoreWorkingCopy: true,
        })
        const strayRoot = listed
          .split('\n')
          .map(line => line.split('\t'))
          .find(([workspace]) => workspace === name)?.[1]
        if (strayRoot === undefined || strayRoot === '') continue
        const present = yield* directoryExists(strayRoot)
        if (present) {
          // Snapshot the stray working copy so its edits count as changes instead of staying invisible untracked files.
          yield* jj.text(['status'], { cwd: strayRoot }).pipe(Effect.ignore)
        }
        const changed = yield* jj.text(['log', '--no-graph', '-r', `"${name}"@ ~ empty()`, '-T', 'change_id'], {
          cwd: repo.project,
          ignoreWorkingCopy: true,
        })
        const emptiness = yield* jj.text(['log', '--no-graph', '-r', `"${name}"@`, '-T', 'if(empty, "empty", "content")'], {
          cwd: repo.project,
          ignoreWorkingCopy: true,
        })
        if (changed.trim() !== '' || emptiness.trim() !== 'empty')
          return yield* new WorkspaceExists({
            thread,
            path: strayRoot,
            hint: `A JJ workspace named ${name} already exists at ${strayRoot} and holds changes. Inspect it with \`jj status\` in that folder, integrate or remove its work, then remove it with \`jj workspace forget ${name}\` and delete the folder before creating the workspace again.`,
          })
        const loss = present ? Ignored.loss(strayRoot, yield* Ignored.inFolder({ fs, path, jj }, strayRoot)) : null
        if (loss !== null)
          return yield* new WorkspaceExists({
            thread,
            path: strayRoot,
            hint: `A JJ workspace named ${name} was left at ${strayRoot}, and creating it again would delete that folder. ${loss.reason} Move what you need out of it, then remove it with \`jj workspace forget ${name}\` and delete the folder before creating the workspace again.`,
          })
        yield* jj.text(['workspace', 'forget', name], { cwd: repo.project, ignoreWorkingCopy: true })
        yield* removeFolder({ fs, spawner }, strayRoot).pipe(Effect.mapError(ioFailure(strayRoot)))
      }
    })

  /**
   * Every way a thread gets a workspace ends in `workspaces.create`: a person's, an agent's, the automatic one and an
   * isolated subagent's. A disk nobody can measure refuses nothing: unknown is not full.
   */
  const requireFreeDisk = (root: string): Effect.Effect<void, WorkspaceDiskLow> =>
    Effect.gen(function* () {
      if (minFreeGb === 0) return
      let folder = path.dirname(root)
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- walks up to the first folder that exists
      while (!(yield* directoryExists(folder)) && path.dirname(folder) !== folder) folder = path.dirname(folder)
      const free = yield* Effect.option(freeBytes(folder))
      const needed = minFreeGb * 1e9
      if (Option.isNone(free) || free.value >= needed) return
      // Rounded down, so a disk just under the limit never reads as having enough.
      const gigabytes = (Math.floor(free.value / 1e7) / 100).toFixed(2)
      return yield* new WorkspaceDiskLow({
        path: root,
        freeBytes: free.value,
        neededBytes: needed,
        message: `no workspace was made: the disk has ${gigabytes} GB free and a new one needs ${minFreeGb} GB free`,
        hint: 'See what can go with `notre leftovers list`, remove it with `notre leftovers remove`, then retry. `notre config set workspace.minFreeGb <GB>` changes the limit.',
      })
    })

  /** Creates every worktree of a project: JJ workspaces and git worktrees on the thread's branch, submodules nested. */
  const createRepos = (
    thread: string,
    root: string,
    planned: ReadonlyArray<PlannedRepo>,
    { multi, head }: { readonly multi: boolean; readonly head: string | undefined },
  ) => {
    const created: Array<WorkspaceRepo> = []
    const branch = workspaceName(thread)
    const cleanup = () => discardCheckouts({ name: branch, path: root, repos: multi ? created : [] }, created)
    return Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(root), { recursive: true }).pipe(Effect.mapError(ioFailure(root)))
      // Only a directory reserved by this attempt may be removed on failure.
      yield* fs.makeDirectory(root).pipe(Effect.mapError(ioFailure(root)))
      yield* Effect.forEach(
        planned,
        plannedRepo =>
          Effect.gen(function* () {
            const { repo, directory, base: requested } = plannedRepo
            let from = requested
            if (repo.vcs === 'git') {
              if (repo.role === 'submodule') {
                const superproject = planned.find(candidate => candidate.repo.name === plannedRepo.from)
                if (superproject === undefined) return
                yield* git.submoduleUpdate(superproject.directory)
                yield* git.checkoutBranch({ cwd: directory, branch: workspaceName(thread) })
              } else {
                yield* git.worktreeAdd({ project: repo.project, path: directory, branch: workspaceName(thread), base: head ?? from })
              }
            } else {
              const name = multi ? `${branch}-${repo.name}` : branch
              const resolved = yield* JjBase.resolve(jj, { project: repo.project, requested, pluginBase: base })
              from = resolved.base
              // JJ can publish the name before it finishes writing the tree.
              yield* checkout({ jj, spawner, project: repo.project, directory, name, revision: head ?? resolved.revision }).pipe(
                Effect.interruptible,
                Effect.onError(() =>
                  Effect.gen(function* () {
                    const read = { cwd: repo.project, ignoreWorkingCopy: true }
                    const registered = yield* jj.text(['workspace', 'root', '--name', name], read)
                    if (registered === (yield* fs.realPath(directory))) yield* jj.text(['workspace', 'forget', name], read)
                  }).pipe(Effect.ignore),
                ),
              )
            }
            created.push({ name: repo.name, project: repo.project, path: directory, vcs: repo.vcs, base: from, role: repo.role })
          }),
        { concurrency: 1 },
      ).pipe(Effect.onError(cleanup))

      return { created, cleanup }
    })
  }

  /** The one jj repository of a project that can keep spare workspaces; any other project has none. */
  const spareRepo = (project: ResolvedProject): ResolvedRepo | undefined => {
    const [repo] = project.repos
    return project.kind === 'single' && repo?.vcs === 'jj' ? repo : undefined
  }

  /** Where a workspace of `project` starts: the base to record, and the full id of the commit it stands on now. */
  const startOf = (project: string, requested: string) =>
    Effect.gen(function* () {
      const inWords = Effect.mapError((error: ProvisionError) => ({ message: reasonOf(error) }))
      const resolved = yield* JjBase.resolve(jj, { project, requested, pluginBase: base }).pipe(inWords)
      const commit = yield* jj.text(['log', '--no-graph', '-r', resolved.revision, '-T', 'commit_id'], { cwd: project, ignoreWorkingCopy: true }).pipe(inWords)
      if (!/^[0-9a-f]{40,}$/u.test(commit)) return yield* Effect.fail({ message: `${resolved.revision} is not one commit in ${project}.` })

      return { base: resolved.base, commit }
    })

  const pool = makePool<Kernel>({
    jj,
    fs,
    path,
    spawner,
    store: spares.store,
    size: project => Effect.succeed(spares.sizeOf(project)),
    base: project => Effect.map(startOf(project, base), start => start.commit),
    directory: project => path.dirname(directoryOf(project, 'spare', undefined)),
    prepare: folder =>
      Effect.gen(function* () {
        const project = yield* resolve(folder.project)
        const plan = yield* planRecipe(project, used => reserveSlot(project.root, used))
        // No recipe row: the thread that gets the folder picks its own slot, and its setup runs again with it.
        yield* setUp({ thread: folder.name, path: folder.path, repos: [] }, plan, { background: true }).pipe(
          Effect.ensuring(Effect.sync(() => releaseSlot(project.root, plan.slot))),
        )
      }).pipe(Effect.mapError(error => ({ message: reasonOf(error) }))),
    freeBytes: target => spares.freeBytes(target).pipe(Effect.mapError(error => ({ message: String(error) }))),
    isLanding: spares.isLanding,
    isThreadFolder: target => store.isThreadFolder(target).pipe(Effect.mapError(error => ({ message: reasonOf(error) }))),
  })

  const refillSpares = Effect.fn('workspace spares refill')(function* (project: string) {
    if (spares.sizeOf(project) > 0) {
      const found = yield* resolve(project).pipe(Effect.mapError(error => ({ message: reasonOf(error) })))
      if (spareRepo(found) === undefined || found.root !== path.resolve(project))
        return yield* Effect.fail({
          message: `Spare workspaces need the root folder of one jj repository, and ${project} is not one. Remove it from the setting workspace.pool, or name the repository's own folder.`,
        })
    }

    return yield* pool.refill(project)
  })

  /** A spare workspace moved to this thread's base and set up for it, in the shape `createRepos` answers; none on any doubt. */
  const fromSpare = Effect.fn('workspace from a spare')(function* (input: {
    readonly thread: string
    readonly project: ResolvedProject
    readonly requested: string
    readonly plan: RecipePlan
  }) {
    const repo = spareRepo(input.project)
    if (repo === undefined || spares.sizeOf(input.project.root) === 0) return Option.none()
    // A base that cannot be resolved is refused by the usual way in, with its own words.
    const start = yield* Effect.option(startOf(repo.project, input.requested))
    if (Option.isNone(start)) return Option.none()
    const taken = yield* pool.take({
      project: input.project.root,
      thread: input.thread,
      revision: start.value.commit,
      prepare: folder =>
        setUp({ thread: input.thread, path: folder.path, repos: [] }, input.plan, { background: false }).pipe(
          Effect.mapError(error => ({ message: reasonOf(error) })),
        ),
    })

    return Option.map(taken, ({ name, path: directory }) => {
      const created: ReadonlyArray<WorkspaceRepo> = [
        { name: repo.name, project: repo.project, path: directory, vcs: repo.vcs, base: start.value.base, role: repo.role },
      ]
      // The next refill clears what this cannot forget: the folder is a thread's by then.
      const settled = pool.settled(name).pipe(Effect.ignore)
      const cleanup = () => discardCheckouts({ name, path: directory, repos: [] }, created).pipe(Effect.andThen(settled))
      return { name, created, cleanup, settled }
    })
  })

  /** Revisions a thread's workspace holds above its base were never landed: auto-archive would hide them. */
  const unlandedHold = whenLoaded(
    contribute(threadsArchiveHolds).finalize({
      name: 'workspace-unlanded',
      map: (output, input) =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread).pipe(
            Effect.map(Option.some),
            Effect.catchTag('WorkspaceNotFound', () => Effect.succeed(Option.none<Workspace>())),
          )
          if (Option.isNone(workspace) || !(yield* directoryExists(workspace.value.path))) return output
          const pending = yield* pendingRevisions(workspace.value)

          const count = pending.reduce((total, entry) => total + entry.revisions.length, 0)
          if (count === 0) return output
          return {
            holds: [
              ...output.holds,
              {
                by: 'workspace',
                reason: `${TextKit.plural({ count: count, one: 'unlanded revision' })} in ${workspace.value.path}`,
                hint: `Land them with \`notre landing enqueue --thread ${input.thread}\`, or drop them with workspaces.remove (force: true), then archive.`,
              },
            ],
          }
        }).pipe(
          Effect.catch(error =>
            Effect.succeed({
              holds: [...output.holds, { by: 'workspace', reason: `the workspace could not be read: ${error._tag}`, hint: 'Check it with workspaces.status.' }],
            }),
          ),
        ),
    }),
  )

  /** Bounded: a unit touching more paths than this is no repair candidate, and its bytes are not read at all. */
  const maxRepairPaths = 64

  /** Whether this installation lets a stack repair its own conflicts: opt-in, off unless it names a trusted checkout. */
  const repairConfigured = Effect.map(Effect.option(Config.String(stackRepairRootEnv)), Option.isSome)

  /**
   * The three versions a three-way merge needs for every path the unit's tip changes, read before the rebase rewrites
   * that revision: the tip's own parent (the merge base), the tip (this unit's side) and the revision it is rebased onto
   * (the other side). A version that cannot be read stays `undefined`, which the repair refuses rather than guesses.
   */
  const conflictSources = (options: { readonly cwd: string; readonly side: string; readonly other: string }) =>
    Effect.gen(function* () {
      const parent = yield* jj
        .text(['log', '--no-graph', '-r', `${options.side}-`, '-T', 'change_id'], { cwd: options.cwd, ignoreWorkingCopy: true })
        .pipe(Effect.option)
      if (Option.isNone(parent)) return new Map<string, OriginalBytes>()
      const mergeBase = parent.value.trim()
      const listed = yield* jj.text(['diff', '--name-only', '--from', mergeBase, '--to', options.side], { cwd: options.cwd }).pipe(Effect.option)
      if (Option.isNone(listed)) return new Map<string, OriginalBytes>()
      const files = listed.value
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
      if (files.length > maxRepairPaths) return new Map<string, OriginalBytes>()
      const at = (revision: string, file: string) =>
        jj.raw(['file', 'show', '-r', revision, file], { cwd: options.cwd }).pipe(Effect.option, Effect.map(Option.getOrUndefined))
      const entries = yield* Effect.forEach(
        files,
        file =>
          Effect.map(
            Effect.all([at(mergeBase, file), at(options.side, file), at(options.other, file)], { concurrency: 1 }),
            ([base, unit, other]) => [file, { base, unit, parent: other }] as const,
          ),
        { concurrency: 1 },
      )

      return new Map(entries)
    })

  /**
   * Tries the opt-in repair for one conflicted unit and says whether it may stack after it. Anything it does not
   * understand keeps the caller's existing behaviour: the unit goes back onto the base and parks with its conflicts. One
   * attempt per unit per stack, and only the shape this slice covers — one nonempty revision with the conflict confined
   * to it — so no earlier revision of the unit is rewritten.
   */
  const attemptStackRepair = (options: {
    readonly thread: string
    readonly project: string
    readonly parent: string
    readonly tip: string
    readonly conflicts: ReadonlyArray<Revision>
    readonly revisions: ReadonlyArray<Revision>
    readonly originals: ReadonlyMap<string, OriginalBytes>
  }): Effect.Effect<boolean, never, Kernel> =>
    Effect.gen(function* () {
      if (!(yield* repairConfigured)) return false
      const nonEmpty = options.revisions.filter(revision => !revision.empty)
      if (nonEmpty.length !== 1 || nonEmpty[0]?.changeId !== options.tip) return false
      // An empty working-copy child inherits the conflict, which `conflicts()` reports too: only the content matters.
      const offending = options.conflicts.filter(conflict => !conflict.empty)
      if (offending.length !== 1 || offending[0]?.changeId !== options.tip) return false
      const parentCommit = yield* jj
        .text(['log', '--no-graph', '-r', options.parent, '-T', 'commit_id'], { cwd: options.project, ignoreWorkingCopy: true })
        .pipe(Effect.option)
      if (Option.isNone(parentCommit)) return false
      const outcome = yield* repairStackConflict(
        { jj, fs, path, spawner },
        {
          thread: options.thread,
          project: options.project,
          parent: options.parent,
          parentCommit: parentCommit.value.trim(),
          tip: options.tip,
          originals: options.originals,
          timeoutMs: setupTimeoutMs,
        },
      )
      if (outcome._tag === 'refused') {
        yield* Effect.logInfo(`the stack repair declined ${options.thread}: ${outcome.reason}`)
        return false
      }
      yield* Effect.logInfo(`the stack repair resolved ${outcome.paths.join(', ')} for ${options.thread}`)

      return true
    })

  /**
   * What a count is of, one line per revision: the commit id of the base and of the revisions above it up to `@`, each
   * marked when a remote bookmark reaches it — `jjUnpushed` leaves out every revision under one, not only the revision a
   * bookmark names, and a push moves neither `@` nor the base. One read per repository, no snapshot, and nothing of
   * another workspace: two workspaces of one repository have one identity each, so a write in one leaves the other's count
   * standing where it was. Asked only of a repository whose operation heads it could read, which a git one has none of.
   */
  const unlandedIdentity = (repo: WorkspaceRepo) =>
    JjBase.readThrough(jj, { cwd: repo.path, base: repo.base }, base =>
      jj.text(['log', '--no-graph', '-r', `(${base}) | ((${base})..@)`, '-T', 'commit_id ++ if(self.contained_in("::remote_bookmarks()"), "+", "") ++ "\n"'], {
        cwd: repo.path,
        ignoreWorkingCopy: true,
      }),
    )

  /**
   * What the leftovers list counts: the revisions above its base, as the repositories recorded them.
   *
   * Two rules keep that listing cheap, because cards-share re-runs it as soon as the last run finished. No read snapshots
   * the working copy (3.5–7.8 s per workspace on the owner's 74 workspaces, 0.07–0.27 s skipped, for the same revisions),
   * and a workspace whose own revisions did not move answers from the last read: the heads are files under
   * `.jj/repo/op_heads`, so a workspace no command touched starts no process. Those heads are the repository's, though,
   * and a write in ANY of its workspaces moves them (2027-01-01: one write recounted all three test workspaces, 18 `jj`
   * processes instead of 3). So a moved head only buys one read of this workspace's own revisions (`unlandedIdentity`,
   * what a count is of: their commit ids, the base's, and which of them a remote bookmark reaches) and answers the kept
   * count when it stands, so a count is never stale past a revision of its own workspace or a push of one.
   * `workspaces.remove` reads the workspace again, snapshot and all, before it deletes.
   */
  const lastUnlanded = new Map<string, { readonly heads: string; readonly identity: string; readonly commits: number }>()
  const unlandedCount = (workspace: Workspace) =>
    Effect.gen(function* () {
      const repos = workspaceRepos(workspace).filter(repo => repo.role !== 'submodule')
      const heads = yield* Effect.forEach(repos, repo => Effect.map(operationHead(repo), head => `${repo.path}:${Option.getOrElse(head, () => '?')}`))
      // A head this cannot read (`?`: a git repository among them) is read in full every time, never answered stale.
      const key = heads.join('|')
      const readable = !key.includes('?')
      const known = readable ? lastUnlanded.get(workspace.thread) : undefined
      // Nothing in the repository moved: no workspace's revisions changed.
      if (known !== undefined && known.heads === key) return known.commits
      // The repository moved, maybe in another workspace: this one's own revisions say whether its count can have changed.
      const identity = readable ? (yield* Effect.forEach(repos, unlandedIdentity, { concurrency: 1 })).join('|') : ''
      if (known !== undefined && known.identity === identity) {
        lastUnlanded.set(workspace.thread, { heads: key, identity, commits: known.commits })
        return known.commits
      }
      const commits = yield* pendingRevisions(workspace, { ignoreWorkingCopy: true }).pipe(
        Effect.map(entries => entries.reduce((total, entry) => total + entry.revisions.length, 0)),
      )
      if (readable) lastUnlanded.set(workspace.thread, { heads: key, identity, commits })

      return commits
    })

  const contributions: ReadonlyArray<Contribution | EachContribution> = [
    unlandedHold,
    // Its leftover kinds count unlanded work as auto-archive does: contributed only when the leftovers plugin is loaded too.
    ...workspaceLeftovers({ jj, git, fs, path, home, unlanded: unlandedCount }),
    // Opt-in: a thread that has no workspace gets one before its first turn runs, so `threads.create` stays instant and a
    // failure surfaces in the thread instead of archiving it.
    ...(autoWorkspace === undefined
      ? []
      : [
          whenLoaded(
            contribute(agentRun).around({
              name: 'auto-workspace',
              band: 'policy',
              wrap: next => input =>
                Effect.gen(function* () {
                  // An isolated turn works in the folder its caller made for it, which is no repository.
                  if (input.isolation !== undefined) return yield* next(input)
                  // A removal under way ends first: the turn then finds no workspace and gets a new one.
                  yield* RemovalLock.settled(input.threadId)
                  const existing = yield* store.find(input.threadId).pipe(
                    Effect.mapError(
                      error =>
                        new ThreadsStorageFailure({
                          message: `the workspace recorded for thread ${input.threadId} could not be read: ${reasonOfStorage(error)}`,
                          hint: 'Check that NOTRECODE_HOME is writable and that `notre doctor` reports no storage problem, then send again.',
                        }),
                    ),
                  )
                  if (Option.isSome(existing)) return yield* next(input)
                  const when = autoWorkspace.when
                  if (when !== undefined && !(yield* when({ thread: input.threadId }))) return yield* next(input)
                  const kernel = yield* Kernel
                  const found = yield* kernel.invoke(threadsGet, { thread: input.threadId }).pipe(Effect.orElseSucceed(() => null))
                  const project = autoWorkspaceProject(found?.project)
                  if (project === undefined) return yield* next(input)
                  const request =
                    autoWorkspace.base === undefined ? { thread: input.threadId, project } : { thread: input.threadId, project, base: autoWorkspace.base }
                  yield* kernel.invoke(workspacesCreate, request).pipe(
                    Effect.catch(error =>
                      error._tag === 'WorkspaceExists'
                        ? Effect.void
                        : Effect.fail(
                            new ThreadsStorageFailure({
                              message: `the thread asks for its own workspace, which could not be created: ${reasonOf(error)}`,
                              hint: `${error._tag === 'WorkspaceDiskLow' ? hintOf(error) : `Fix the repository (${hintOf(error)})`}${error._tag === 'WorkspaceDiskLow' ? ' Or' : ', or'} turn it off with \`notre config set workspace.autoWorkspace false --thread ${input.threadId}\`, then send again.`,
                            }),
                          ),
                    ),
                  )
                  return yield* next(input)
                }),
            }),
          ),
        ]),
    contribute(workspacesProject).impl({
      name: 'project',
      strength: 'default',
      run: input => Effect.map(resolve(input.project), projectValue),
    }),

    contribute(workspacesCreate).impl({
      name: 'workspace',
      strength: 'default',
      run: (input): Effect.Effect<WorkspaceCreated, WorkspaceCreateError | InvokeError, Kernel> =>
        Effect.gen(function* () {
          const name = workspaceName(input.thread)
          const existing = yield* store.find(input.thread)
          if (Option.isSome(existing))
            return yield* new WorkspaceExists({
              thread: input.thread,
              path: existing.value.path,
              hint: 'This thread already has a workspace; `workspaces.get` shows it. Remove it with `workspaces.remove` before creating another.',
            })
          // Which project this runs in is decided here, on the machine that creates the directory: the caller names one,
          // else the thread's own record decides, else this installation's workspace root.
          const target = yield* targetProject(input.thread, input.project)
          // Resolved before anything is created, so a folder with no repository fails without leaving a directory.
          const project = yield* targetOf(target, 'notre workspaces create')
          const multi = project.kind === 'multi'
          if (multi && input.head !== undefined)
            return yield* new WorkspaceProjectNotFound({
              project: project.root,
              hint: '`head` names a revision of one repository, and this project holds several. Leave it out, or name one of its repositories as the project.',
            })
          const root = directoryOf(project.root, name, input.directory)
          yield* requireFreeDisk(root)
          const requestedBase = input.base ?? base
          const plan = yield* planRecipe(project, used => reserveSlot(project.root, used))
          // The slot stays reserved until its recipe row exists or the create failed, so a create beside this one picks the next.
          const workspace = yield* Effect.uninterruptibleMask(restore =>
            Effect.gen(function* () {
              const planned = yield* restore(planRepos(project, root, requestedBase))
              yield* clearStrayWorkspaces(input.thread, planned, multi)
              // A folder the caller named is made there; a spare one stands where it was made.
              const spare =
                input.directory === undefined && input.head === undefined
                  ? yield* restore(fromSpare({ thread: input.thread, project, requested: requestedBase, plan }))
                  : Option.none()
              const made = Option.isSome(spare) ? spare.value : yield* createRepos(input.thread, root, planned, { multi, head: input.head })
              const workspace = yield* store
                .insert({
                  thread: input.thread,
                  project: multi ? project.root : target.project,
                  name: Option.isSome(spare) ? spare.value.name : name,
                  path: multi ? root : (made.created[0]?.path ?? root),
                  base: made.created[0]?.base ?? requestedBase,
                  vcs: multi ? 'multi' : (made.created[0]?.vcs ?? 'jj'),
                  createdAt: yield* Clock.currentTimeMillis,
                  repos: multi ? made.created : [],
                })
                .pipe(Effect.onError(made.cleanup))
              if (Option.isSome(spare)) yield* spare.value.settled
              yield* restore(provision(workspace, plan, made.created, Option.isSome(spare))).pipe(Effect.onInterrupt(() => discard(workspace, made.created)))

              return workspace
            }),
          ).pipe(Effect.ensuring(Effect.sync(() => releaseSlot(project.root, plan.slot))))
          if (spares.sizeOf(project.root) > 0) yield* spares.used(project.root)

          // The workspace exists and works; what the recipe withheld rides its output, so the caller sees the skipped
          // setup and the one command that loads it instead of a log line nobody reads.
          const { refusal } = plan
          return refusal === undefined ? workspace : { ...workspace, recipe: { withheld: { setup: refusal.setup, env: refusal.env, hint: refusal.hint } } }
        }),
    }),

    contribute(workspacesGet).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* store.get(input.thread)

          if (workspace.vcs !== 'multi') return workspace
          return { ...workspace, repos: yield* store.repos(input.thread) }
        }),
    }),

    contribute(workspacesList).impl({ name: 'sqlite', strength: 'default', run: input => store.list(input.project) }),

    contribute(workspacesForgeInspection).impl({ name: 'workspace', strength: 'default', run: input => inspectForge(input.thread) }),
    contribute(workspacesBase).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          const repos = workspaceRepos(workspace)
          const found = yield* Effect.forEach(
            repos,
            repo =>
              repo.vcs === 'jj'
                ? Effect.map(JjBase.inspect(jj, { project: repo.project, base: repo.base, pluginBase: base }), inspected => ({
                    state: inspected.state,
                    project: repo.project,
                    base: inspected.base,
                    remote: inspected.remote,
                    startedFrom: repo.base,
                    ahead: inspected.ahead,
                    behind: inspected.behind,
                  }))
                : Effect.succeed({
                    state: 'clean' as const,
                    project: repo.project,
                    base: repo.base,
                    remote: null,
                    startedFrom: repo.base,
                    ahead: 0,
                    behind: 0,
                  }),
            { concurrency: 1 },
          )

          return (
            found.find(entry => entry.state !== 'clean') ?? {
              state: 'clean' as const,
              project: workspace.project,
              base: baseBookmarkName(workspace.base),
              remote: null,
              startedFrom: workspace.base,
              ahead: 0,
              behind: 0,
            }
          )
        }),
    }),
    contribute(workspacesRepairBase).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          const results = yield* Effect.forEach(
            workspaceRepos(workspace),
            repo => {
              if (repo.vcs !== 'jj') return Effect.succeed({ repaired: false, base: repo.base, remote: null, backedUp: [] })
              if (input.project !== undefined && path.resolve(repo.project) !== path.resolve(input.project))
                return Effect.succeed({ repaired: false, base: repo.base, remote: null, backedUp: [] })
              return JjBase.repair(jj, { project: repo.project, base: repo.base, pluginBase: base })
            },
            { concurrency: 1 },
          )
          const changed = results.filter(result => result.repaired)
          const last = changed.at(-1)

          return {
            repaired: changed.length > 0,
            base: last?.base ?? baseBookmarkName(workspace.base),
            remote: last?.remote ?? null,
            backedUp: changed.flatMap(result => result.backedUp),
          }
        }),
    }),
    contribute(workspacesStatus).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          yield* requireDirectory(workspace)
          const repos = workspaceRepos(workspace)
          // One status command per repository, reported in workspace order. The status read is the request's snapshot:
          // the revisions and files after it read that record instead of walking the working copy twice more.
          const perRepo: ReadonlyArray<WorkspaceRepoStatus> = yield* Effect.forEach(
            repos,
            repo =>
              Effect.gen(function* () {
                const status = yield* vcsOf(repo.vcs).status({ cwd: repo.path, base: repo.base })
                const { toLand: revisions, behind } = yield* workOf(repo, { ignoreWorkingCopy: true })
                const files = yield* changedFiles(repo, { ignoreWorkingCopy: true })

                return { name: repo.name, vcs: repo.vcs, path: repo.path, status, revisions, ...behindOf([behind]), files } satisfies WorkspaceRepoStatus
              }),
            { concurrency: 1 },
          )

          const multi = workspace.repos.length > 0
          return {
            workspace,
            status: multi ? perRepo.map(entry => `## ${entry.name}\n${entry.status}`).join('\n\n') : (perRepo[0]?.status ?? ''),
            revisions: perRepo.flatMap(entry => entry.revisions),
            ...behindOf(perRepo.map(entry => entry.behind ?? 0)),
            files: multi ? perRepo.flatMap(entry => entry.files.map(file => ({ ...file, path: `${entry.name}/${file.path}` }))) : (perRepo[0]?.files ?? []),
            repos: multi ? perRepo : [],
          }
        }),
    }),

    contribute(workspacesPaths).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          yield* requireDirectory(workspace)
          const repos = workspaceRepos(workspace)
          const requested = input.from ?? workspace.base
          const perRepo: ReadonlyArray<WorkspaceRepoPaths> = yield* Effect.forEach(
            repos,
            repo => {
              const from = input.from ?? (repo.base === '' ? requested : repo.base)
              return Effect.map(exactChangedFiles(repo, from), paths => ({ name: repo.name, vcs: repo.vcs, base: from, paths }))
            },
            { concurrency: 1 },
          )

          const multi = workspace.repos.length > 0
          return {
            thread: workspace.thread,
            base: requested,
            paths: multi ? perRepo.flatMap(entry => entry.paths.map(path => ({ ...path, path: `${entry.name}/${path.path}` }))) : (perRepo[0]?.paths ?? []),
            repos: multi ? perRepo : [],
          }
        }),
    }),

    contribute(workspacesBranch).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          yield* requireDirectory(workspace)

          return { branch: yield* ForgeReads.branch({ jj, git }, workspace) }
        }),
    }),

    contribute(workspacesProjectChanges).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          // A registered project only, resolved here; the folder answered is the server's, never the caller's spelling.
          const target = yield* threadOrProject(projectReads, { project: input.project }).pipe(Effect.provideService(FileSystem.FileSystem, fs))
          const folder = target.kind === 'project' ? target.folder : input.project
          const last = yield* projectFigures(folder)

          return last === null
            ? { project: folder, state: 'unknown' as const, checkedAt: null, changes: null }
            : { project: folder, state: 'known' as const, checkedAt: last.at, changes: last.value }
        }).pipe(Effect.withSpan('project changes')),
    }),

    contribute(workspacesChanges).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          yield* requireDirectory(workspace)
          const repos = workspaceRepos(workspace)
          const asked = yield* Clock.currentTimeMillis
          // The revisions are each repository's first read, so they record its working copy; every read after it reads that record.
          const works = yield* Effect.forEach(repos, repo => Effect.map(workOf(repo, { freshWithin: changesWait }), work => ({ repo, ...work })), {
            concurrency: 1,
          })
          const now = yield* Clock.currentTimeMillis
          const fresh = freshAt.get(input.thread)
          const minutes = fresh === undefined ? null : Math.max(1, Math.ceil((now - fresh) / 60_000))
          const late = works.some(work => work.late) ? { minutes, age: minutes === null ? 'maybe old' : `${minutes}m old` } : undefined
          if (late === undefined) freshAt.set(input.thread, asked)
          const revisions = works.flatMap(work => work.toLand)
          const places = JSON.stringify([workspace.base, repos.map(repo => [repo.path, repo.base])])
          // Git holds edits no commit names, so only a jj workspace has a key.
          const filesKey = repos.some(isGit) ? undefined : `${places}\n${JSON.stringify(works.map(work => work.all.map(revision => revision.commitId)))}`
          const heads = Option.all(yield* Effect.forEach(repos, operationHead))
          const branchKey = Option.getOrUndefined(Option.map(heads, each => `${places}\n${JSON.stringify(each)}`))
          const knownFiles = keptFiles.get(input.thread)
          const knownBranch = keptBranch.get(input.thread)
          const filesKept = filesKey !== undefined && knownFiles?.key === filesKey
          const branchKept = branchKey !== undefined && knownBranch?.key === branchKey
          yield* Effect.annotateCurrentSpan({ filesKept, branchKept, late: late !== undefined })
          const { files, branch } = yield* Effect.all(
            {
              files: filesKept
                ? Effect.succeed(knownFiles.files)
                : Effect.map(
                    // Counted at the commit the key names: an edit recorded meanwhile belongs to the next ask.
                    Effect.forEach(works, ({ repo, all }) => changedFiles(repo, { ignoreWorkingCopy: true, at: all[0]?.commitId }), {
                      concurrency: 'unbounded',
                    }),
                    each => each.flat().length,
                  ),
              // A bookmark is a forge's notion: a multi-repo workspace or one with several has none to name.
              branch: branchKept
                ? Effect.succeed(knownBranch.branch)
                : Effect.map(ForgeReads.branch({ jj, git }, workspace).pipe(Effect.option), Option.getOrNull),
            },
            { concurrency: 'unbounded' },
          )

          if (filesKey !== undefined) keptFiles.set(input.thread, { key: filesKey, files })
          if (branchKey !== undefined) keptBranch.set(input.thread, { key: branchKey, branch })
          return {
            workspace: workspace.name,
            base: workspace.base,
            branch,
            ahead: revisions.filter(revision => !revision.empty).length,
            ...behindOf(works.map(work => work.behind)),
            files,
            conflicted: revisions.some(revision => revision.conflicted),
            ...(late === undefined ? {} : { late }),
          }
        }).pipe(Effect.withSpan('workspace changes')),
    }),

    contribute(workspacesRevision).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          yield* requireDirectory(workspace)
          const revisionOf = (repo: WorkspaceRepo) =>
            // The jj backend reads with a working-copy snapshot, because the file tools write without telling JJ: without
            // it the commit id is the one before the turn's edits (plugins/workspace/test/agent-revision.system.test.ts).
            Effect.map(vcsOf(repo.vcs).revision({ cwd: repo.path }), revision => ({ name: repo.name, vcs: repo.vcs, ...revision }))
          const perRepo = yield* Effect.forEach(workspaceRepos(workspace), revisionOf, { concurrency: 1 })

          const [first] = perRepo
          return {
            changeId: first?.changeId ?? '',
            commitId: first?.commitId ?? '',
            repos: workspace.repos.length > 0 ? perRepo : ([] satisfies ReadonlyArray<WorkspaceRepoRevision>),
          }
        }),
    }),

    contribute(workspacesDiff).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          yield* requireDirectory(workspace)
          const maxBytes = input.maxBytes ?? 60_000
          const revision = input.revision
          const perRepo: ReadonlyArray<WorkspaceRepoDiff> = yield* Effect.forEach(
            workspaceRepos(workspace),
            repo =>
              Effect.gen(function* () {
                const output =
                  revision === undefined
                    ? yield* vcsOf(repo.vcs).diff({ cwd: repo.path, base: repo.base })
                    : yield* vcsOf(repo.vcs).revisionDiff({ cwd: repo.path }, revision)

                return { name: repo.name, vcs: repo.vcs, base: revision ?? repo.base, ...clipPatch(output, maxBytes) } satisfies WorkspaceRepoDiff
              }),
            { concurrency: 1 },
          )

          const multi = workspace.repos.length > 0
          const patch = multi ? perRepo.map(entry => `# ${entry.name}\n${entry.patch}`).join('\n') : (perRepo[0]?.patch ?? '')
          return {
            thread: workspace.thread,
            base: revision ?? (multi ? workspace.base : (perRepo[0]?.base ?? workspace.base)),
            patch,
            truncated: perRepo.some(entry => entry.truncated),
            ...(revision === undefined ? {} : { revision }),
            repos: multi ? perRepo : [],
          }
        }),
    }),

    contribute(workspacesSnapshot).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          yield* requireDirectory(workspace)
          const message = input.trailers === undefined ? input.message : withTrailers({ message: input.message, trailers: input.trailers })
          const repos = workspaceRepos(workspace)
          const snapshots = new Map<string, WorkspaceRepoSnapshot>()
          // Submodules first: a superproject's snapshot records the commit its submodules are at, so they must be committed
          // before it, never after.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a submodule must be committed before its superproject records the gitlink
          for (const repo of repos.toReversed()) {
            const recorded = yield* vcsOf(repo.vcs).snapshot({ cwd: repo.path, message })
            snapshots.set(repo.name, { name: repo.name, changeId: recorded.changeId, description: recorded.description })
          }

          const perRepo = repos.flatMap(repo => {
            const entry = snapshots.get(repo.name)
            return entry === undefined ? [] : [entry]
          })
          const [first] = perRepo
          return {
            changeId: first?.changeId ?? '',
            description: message,
            repos: workspace.repos.length > 0 ? perRepo : ([] satisfies ReadonlyArray<WorkspaceRepoSnapshot>),
          }
        }),
    }),

    contribute(workspacesIntegrate).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          yield* requireDirectory(workspace)
          const integrateJj = (repo: WorkspaceRepo) =>
            Effect.gen(function* () {
              const baseBookmark = baseBookmarkName(repo.base)
              const baseCommit = yield* jj.text(['log', '--no-graph', '-r', repo.base, '-T', 'commit_id'], { cwd: repo.project, ignoreWorkingCopy: true })
              const head = yield* jj.changeId('@', { cwd: repo.path })
              const range = `(${repo.base})..(${head})`
              const listed = yield* jj.log(range, { cwd: repo.path })
              const copies = yield* jjBackend.landedCopies({ cwd: repo.path, base: repo.base }, listed)
              const pending = listed.filter(revision => !copies.has(revision.changeId))
              if (!pending.some(revision => !revision.empty))
                return {
                  name: repo.name,
                  vcs: repo.vcs,
                  base: baseBookmark,
                  revisions: [],
                  conflicts: [],
                  baseAdvanced: false,
                  upToDate: true,
                  baseCommit,
                  baseMoved: false,
                  note:
                    copies.size === 0
                      ? 'The workspace has no changes above its base; nothing to integrate.'
                      : `\`${baseBookmark}\` already holds every revision above it under a new commit id; nothing to integrate.`,
                } satisfies WorkspaceRepoIntegration
              const expected = input.expectedBaseCommits?.[repo.name]
              if (expected !== undefined && expected !== baseCommit)
                return {
                  name: repo.name,
                  vcs: repo.vcs,
                  base: baseBookmark,
                  revisions: pending,
                  conflicts: [],
                  baseAdvanced: false,
                  upToDate: false,
                  baseCommit,
                  baseMoved: true,
                  note: `\`${baseBookmark}\` moved since the rebase (${expected.slice(0, 12)} → ${baseCommit.slice(0, 12)}); nothing was landed. Integrate again so the rebase and the checks see the new base.`,
                } satisfies WorkspaceRepoIntegration
              const description = input.description
              if (description !== undefined)
                yield* Effect.forEach(
                  pending.filter(revision => !revision.empty && revision.description.trim() === ''),
                  revision => jj.text(['describe', '-r', revision.changeId, '-m', description], { cwd: repo.path }),
                  { discard: true },
                )
              // Stamp after the empty-description fill: a description that is still empty stays the user's to write. A
              // revision that already carries the trailers keeps its text, so a second integrate over it rewrites nothing.
              const trailers = input.trailers
              if (trailers !== undefined && trailers.length > 0)
                yield* Effect.forEach(
                  pending.filter(revision => !revision.empty),
                  revision =>
                    Effect.gen(function* () {
                      const current = yield* jj.text(['log', '--no-graph', '-r', revision.changeId, '-T', 'description'], {
                        cwd: repo.path,
                        ignoreWorkingCopy: true,
                      })
                      if (current.trim().length === 0) return
                      const next = withTrailers({ message: current, trailers })
                      if (next === current) return
                      yield* jj.text(['describe', '-r', revision.changeId, '-m', next], { cwd: repo.path })
                    }),
                  { concurrency: 1, discard: true },
                )
              // `-s` moves the oldest thread revision and everything above it onto the base; it never pushes. A landed copy
              // under unlanded work moves too, and `--skip-emptied` drops it once the base makes its change a no-op. It runs
              // in the thread's own workspace: a repository whose `immutable_heads()` holds `working_copies() ~ @` refuses to
              // rewrite another workspace's working copy, and from the project the thread's `@` is one.
              yield* jj.text(['rebase', '-s', `roots(${range})`, '-d', repo.base, '--skip-emptied'], { cwd: repo.path })
              const revisions = yield* jj.log(range, { cwd: repo.project })
              const conflicts = yield* jj.log(`conflicts() & (${range})`, { cwd: repo.project })
              const none = {
                name: repo.name,
                vcs: repo.vcs,
                base: baseBookmark,
                revisions,
                conflicts,
                baseAdvanced: false,
                upToDate: false,
                baseCommit,
                baseMoved: false,
              }
              if (conflicts.length > 0) {
                yield* jj.text(['workspace', 'update-stale'], { cwd: repo.path })
                return {
                  ...none,
                  note: 'The rebase left conflicts. Resolve them in the thread workspace (`jj status`, `jj resolve`), then land the thread again with `notre landing enqueue --thread <id>`; the base bookmark was not moved.',
                } satisfies WorkspaceRepoIntegration
              }
              if (input.land === false) {
                // Refresh the thread's files so the checks the caller runs next read the rebased tree.
                yield* jj.text(['workspace', 'update-stale'], { cwd: repo.path })
                return { ...none, note: null } satisfies WorkspaceRepoIntegration
              }
              const bookmarks = (yield* jj.text(['bookmark', 'list', '-T', 'name ++ "\n"'], { cwd: repo.project, ignoreWorkingCopy: true }))
                .split('\n')
                .map(line => line.trim())
                .filter(line => line.length > 0)
              if (!bookmarks.includes(baseBookmark))
                return {
                  ...none,
                  note: `\`${baseBookmark}\` is not a local bookmark, so only the rebase ran. Create the bookmark (\`jj bookmark create ${baseBookmark} -r <revision>\`) or use a base that is a bookmark, then integrate again.`,
                } satisfies WorkspaceRepoIntegration
              yield* jj.text(['bookmark', 'set', '--allow-backwards', '-r', head, '--', baseBookmark], { cwd: repo.project })

              return { ...none, baseAdvanced: true, note: null } satisfies WorkspaceRepoIntegration
            })
          const integrateGit = (repo: WorkspaceRepo) =>
            Effect.gen(function* () {
              const baseCommit = yield* git.text(['rev-parse', repo.base], { cwd: repo.path })
              const expected = input.expectedBaseCommits?.[repo.name]
              if (expected !== undefined && expected !== baseCommit)
                return {
                  name: repo.name,
                  vcs: repo.vcs,
                  base: repo.base,
                  revisions: yield* revisionsOf(repo),
                  conflicts: [],
                  baseAdvanced: false,
                  upToDate: false,
                  baseCommit,
                  baseMoved: true,
                  note: `\`${repo.base}\` moved since the rebase (${expected.slice(0, 12)} → ${baseCommit.slice(0, 12)}); nothing was landed. Integrate again so the rebase and the checks see the new base.`,
                } satisfies WorkspaceRepoIntegration
              const result = yield* git.integrate({
                project: repo.project,
                cwd: repo.path,
                base: repo.base,
                branch: workspace.name,
                land: input.land,
                trailers: input.trailers,
              })

              return {
                name: repo.name,
                vcs: repo.vcs,
                base: repo.base,
                revisions: result.revisions,
                // A git conflict names a path, not a revision; it is reported in `note` and counted by its length.
                conflicts: result.conflicts.map(file => ({
                  changeId: file,
                  commitId: file,
                  description: `conflict in ${file}`,
                  conflicted: true,
                  empty: false,
                })),
                baseAdvanced: result.baseAdvanced,
                upToDate: result.upToDate,
                baseCommit,
                baseMoved: false,
                note: result.note,
              } satisfies WorkspaceRepoIntegration
            })
          const integrateRepo = (repo: WorkspaceRepo) =>
            Effect.gen(function* () {
              // A submodule is a nested git repository: it lands through its superproject, never on its own.
              if (repo.role === 'submodule')
                return {
                  name: repo.name,
                  vcs: repo.vcs,
                  base: repo.base,
                  revisions: yield* revisionsOf(repo),
                  conflicts: [],
                  baseAdvanced: false,
                  upToDate: true,
                  baseCommit: '',
                  baseMoved: false,
                  note: 'A submodule lands through its superproject: integrate the project repository, which records the new commit.',
                } satisfies WorkspaceRepoIntegration
              if (isGit(repo)) return yield* integrateGit(repo)
              return yield* integrateJj(repo)
            })
          const perRepo = yield* Effect.forEach(workspaceRepos(workspace), integrateRepo, { concurrency: 1 })

          const notes = perRepo.flatMap(entry => (entry.note === null ? [] : [entry.note]))
          const multi = workspace.repos.length > 0
          return {
            thread: workspace.thread,
            base: multi ? workspace.base : (perRepo[0]?.base ?? workspace.base),
            revisions: perRepo.flatMap(entry => entry.revisions),
            conflicts: perRepo.flatMap(entry => entry.conflicts),
            baseAdvanced: perRepo.some(entry => !entry.upToDate) && perRepo.every(entry => entry.upToDate || entry.baseAdvanced),
            upToDate: perRepo.every(entry => entry.upToDate),
            baseCommits: Object.fromEntries(perRepo.map(entry => [entry.name, entry.baseCommit])),
            baseMoved: perRepo.some(entry => entry.baseMoved),
            note: notes.length === 0 ? null : notes.join('\n'),
            repos: multi ? perRepo : [],
          }
        }),
    }),

    contribute(workspacesStack).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const entries = yield* Effect.forEach(input.units, unit => Effect.map(load(unit.thread), workspace => ({ unit, workspace })), { concurrency: 1 })
          if (entries.length === 0)
            return yield* Effect.fail(
              new WorkspaceStackUnsupported({
                thread: '(none)',
                reason: 'a stack needs at least one unit',
                hint: 'Pass the threads to stack, in the order they should land.',
              }),
            )
          const units = yield* Effect.forEach(entries, entry => Effect.map(stackRepo(entry.workspace), repo => ({ ...entry, repo })), { concurrency: 1 })
          const repo = units[0]?.repo
          if (repo === undefined)
            return yield* Effect.fail(
              new WorkspaceStackUnsupported({
                thread: '(none)',
                reason: 'a stack needs at least one repository',
                hint: 'Pass the threads to stack, in the order they should land.',
              }),
            )
          const baseName = localBaseBookmark(repo.base) ?? repo.base
          const stray = units.find(entry => entry.repo.project !== repo.project || baseBookmarkName(entry.repo.base) !== baseName)
          if (stray !== undefined)
            return yield* Effect.fail(
              new WorkspaceStackUnsupported({
                thread: stray.workspace.thread,
                reason: `it lands on ${stray.repo.project}#${baseBookmarkName(stray.repo.base)}, not ${repo.project}#${baseName}`,
                hint: 'Stack threads that land on one target: enqueue them onto the same project and base.',
              }),
            )
          yield* Effect.forEach(units, entry => requireDirectory(entry.workspace), { discard: true, concurrency: 1 })
          const fetch = input.fetch
          if (fetch !== undefined) {
            yield* jj.text(['git', 'fetch', '--remote', fetch.remote, '--branch', baseName], { cwd: repo.project })
            // A landing nobody pushed leaves the local base and the fetched one on different histories, so the bookmark
            // is conflicted: stacking on either side would gate a tree the remote does not have. Say how to resolve it.
            yield* jj.text(['log', '--no-graph', '-r', repo.base, '-T', 'commit_id'], { cwd: repo.project, ignoreWorkingCopy: true }).pipe(
              Effect.mapError(
                error =>
                  new JjCommandFailed({
                    command: error.command,
                    exitCode: error.exitCode,
                    stderr: error.stderr,
                    hint: `\`${baseName}\` diverged from \`${baseName}@${fetch.remote}\` in ${repo.project}: push or drop the local landings, or \`jj bookmark set ${baseName} -r ${baseName}@${fetch.remote}\`, then enqueue again`,
                  }),
              ),
            )
          }
          const baseCommit = yield* jj.text(['log', '--no-graph', '-r', repo.base, '-T', 'commit_id'], { cwd: repo.project, ignoreWorkingCopy: true })
          // Each unit's own revisions, read before anything moves: a change id survives every rewrite below.
          // A pinned unit's working copy is read here too, from the workspace itself: the stored revision is the last
          // snapshot's answer, and what a person reviewed is whether the working copy still sits at that commit.
          const heads = yield* Effect.forEach(
            units,
            entry =>
              Effect.gen(function* () {
                const head = yield* jj.changeId('@', { cwd: entry.repo.path })
                const expected = entry.unit.expectedSource
                const source =
                  expected === undefined
                    ? ''
                    : yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: entry.repo.path, ignoreWorkingCopy: true })

                return {
                  head,
                  source,
                  sourceChanged: expected !== undefined && source !== expected,
                  revisions: yield* jj.log(`(${repo.base})..(${head})`, { cwd: entry.repo.path }),
                }
              }),
            { concurrency: 1 },
          )
          /** Where one unit starts: the revision the caller says it sits on, the base by default. */
          const anchor = (index: number) => `(${units[index]?.unit.from ?? repo.base})`
          // Everything back onto the base first, so a stack is idempotent whatever a previous run or a bisection left.
          // Last unit first, each range its own revisions: the rewrites below and the flattening never touch two units.
          // A unit whose pinned source moved is left untouched, here and below. Each rebase runs in the unit's own workspace,
          // as integrate's does: from the project its `@` is another workspace's working copy, which a repository's
          // `immutable_heads()` may protect.
          const flattenable = heads.flatMap((current, position) => (current.sourceChanged ? [] : [position]))
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each unit must leave the stack before the next one is read
          for (const index of flattenable.toReversed())
            yield* jj.text(['rebase', '-r', `${anchor(index)}..(${heads[index]?.head ?? repo.base})`, '-d', repo.base], {
              cwd: units[index]?.repo.path ?? repo.project,
            })
          // Set, not deleted and made again: a removal makes git rewrite all its refs under the lock every jj command waits for.
          yield* jj.text(['bookmark', 'set', '--allow-backwards', '-r', repo.base, '--', input.bookmark], { cwd: repo.project })
          let destination = baseCommit
          let topCommit = baseCommit
          let topChangeId: string | null = null
          const stacked: Array<WorkspaceStackUnit> = []
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each unit stacks onto the previous unit's tip: the order is the stack
          for (const [index, entry] of units.entries()) {
            const current = heads[index]
            const revisions = current?.revisions ?? []
            // The source a person reviewed is gone: the unit stays exactly where it is, and the caller asks for a review
            // instead of landing a revision nobody read.
            if (current !== undefined && current.sourceChanged) {
              stacked.push({
                thread: entry.workspace.thread,
                changeId: current.head,
                commitId: current.source,
                revisions,
                conflicts: [],
                upToDate: false,
                sourceChanged: true,
              })
              continue
            }
            // Where this unit lands: its newest revision that changes something. An empty working-copy commit above it stays
            // with the thread, a sibling of the next unit, so the target never gains an empty commit per entry.
            const tip = revisions.find(revision => !revision.empty)
            if (current === undefined || tip === undefined) {
              const head = yield* jj.log('@', { cwd: entry.repo.path })
              stacked.push({
                thread: entry.workspace.thread,
                changeId: current?.head ?? '',
                commitId: head[0]?.commitId ?? '',
                revisions,
                conflicts: [],
                upToDate: true,
              })
              continue
            }
            const description = entry.unit.description
            if (description !== undefined)
              yield* Effect.forEach(
                revisions.filter(revision => !revision.empty && revision.description.trim() === ''),
                revision => jj.text(['describe', '-r', revision.changeId, '-m', description], { cwd: entry.repo.path }),
                { discard: true, concurrency: 1 },
              )
            // The repair needs the bytes this rebase is about to rewrite, so they are read while they still exist.
            const originals = (yield* repairConfigured)
              ? yield* conflictSources({ cwd: repo.project, side: tip.changeId, other: destination })
              : new Map<string, OriginalBytes>()
            yield* jj.text(['rebase', '-s', `roots((${repo.base})..(${current.head}))`, '-d', destination], { cwd: entry.repo.path })
            yield* jj.text(['workspace', 'update-stale'], { cwd: entry.repo.path })
            let conflicts = yield* jj.log(`conflicts() & ((${repo.base})..(${current.head}))`, { cwd: repo.project })
            if (
              conflicts.length > 0 &&
              (yield* attemptStackRepair({
                thread: entry.workspace.thread,
                project: repo.project,
                parent: destination,
                tip: tip.changeId,
                conflicts,
                revisions,
                originals,
              }))
            ) {
              // The repair wrote through the unit's revision: bring this workspace up to it, then re-read the range.
              yield* jj.text(['workspace', 'update-stale'], { cwd: entry.repo.path })
              conflicts = yield* jj.log(`conflicts() & ((${repo.base})..(${current.head}))`, { cwd: repo.project })
            }
            if (conflicts.length > 0) {
              // Out of the batch: back onto the base, where its own landing reports the conflict it would meet.
              yield* jj.text(['rebase', '-s', `roots((${repo.base})..(${current.head}))`, '-d', repo.base], { cwd: entry.repo.path })
              yield* jj.text(['workspace', 'update-stale'], { cwd: entry.repo.path })
              stacked.push({ thread: entry.workspace.thread, changeId: current.head, commitId: tip.commitId, revisions, conflicts, upToDate: false })
              continue
            }
            destination = yield* jj.text(['log', '--no-graph', '-r', tip.changeId, '-T', 'commit_id'], { cwd: repo.project, ignoreWorkingCopy: true })
            topCommit = destination
            topChangeId = tip.changeId
            yield* jj.text(['bookmark', 'set', input.bookmark, '-r', tip.changeId], { cwd: repo.project })
            stacked.push({
              thread: entry.workspace.thread,
              changeId: tip.changeId,
              commitId: destination,
              revisions: yield* jj.log(`(${repo.base})..(${current.head})`, { cwd: repo.project }),
              conflicts: [],
              upToDate: false,
            })
          }

          return {
            project: repo.project,
            base: baseName,
            baseCommit,
            bookmark: input.bookmark,
            topCommit,
            topChangeId,
            units: stacked,
          }
        }),
    }),

    contribute(workspacesStackLand).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          yield* requireDirectory(workspace)
          const repo = yield* stackRepo(workspace)
          const baseName = baseBookmarkName(repo.base)
          const baseCommit = yield* jj.text(['log', '--no-graph', '-r', repo.base, '-T', 'commit_id'], { cwd: repo.project, ignoreWorkingCopy: true })
          const expected = input.expectedBaseCommit
          if (expected !== undefined && expected !== baseCommit)
            return {
              base: baseName,
              baseCommit,
              landedCommit: baseCommit,
              baseAdvanced: false,
              baseMoved: true,
              pushed: false,
              pushNote: null,
            }
          const landedCommit = yield* jj.text(['log', '--no-graph', '-r', input.revision, '-T', 'commit_id'], {
            cwd: repo.project,
            ignoreWorkingCopy: true,
          })
          const push = input.push
          if (push !== undefined) {
            // `jj git push` replaces whatever jj last saw on the remote. A fetch made while the gate ran (the queue's own, or
            // anyone's) shows it the new tip, so the push would drop that commit: only a landing on top of it goes out.
            yield* jj.text(['git', 'import'], { cwd: repo.project })
            const passedOver = yield* jj.log(`present(${baseName}@${push.remote}) ~ ::${landedCommit}`, { cwd: repo.project })
            if (passedOver.length > 0)
              return { base: baseName, baseCommit, landedCommit: baseCommit, baseAdvanced: false, baseMoved: true, pushed: false, pushNote: null }
          }
          yield* jj.text(['bookmark', 'set', '--allow-backwards', '-r', input.revision, '--', baseName], { cwd: repo.project })
          if (push === undefined) return { base: baseName, baseCommit, landedCommit, baseAdvanced: true, baseMoved: false, pushed: false, pushNote: null }
          const baseOf = jj.text(['log', '--no-graph', '-r', baseName, '-T', 'commit_id'], { cwd: repo.project, ignoreWorkingCopy: true })
          const pushed = yield* Effect.result(jj.text(['git', 'push', '--remote', push.remote, '--bookmark', baseName], { cwd: repo.project }))
          if (pushed._tag === 'Success') return { base: baseName, baseCommit, landedCommit, baseAdvanced: true, baseMoved: false, pushed: true, pushNote: null }
          const pushIt = `jj git push --remote ${push.remote} --bookmark ${baseName}`
          const why = (failure: JjCommandFailed) => {
            const lastLine = failure.stderr.trim().split('\n').at(-1)?.trim() ?? ''
            return lastLine === '' ? failure.hint : lastLine
          }
          /** What a landing that published nothing reports: the base as it stands, and why. */
          const unpublished = (outcome: { readonly baseMoved: boolean; readonly pushNote: string | null }) =>
            Effect.map(baseOf, current => ({
              base: baseName,
              baseCommit,
              landedCommit: current,
              baseAdvanced: false,
              baseMoved: outcome.baseMoved,
              pushed: false,
              pushNote: outcome.pushNote,
            }))
          // The push published nothing, so the base goes back where the gate saw it — unless someone else moved it since,
          // whose move this call never undoes. Then the remote, read fresh, says which of the three cases this is.
          const current = yield* baseOf
          const untouched = current === landedCommit || current === baseCommit
          if (current === landedCommit) yield* jj.text(['bookmark', 'set', baseName, '-r', baseCommit, '--allow-backwards'], { cwd: repo.project })
          const remote = `${baseName}@${push.remote}`
          const fetched = yield* Effect.result(jj.text(['git', 'fetch', '--remote', push.remote, '--branch', baseName], { cwd: repo.project }))
          if (fetched._tag === 'Failure')
            return yield* unpublished({
              baseMoved: false,
              pushNote: `${why(pushed.failure)} The remote could not be read back either (${why(fetched.failure)}), so nothing is published: push it with \`${pushIt}\` in ${repo.project}.`,
            })
          const remoteTip = yield* Effect.result(
            jj.text(['log', '--no-graph', '-r', remote, '-T', 'commit_id'], { cwd: repo.project, ignoreWorkingCopy: true }),
          )
          if (remoteTip._tag === 'Failure')
            return yield* unpublished({
              baseMoved: false,
              pushNote: `${why(pushed.failure)} \`${remote}\` could not be read in ${repo.project}, so nothing is published: push it with \`${pushIt}\`.`,
            })
          // The remote already carries the checked commit: a response this call did not hear, not a lost landing.
          if (remoteTip.success === landedCommit) {
            if (untouched) yield* jj.text(['bookmark', 'set', '--allow-backwards', '-r', landedCommit, '--', baseName], { cwd: repo.project })
            return { base: baseName, baseCommit, landedCommit, baseAdvanced: true, baseMoved: false, pushed: true, pushNote: null }
          }
          // Someone published to the base while the gate ran: the stack sits on a base that no longer exists, and only a
          // new stack plus a new gate may land it.
          if (remoteTip.success !== baseCommit) return yield* unpublished({ baseMoved: true, pushNote: null })
          return yield* unpublished({ baseMoved: false, pushNote: `${why(pushed.failure)} Push it with \`${pushIt}\` in ${repo.project}.` })
        }),
    }),

    contribute(workspacesStackDrop).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          const repo = yield* stackRepo(workspace)
          const bookmarks = (yield* jj.text(['bookmark', 'list', '-T', 'name ++ "\n"'], { cwd: repo.project, ignoreWorkingCopy: true }))
            .split('\n')
            .map(line => line.trim())
            .filter(line => line.length > 0)
          if (!bookmarks.includes(input.bookmark)) return { bookmark: input.bookmark, dropped: false }
          yield* forgetBookmarks({ cwd: repo.project, names: [input.bookmark], jj: args => jj.text(args, { cwd: repo.project }) }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          )

          return { bookmark: input.bookmark, dropped: true }
        }),
    }),

    contribute(workspacesRemove).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const workspace = yield* load(input.thread)
          const present = yield* directoryExists(workspace.path)
          const exists = present && (yield* checkoutExists(workspace))
          if (!exists && input.force !== true) return yield* Effect.fail(missingDirectory(workspace))
          // `force` discards work only for a person: an agent, a plan or a trigger still gets the loss named and nothing deleted.
          const discardStep: PersonGateStep = {
            operation: workspacesRemove.id,
            step: 'discard it: `notre workspaces remove --thread <id> --force --confirm`',
            undo: 'nothing brings the discarded work back: keep what you need in a landed change or a bookmark first',
          }
          const person = yield* PersonGate.allows(discardStep)
          const discards = input.force === true && person
          const wayOut = (forced: string) => (person ? forced : 'or ask the person to remove it: only they can discard it.')
          const refuseInUse = Effect.gen(function* () {
            if (!exists || input.force === true) return
            const holders = yield* holdersOf(workspace)
            if (holders.length > 0)
              return yield* new WorkspaceInUse({
                thread: workspace.thread,
                path: workspace.path,
                holders,
                hint: 'Wait for the run to settle (or cancel it), move the other workspace off these revisions and end the process or shell that works in the folder, or pass `force: true` to remove it anyway.',
              })
          })
          yield* refuseInUse
          if (exists && !discards) {
            // Read first: listing jj's files records the folder's edits, so the revisions counted next include them.
            const ignored = yield* Ignored.inWorkspace({ fs, path, home, jj, git }, workspace)
            const pending = yield* pendingRevisions(workspace)
            const changed = pending.flatMap(entry => entry.revisions.map(revision => `${entry.repo.name}: ${revision.changeId} ${revision.description}`.trim()))
            if (changed.length > 0)
              return yield* new WorkspaceHasChanges({
                thread: workspace.thread,
                path: workspace.path,
                changed,
                hint: `Land the work first with \`notre landing enqueue --thread <id>\`, ${wayOut('or pass `force: true` to discard it.')}`,
              })
            const loss = Ignored.loss(workspace.path, ignored)
            if (loss !== null)
              return yield* new WorkspaceHasIgnoredFiles({
                thread: workspace.thread,
                path: workspace.path,
                files: loss.files,
                hint: `${loss.reason} Move what you need out of it first, ${wayOut('or pass `force: true` to delete the folder with everything in it.')}`,
              })
          }
          // A folder that is there and no longer a checkout cannot say what it holds. `force` does not discard it either, for
          // a person too: "the folder is gone" is what they were told, not that files in it would go.
          if (present && !exists) {
            const loss = Ignored.loss(workspace.path, yield* Ignored.inWorkspace({ fs, path, home, jj, git }, workspace))
            if (loss !== null)
              return yield* new WorkspaceHasIgnoredFiles({
                thread: workspace.thread,
                path: workspace.path,
                files: loss.files.slice(0, 5),
                hint: `The folder is no longer a checkout, but files are still in it. ${loss.reason} ${person ? 'Save them from the Leftovers panel or move them, delete the folder by hand, then retry.' : 'Ask the person to save them and delete the folder.'}`,
              })
          }
          // Asked again: reading a large folder takes a while, and a run or a process may have begun in it since.
          yield* refuseInUse
          // Submodules first: removing the superproject's worktree also removes their folders.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- removal order matters: a submodule before the superproject that contains it
          for (const repo of workspaceRepos(workspace).toReversed()) {
            // A submodule's checkout lives inside its superproject's worktree: removing that removes it, and its branch
            // lives in the superproject's module clone, not in the repository the project path points at.
            if (repo.role === 'submodule') continue
            if (isGit(repo)) {
              if (yield* directoryExists(repo.path)) yield* git.worktreeRemove({ project: repo.project, path: repo.path })
              yield* git.branchDelete({ project: repo.project, branch: workspace.name }).pipe(Effect.ignore)
            } else {
              // A copy made from another thread's copy records that copy as its project; once it is removed, the store is still reached from this checkout.
              const cwd = (yield* directoryExists(repo.project)) ? repo.project : exists ? repo.path : null
              if (cwd === null) continue
              yield* jj.text(['workspace', 'forget', repoWorkspaceName(workspace, repo)], { cwd })
              // jj adds a workspace as a git worktree of its store: one whose folder is already gone stays registered there,
              // and the next `jj workspace add` at that path fails ("a missing but already registered worktree").
              if (!exists)
                yield* jj.text(['git', 'root'], { cwd, ignoreWorkingCopy: true }).pipe(
                  Effect.flatMap(gitDir => git.text(['--git-dir', gitDir.trim(), 'worktree', 'prune'], { cwd: repo.project })),
                  Effect.catch(error =>
                    Effect.logWarning('a gone workspace stayed registered as a git worktree', { path: workspace.path, error: error.message }),
                  ),
                )
            }
          }
          if (present) yield* removeFolder({ fs, spawner }, workspace.path).pipe(Effect.mapError(ioFailure(workspace.path)))
          yield* store.remove(workspace.thread)
          // The slot goes with the workspace: the next one of this project may reuse it.
          yield* recipes.remove(workspace.thread)
          if (discards) yield* PersonGate.tell(discardStep)

          return { thread: workspace.thread, name: workspace.name, path: workspace.path }
        }).pipe(RemovalLock.hold(input.thread)),
    }),

    contribute(workspacesRecipe).impl({
      name: 'recipe',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const existing = yield* store.find(input.thread)
          const recorded = yield* recipes.find(input.thread)
          // A workspace that exists reports its own project; otherwise the same order creation uses decides, on this
          // machine: the project the caller named, the one the thread records, this installation's workspace root.
          const project = Option.isSome(existing)
            ? existing.value.project
            : (yield* targetOf(yield* targetProject(input.thread, input.project), 'notre workspaces recipe')).root
          // A recorded workspace reports what creation really did; a preview reports what it would do.
          if (Option.isSome(recorded) && Option.isSome(existing)) {
            const stored = recorded.value
            const recordedWorkspace = existing.value
            const workspace = recordedWorkspace.vcs === 'multi' ? { ...recordedWorkspace, repos: yield* store.repos(input.thread) } : recordedWorkspace
            return {
              thread: stored.thread,
              project: stored.project,
              workspace: workspace.path,
              slot: stored.slot,
              source: (yield* WorkspaceRecipes.load({ fs, path, project: stored.project })).source ?? null,
              setup: stored.definition.setup,
              copy: stored.definition.copy,
              ports: WorkspaceRecipes.resolvedPorts(stored.definition.ports, stored.slot),
              environment: WorkspaceRecipes.environment({
                definition: stored.definition,
                slot: stored.slot,
                workspacePath: workspace.path,
                thread: stored.thread,
              }),
              files: stored.files,
              withheld: stored.withheld,
              allowSecrets: stored.definition.allowSecrets,
              applied: true,
            }
          }
          const resolved = yield* resolve(project)
          const plan = yield* planRecipe(resolved)

          return {
            thread: input.thread,
            project: resolved.root,
            workspace: Option.isSome(existing) ? existing.value.path : null,
            slot: plan.slot,
            source: plan.source ?? null,
            setup: plan.definition.setup,
            copy: plan.definition.copy,
            ports: WorkspaceRecipes.resolvedPorts(plan.definition.ports, plan.slot),
            environment: WorkspaceRecipes.environment({
              definition: plan.definition,
              slot: plan.slot,
              workspacePath: Option.isSome(existing) ? existing.value.path : '',
              thread: input.thread,
            }),
            files: plan.files,
            withheld: plan.withheld,
            allowSecrets: plan.definition.allowSecrets,
            applied: false,
          }
        }),
    }),

    // A server without a project runs no file tools: `workspace.root` is then nobody's to scope.
    whenLoaded(
      contribute(workspaceRoot).impl({
        name: 'thread-workspace',
        strength: 'normal',
        run: (input, previous) =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const thread = invocation.scope.thread
            if (thread !== undefined) {
              // Storage failures are defects here: `workspace.root` has no error channel, and silently falling back to the
              // installation root would write this thread's files into the project checkout. For the same reason a
              // recorded workspace whose folder is gone stays the root: the file and shell tools then refuse with a
              // recovery hint instead of editing the project.
              const workspace = yield* store.find(thread).pipe(Effect.orDie)
              if (Option.isSome(workspace)) {
                // Still this folder when a removal took it meanwhile: what works in a missing folder refuses, never edits the project.
                yield* RemovalLock.settled(thread)
                return { root: workspace.value.path }
              }
            }
            if (Option.isSome(previous)) return yield* previous.value(input)
            const project = invocation.scope.project
            if (project !== undefined && project.startsWith('/')) return { root: project }
            return yield* Effect.die(new WorkspaceRootMissing({ message: 'No workspace or project folder. Run notre threads set-project <thread> <folder>.' }))
          }),
      }),
    ),
    // A file another workspace of the thread's repository holds (a helper's screenshot, its report) is readable, so a
    // link to it previews in the thread (owner 2026-12-12). Reads only, with the read roots' own closed hidden folders and
    // .env files; writes and the shell stay in the thread's workspace. A root that is no jj checkout adds nothing.
    whenLoaded(
      contribute(workspaceReadRoots).finalize({
        name: 'repository-workspaces',
        map: answer =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const root = yield* kernel.invoke(workspaceRoot, {}).pipe(
              Effect.map(found => found.root),
              Effect.orElseSucceed(() => null),
            )
            if (root === null) return answer
            const listed = yield* jj
              .text(['workspace', 'list', '-T', 'root ++ "\\n"'], { cwd: root, ignoreWorkingCopy: true })
              .pipe(Effect.orElseSucceed(() => ''))

            const siblings = listed.split('\n').filter(folder => folder !== '' && folder !== root)
            return siblings.length === 0 ? answer : { roots: [...new Set([...answer.roots, ...siblings])] }
          }),
      }),
    ),
    // Always registered, so an installation that never configured a token still gets a refusal naming the command that
    // turns publishing on instead of a missing implementation.
    ...pullRequestContributions({ load, requireDirectory, jj, git, forges: pullRequests?.forges ?? {}, http: pullRequests?.http }),
  ]

  return { contributions, refillSpares }
}
