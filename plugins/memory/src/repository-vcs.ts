import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { Duration, Effect, Option } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import type { MovingNote } from './store.ts'

const output = boundedOutput({ maxBytes: 4 * 1024 * 1024 })

/** The version-control reads `memory.reconcile` makes on a moving note's repository: no shell, bounded output, a timeout; jj runs without pager or color, since its output is parsed. */
export class RepositoryVcs {
  private static readonly run = (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] | undefined
    readonly command: 'git' | 'jj'
    readonly args: ReadonlyArray<string>
    readonly cwd: string
  }): Effect.Effect<Option.Option<string>> => {
    if (input.spawner === undefined) return Effect.succeed(Option.none())
    const spawner = input.spawner
    return Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(input.command, input.command === 'jj' ? ['--no-pager', '--color=never', ...input.args] : input.args, {
            cwd: input.cwd,
            extendEnv: true,
            stdin: 'ignore',
            forceKillAfter: '1 second',
          }),
        )
        const [exitCode, stdout] = yield* Effect.all([handle.exitCode, output.capture(handle.stdout)], { concurrency: 'unbounded' })
        if (Number(exitCode) !== 0) return undefined

        return stdout
      }),
    ).pipe(
      Effect.timeoutOption(Duration.seconds(30)),
      Effect.orElseSucceed(() => Option.none<string | undefined>()),
      Effect.map(option => (Option.isSome(option) && option.value !== undefined ? Option.some(option.value) : Option.none())),
    )
  }

  private static readonly trimmed = (text: string): string | undefined => {
    const value = text.trim()
    return value.length === 0 ? undefined : value
  }

  /** The commit of the default branch: `origin/HEAD` else `HEAD` for git, the `main` bookmark else `trunk()` for jj. */
  static readonly defaultBranchCommit = (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] | undefined
    readonly vcs: MovingNote['vcs']
    readonly repository: string
  }): Effect.Effect<Option.Option<string>> =>
    Effect.gen(function* () {
      if (input.vcs === 'git') {
        const origin = yield* RepositoryVcs.run({
          spawner: input.spawner,
          command: 'git',
          args: ['rev-parse', '--verify', '--quiet', 'origin/HEAD^{commit}'],
          cwd: input.repository,
        })
        if (Option.isSome(origin)) {
          const commit = RepositoryVcs.trimmed(origin.value)
          if (commit !== undefined) return Option.some(commit)
        }
      } else {
        const main = yield* RepositoryVcs.run({
          spawner: input.spawner,
          command: 'jj',
          args: ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'],
          cwd: input.repository,
        })
        if (Option.isSome(main)) {
          const commit = RepositoryVcs.trimmed(main.value)
          if (commit !== undefined) return Option.some(commit)
        }
      }
      const fallback =
        input.vcs === 'git'
          ? yield* RepositoryVcs.run({
              spawner: input.spawner,
              command: 'git',
              args: ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
              cwd: input.repository,
            })
          : yield* RepositoryVcs.run({
              spawner: input.spawner,
              command: 'jj',
              args: ['log', '--no-graph', '-r', 'trunk()', '-T', 'commit_id'],
              cwd: input.repository,
            })
      if (Option.isNone(fallback)) return Option.none()
      const commit = RepositoryVcs.trimmed(fallback.value)

      return commit === undefined ? Option.none() : Option.some(commit)
    })

  /** What the default branch holds at `row.path`, or `None` when the path is absent or the repository unreadable. */
  static readonly mainContent = (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] | undefined
    readonly row: MovingNote
  }): Effect.Effect<Option.Option<string>> =>
    Effect.gen(function* () {
      const commit = yield* RepositoryVcs.defaultBranchCommit({
        spawner: input.spawner,
        vcs: input.row.vcs,
        repository: input.row.repository,
      })
      if (Option.isNone(commit)) return Option.none()
      return yield* RepositoryVcs.run({
        spawner: input.spawner,
        command: input.row.vcs === 'git' ? 'git' : 'jj',
        args: input.row.vcs === 'git' ? ['cat-file', 'blob', `${commit.value}:${input.row.path}`] : ['file', 'show', '-r', commit.value, input.row.path],
        cwd: input.row.repository,
      })
    })

  /** Whether the row's revision still resolves, and the commit id it points at now (the heartbeat baseline). */
  static readonly revisionState = (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] | undefined
    readonly row: MovingNote
  }): Effect.Effect<Option.Option<{ readonly commitId: string }>> =>
    Effect.gen(function* () {
      if (input.row.vcs === 'git') {
        const found = yield* RepositoryVcs.run({
          spawner: input.spawner,
          command: 'git',
          args: ['rev-parse', '--verify', input.row.revision],
          cwd: input.row.repository,
        })
        if (Option.isNone(found)) return Option.none()
        const commitId = RepositoryVcs.trimmed(found.value)
        return commitId === undefined ? Option.none() : Option.some({ commitId })
      }
      // A jj row stores a change id: a divergent change id has several revisions, which `jj log -r <id>` refuses,
      // and `latest(change_id(...))` resolves one so its commit id is stored alone, never concatenated.
      const revision = `latest(change_id(${input.row.revision}))`
      const change = yield* RepositoryVcs.run({
        spawner: input.spawner,
        command: 'jj',
        args: ['log', '--no-graph', '-r', revision, '-T', 'change_id'],
        cwd: input.row.repository,
      })
      if (Option.isNone(change)) return Option.none()
      const changeId = RepositoryVcs.trimmed(change.value)
      if (changeId === undefined) return Option.none()
      const commit = yield* RepositoryVcs.run({
        spawner: input.spawner,
        command: 'jj',
        args: ['log', '--no-graph', '-r', revision, '-T', 'commit_id'],
        cwd: input.row.repository,
      })
      const commitId = Option.isSome(commit) ? (RepositoryVcs.trimmed(commit.value) ?? '') : ''

      return Option.some({ commitId })
    })

  /** The commit id of a revision at apply time, for the heartbeat baseline. */
  static readonly commitIdAt = (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] | undefined
    readonly vcs: MovingNote['vcs']
    readonly repository: string
    readonly revision: string
  }): Effect.Effect<Option.Option<string>> =>
    Effect.gen(function* () {
      const found = yield* RepositoryVcs.run({
        spawner: input.spawner,
        command: input.vcs === 'git' ? 'git' : 'jj',
        args: input.vcs === 'git' ? ['rev-parse', '--verify', input.revision] : ['log', '--no-graph', '-r', input.revision, '-T', 'commit_id'],
        cwd: input.repository,
      })
      if (Option.isNone(found)) return Option.none()
      const commitId = RepositoryVcs.trimmed(found.value)

      return commitId === undefined ? Option.none() : Option.some(commitId)
    })
}
