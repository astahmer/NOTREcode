import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { questionsList } from '@notrecode/agent-loop/questions'
import { runsList } from '@notrecode/runs/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { Clock, Effect, type FileSystem, Option, Schema } from 'effect'
import {
  type LandAllOutcome,
  type LandingProject,
  type LandingRow,
  type Workspace,
  type WorkspaceRepo,
  baseBookmarkName,
  workspaceRepos,
  workspacesAutoLand,
  workspacesLandAll,
  workspacesLanding,
  workspacesLandReady,
  workspacesRevision,
} from './contracts.ts'
import { removalFailureWords } from './removal-words.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'
import { type LandingFacts, LandingModel, queueOff } from './landing-model.ts'
import { workspaceRemovalInFlight, workspaceRemovalKind } from './removal-run.ts'
import type { WorkspaceStore } from './store.ts'

/** DSH's default stale window: work main moved past and nobody touched for a week is not offered as Ready. */
const defaultStaleAfterDays = 7

/** jj processes one board read keeps running at once: two per workspace, bounded so a 600-workspace read stays polite. */
const readConcurrency = 4

/** One pending revision per line: conflict, emptiness, committer time (epoch seconds), the description's first line. */
const pendingTemplate = String.raw`if(conflict, "c", "-") ++ "\t" ++ if(empty, "e", "-") ++ "\t" ++ committer.timestamp().utc().format("%s") ++ "\t" ++ description.first_line() ++ "\n"`

interface RepoFacts {
  /** null when the repository could not be read. */
  readonly pending: number | null
  readonly conflicted: number
  readonly undescribed: number
  readonly behind: number | null
  readonly changedAt: number | null
}

const parsePending = (output: string): Omit<RepoFacts, 'behind'> => {
  const lines = output
    .split('\n')
    .filter(line => line !== '')
    .map(line => {
      const [conflict = '-', empty = '-', seconds = '', ...description] = line.split('\t')
      return { conflicted: conflict === 'c', empty: empty === 'e', at: Number(seconds) * 1000, description: description.join('\t') }
    })
    .filter(revision => !revision.empty)
  const times = lines.map(revision => revision.at).filter(Number.isFinite)
  return {
    pending: lines.length,
    conflicted: lines.filter(revision => revision.conflicted).length,
    undescribed: lines.filter(revision => LandingModel.isPlaceholder(revision.description)).length,
    changedAt: times.length === 0 ? null : Math.max(...times),
  }
}

/**
 * One landing Auto queued, kept until the queue says what became of it: what the owner's inbox entry names, and the entry
 * id that makes a replay the same landing.
 */
export interface AutoLandingNotice {
  readonly entryId: string
  readonly thread: string
  /** The project's path, and the name a person reads: `jj revert` runs in the one, the inbox entry names the other. */
  readonly project: string
  readonly name: string
  readonly title: string
  readonly base: string
  readonly changeId: string
}

const projectName = (project: string): string =>
  project
    .split('/')
    .filter(part => part !== '')
    .at(-1) ?? project

const EnqueuedIntegration = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  note: Schema.NullOr(Schema.String),
  conflicts: Schema.Array(Schema.String),
})
const EnqueuedLanding = Schema.Struct({ integration: Schema.NullOr(EnqueuedIntegration) })
const decodeEnqueuedLanding = Schema.decodeUnknownEffect(EnqueuedLanding)

/**
 * `workspaces.landing` and `workspaces.landAll`: the landing board across every project (DSH's Workspaces page, GitHub's
 * pull request dashboard), read from the workspace records, two VCS reads per repository and the thread's runs and
 * questions. A repository that cannot be read leaves its row's counts unknown instead of failing the board.
 */
export const landingContributions = (deps: {
  readonly store: WorkspaceStore
  readonly jj: Jj
  readonly git: Git
  readonly fs: FileSystem.FileSystem
  /** Puts one landing Auto queued on the list that announces itself when the queue completes it. */
  readonly announceAutoLanding: (landing: AutoLandingNotice) => Effect.Effect<void>
}): ReadonlyArray<Contribution> => {
  const { store, jj, git, fs } = deps

  const isGit = (repo: WorkspaceRepo) => repo.vcs === 'git'

  const repoFacts = (repo: WorkspaceRepo): Effect.Effect<RepoFacts> =>
    Effect.gen(function* () {
      if (isGit(repo)) {
        const revisions = yield* git.revisions({ cwd: repo.path, base: repo.base })
        const newest = yield* git.text(['log', '-1', '--format=%ct', `${repo.base}..HEAD`], { cwd: repo.path })
        const behind = yield* git.text(['rev-list', '--count', `HEAD..${repo.base}`], { cwd: repo.path })
        const work = revisions.filter(revision => !revision.empty)
        return {
          pending: work.length,
          conflicted: work.filter(revision => revision.conflicted).length,
          undescribed: work.filter(revision => LandingModel.isPlaceholder(revision.description)).length,
          behind: Number.isFinite(Number(behind)) ? Number(behind) : null,
          changedAt: newest === '' ? null : Number(newest) * 1000,
        }
      }
      // A read records nothing: snapshotting each working copy wrote one jj operation per workspace, every one waiting on
      // the repository's lock while any busy working copy was scanned (owner r70 #2). The board shows what jj last
      // recorded; the workspace's own next jj command records newer edits.
      const pending = parsePending(
        yield* jj.text(['log', '-r', `(${repo.base})..@`, '--no-graph', '-T', pendingTemplate], { cwd: repo.path, ignoreWorkingCopy: true }),
      )
      const behind = yield* jj
        .text(['log', '-r', `(@..(${repo.base})) ~ empty()`, '--no-graph', '-T', '"x"'], { cwd: repo.path, ignoreWorkingCopy: true })
        .pipe(
          Effect.map(marks => marks.length),
          Effect.orElseSucceed(() => null),
        )

      return { ...pending, behind }
    }).pipe(Effect.orElseSucceed((): RepoFacts => ({ pending: null, conflicted: 0, undescribed: 0, behind: null, changedAt: null })))

  const withRepos = (workspace: Workspace) =>
    workspace.vcs === 'multi' ? Effect.map(store.repos(workspace.thread), repos => ({ ...workspace, repos })) : Effect.succeed(workspace)

  /**
   * Who is working, who waits on the person, whose removal is taking the workspace apart, and whose last removal failed:
   * `unknown` when neither the runs nor the questions plugin answered.
   */
  const activity = Effect.gen(function* () {
    const kernel = yield* Kernel
    // One list of states for every run a row reads, the removal's own included: a removal the list left out would read as a
    // workspace at rest.
    const runs = yield* kernel.invoke(runsList, { states: [...workspaceRemovalInFlight], limit: 1000 }).pipe(Effect.option)
    // Each thread's newest removal, whatever state it reached. A failure says why a record is still here only while no removal
    // came after it: one that went through, and the record the thread got afterwards, are not that failure (`rowOf` gates it
    // on the record's own `createdAt`). Every state is asked for — leaving out `completed` would bring old failures back.
    const newest = yield* kernel.invoke(runsList, { kind: workspaceRemovalKind, perThread: 1, limit: 1000 }).pipe(Effect.option)
    const questions = yield* kernel.invoke(questionsList, { status: 'open', limit: 200 }).pipe(Effect.option)

    const working = new Set<string>()
    const waiting = new Map<string, 'question' | 'approval'>()
    const removals = new Map<string, { readonly runId: string; readonly startedAt: number }>()
    const removalFailures = new Map<string, { readonly runId: string; readonly startedAt: number; readonly message: string }>()
    for (const run of runs._tag === 'Some' ? runs.value : []) {
      if (run.threadId === null) continue
      // A removal is not an agent at work: the row says it is being deleted instead (LandingModel.classify).
      if (run.kind === workspaceRemovalKind) {
        if (!removals.has(run.threadId)) removals.set(run.threadId, { runId: run.runId, startedAt: run.createdAt })
        continue
      }
      // `waiting` and `paused` rest: they work nothing, and only the two states above say the thread is busy.
      if (run.state === 'waitingApproval') waiting.set(run.threadId, 'approval')
      else if (run.state === 'queued' || run.state === 'running') working.add(run.threadId)
    }
    for (const run of newest._tag === 'Some' ? newest.value : [])
      if (run.threadId !== null && run.state === 'failed' && !removalFailures.has(run.threadId))
        removalFailures.set(run.threadId, { runId: run.runId, startedAt: run.createdAt, message: removalFailureWords(run.reason ?? '') })
    for (const question of questions._tag === 'Some' ? questions.value : []) if (question.threadId !== null) waiting.set(question.threadId, 'question')
    return { working, waiting, removals, removalFailures, known: runs._tag === 'Some' || questions._tag === 'Some' }
  })

  type Live = Effect.Success<typeof activity>

  /** One workspace's row: its repositories read, its thread's runs and questions, then one classification. */
  const rowOf = (recorded: Workspace, live: Live, staleAfterDays: number) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const now = yield* Clock.currentTimeMillis
      const workspace = yield* withRepos(recorded)
      const missing = !(yield* fs.exists(workspace.path).pipe(Effect.orElseSucceed(() => false)))
      const perRepo = missing ? [] : yield* Effect.forEach(workspaceRepos(workspace), repoFacts, { concurrency: 1 })
      const behinds = perRepo.map(each => each.behind)
      const pendings = perRepo.map(each => each.pending)
      const times = perRepo.flatMap(each => (each.changedAt === null ? [] : [each.changedAt]))
      const facts: LandingFacts = {
        pending: missing || pendings.includes(null) ? null : pendings.reduce<number>((sum, each) => sum + (each ?? 0), 0),
        conflicted: perRepo.reduce((sum, each) => sum + each.conflicted, 0),
        undescribed: perRepo.reduce((sum, each) => sum + each.undescribed, 0),
        behind: behinds.length === 0 || behinds.includes(null) ? null : behinds.reduce<number>((sum, each) => sum + (each ?? 0), 0),
        changedAt: times.length === 0 ? null : Math.max(...times),
        missing,
        working: live.working.has(workspace.thread),
        waiting: live.waiting.get(workspace.thread) ?? null,
        removing: live.removals.get(workspace.thread)?.runId ?? null,
      }
      const base = baseBookmarkName(workspace.base)
      const verdict = LandingModel.classify({ facts, now, staleAfterDays, base })
      const removal = live.removals.get(workspace.thread)
      // A removal still on its way says that; one that failed says why the record is still here. Only one of the two, and a
      // failure only for the record it kept: one that started before this workspace was made is about the record before it.
      const failedRemoval = live.removalFailures.get(workspace.thread)
      const removalFailure = removal === undefined && failedRemoval !== undefined && failedRemoval.startedAt >= workspace.createdAt ? failedRemoval : undefined
      const title = yield* kernel.invoke(threadsGet, { thread: workspace.thread }).pipe(
        Effect.map(thread => thread.title),
        Effect.orElseSucceed(() => ''),
      )

      return {
        thread: workspace.thread,
        title,
        workspace: workspace.name,
        path: workspace.path,
        base,
        pending: facts.pending,
        behind: facts.behind,
        state: verdict.state,
        reason: verdict.reason,
        changedAt: facts.changedAt,
        ...(removal === undefined ? {} : { removal }),
        ...(removalFailure === undefined ? {} : { removalFailure: { runId: removalFailure.runId, message: removalFailure.message } }),
      } satisfies LandingRow
    })

  const board = (input: { readonly project?: string | undefined; readonly staleAfterDays?: number | undefined }) =>
    Effect.gen(function* () {
      const staleAfterDays = input.staleAfterDays ?? defaultStaleAfterDays
      const workspaces = yield* store.list(input.project)
      const live = yield* activity
      const auto = yield* store.autoLand()
      const rows = yield* Effect.forEach(
        workspaces,
        recorded => Effect.map(rowOf(recorded, live, staleAfterDays), row => ({ project: recorded.project, row })),
        { concurrency: readConcurrency },
      )

      const byProject = Map.groupBy(rows, entry => entry.project)
      const projects = [...byProject].map(([project, entries]): LandingProject => {
        const ordered = LandingModel.order(entries.map(entry => entry.row))
        return { project, name: projectName(project), counts: LandingModel.counts(ordered), autoLand: auto.has(project), rows: ordered }
      })
      return { projects: LandingModel.orderProjects(projects), activity: live.known ? ('known' as const) : ('unknown' as const) }
    })

  const landReady = (input: { readonly thread: string; readonly checkedCommit: string }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const recorded = yield* store.get(input.thread)
      const skipped = (note: string) => ({ outcome: 'skipped' as const, note })
      if (!(yield* store.autoLand()).has(recorded.project)) return skipped(`Auto is off for ${projectName(recorded.project)}.`)
      const current = yield* kernel.invoke(workspacesRevision, { thread: input.thread }).pipe(Effect.option)
      if (current._tag === 'None' || current.value.commitId !== input.checkedCommit)
        return skipped('The checks passed on an older revision than the workspace holds now.')
      // The caller is this thread's own stop hook: its turn is ending, so it does not count as working.
      const live = yield* activity
      live.working.delete(input.thread)
      const row = yield* rowOf(recorded, live, defaultStaleAfterDays)
      if (row.state !== 'ready') return skipped(row.reason === '' ? `It is ${row.state}, not ready.` : row.reason)
      if (Option.isNone(yield* Effect.option(kernel.operation('landing.enqueue'))))
        return skipped('It did not land: the landing queue is not loaded; enable integration-queue so Auto can enqueue landings.')
      const enqueued = yield* Effect.result(kernel.invokeEncoded('landing.enqueue', { source: 'thread', thread: input.thread }))
      if (enqueued._tag === 'Failure') return skipped(`It did not land: landing.enqueue failed (${enqueued.failure._tag}).`)
      const decoded = yield* Effect.result(decodeEnqueuedLanding(enqueued.success))
      if (decoded._tag === 'Failure' || decoded.success.integration === null) return skipped('It did not land: landing.enqueue answered no integration entry.')
      const entry = decoded.success.integration
      // The owner hears about it when the queue completes the landing: this call only knows the entry it queued.
      yield* deps.announceAutoLanding({
        entryId: entry.id,
        thread: input.thread,
        project: recorded.project,
        name: projectName(recorded.project),
        title: row.title === '' ? row.workspace : row.title,
        base: row.base,
        changeId: current.value.changeId,
      })

      return {
        outcome: 'queued' as const,
        note: `Queued integration ${entry.id.slice(0, 8)} (${entry.status}) for ${row.base}; read it with \`notre integrations list ${input.thread}\`.`,
      }
    })

  return [
    contribute(workspacesLanding).impl({ name: 'workspace', strength: 'default', run: input => board(input) }),
    contribute(workspacesAutoLand).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          yield* store.setAutoLand({ project: input.project, enabled: input.enabled, at: yield* Clock.currentTimeMillis })

          return { project: input.project, enabled: input.enabled }
        }),
    }),
    contribute(workspacesLandReady).impl({ name: 'workspace', strength: 'default', run: input => landReady(input) }),
    contribute(workspacesLandAll).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const read = yield* board({ project: input.project })
          const ready = read.projects.flatMap(project => project.rows).filter(row => row.state === 'ready')
          if (input.confirm !== true)
            return {
              project: input.project,
              outcomes: ready.map((row): LandAllOutcome => ({
                thread: row.thread,
                title: row.title,
                outcome: 'planned',
                note: `Lands ${row.pending ?? 'its revisions'} onto ${row.base}`,
              })),
            }
          // One after the other, oldest change first: the queue lands them in the order they were queued, each rebased onto
          // the base the one before it moved.
          const queueLoaded = Option.isSome(yield* Effect.option(kernel.operation('landing.enqueue')))
          const outcomes = yield* Effect.forEach(
            ready.toReversed(),
            row =>
              Effect.gen(function* () {
                const failed = (note: string): LandAllOutcome => ({ thread: row.thread, title: row.title, outcome: 'failed', note })
                if (!queueLoaded) return failed(queueOff)
                const enqueued = yield* Effect.result(kernel.invokeEncoded('landing.enqueue', { source: 'thread', thread: row.thread }))
                if (enqueued._tag === 'Failure')
                  return failed(
                    'hint' in enqueued.failure && typeof enqueued.failure.hint === 'string'
                      ? enqueued.failure.hint
                      : `It did not queue: landing.enqueue failed (${enqueued.failure._tag}).`,
                  )
                const decoded = yield* Effect.result(decodeEnqueuedLanding(enqueued.success))
                if (decoded._tag === 'Failure' || decoded.success.integration === null)
                  return failed('It did not queue: landing.enqueue answered no integration entry.')
                const entry = decoded.success.integration

                return {
                  thread: row.thread,
                  title: row.title,
                  outcome: 'queued' as const,
                  note: `Queued for ${row.base}; the queue holds it as ${entry.status}.`,
                }
              }),
            { concurrency: 1 },
          )

          return { project: input.project, outcomes }
        }),
    }),
  ]
}
