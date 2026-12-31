import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { Duration, Effect, Option, type PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CheckpointRepoFailed, type FileChange } from './contracts.ts'

/** What a read may answer, like the jj adapter's runner: the changed files of a large repository pass 64 KiB. */
const output = boundedOutput({ maxBytes: 4 * 1024 * 1024 })
/** stderr is a message for a person: its end says why. */
const report = boundedOutput({ maxBytes: 64 * 1024 })

interface GitResult {
  readonly stdout: string
  /** stdout passed its bound, so its start is gone. */
  readonly cut: boolean
  readonly stderr: string
  readonly exitCode: number
}

export interface GitOptions {
  /** The executable; `git` on `PATH` by default. */
  readonly command?: string
  /** Extra environment on top of the host's, for example `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL`. */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** A command still running after this long is killed; default 60 s. */
  readonly timeoutMs?: number
}

interface GitCheckpointState {
  /** Git has no operation log: null, kept so the checkpoint row has the same shape as the jj one. */
  readonly operationId: null
  /** A commit hash is Git's stable name for one revision. */
  readonly changeId: string
  /** The commit id `checkpoints.rewind` restores the working tree from. */
  readonly commitId: string
}

export interface Git {
  readonly state: (cwd: string) => Effect.Effect<GitCheckpointState, CheckpointRepoFailed>
  /** Files that differ from `fromCommit` in the working copy, untracked and deleted ones included. */
  readonly diff: (cwd: string, fromCommit: string) => Effect.Effect<ReadonlyArray<FileChange>, CheckpointRepoFailed>
  /** The unified patch of the tracked changes since `fromCommit`; untracked files are listed but absent from it. */
  readonly patch: (cwd: string, fromCommit: string) => Effect.Effect<string, CheckpointRepoFailed>
  /** Puts every tracked file back at `commit` and removes files that appeared after it. */
  readonly restore: (cwd: string, commit: string) => Effect.Effect<void, CheckpointRepoFailed>
  /** Whether the working copy holds an unresolved merge or rebase. */
  readonly conflicted: (cwd: string) => Effect.Effect<boolean, CheckpointRepoFailed>
}

/**
 * Runs the installed `git` through Effect's `ChildProcess` (never a shell), with bounded output and a timeout.
 * Ported in shape from this plugin's jj adapter: it needs its own error type and timeout, and the package boundary
 * keeps it here rather than importing @notrecode/workspace's implementation.
 */
export const makeGit = Effect.fn('git make')(function* (options: GitOptions = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const command = options.command ?? 'git'
  const timeoutMs = options.timeoutMs ?? 60_000
  const env = options.environment ?? {}
  const commandLine = (args: ReadonlyArray<string>) => [command, ...args].join(' ')

  const failure = (args: ReadonlyArray<string>, exitCode: number, stderr: string, hint: string) =>
    new CheckpointRepoFailed({ command: commandLine(args), exitCode, stderr, hint })

  const spawned = (args: ReadonlyArray<string>, cwd: string): Effect.Effect<GitResult, CheckpointRepoFailed> =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, env, extendEnv: true, stdin: 'ignore', forceKillAfter: '1 second' }))
        return yield* Effect.all([handle.exitCode, output.captureTail(handle.stdout), report.capture(handle.stderr)], { concurrency: 'unbounded' }).pipe(
          Effect.map(([exitCode, stdout, stderr]): GitResult => ({ stdout: stdout.text, cut: stdout.truncated, stderr, exitCode: Number(exitCode) })),
        )
      }),
    ).pipe(
      Effect.mapError((error: PlatformError.PlatformError) =>
        failure(args, -1, error.message, 'Check that `git` is installed (`git --version`) and that the repository folder exists.'),
      ),
    )

  /** A restore (`reset`, `clean`) is left to finish past its deadline: cut halfway, the folder is neither state. */
  const run = (args: ReadonlyArray<string>, cwd: string): Effect.Effect<GitResult, CheckpointRepoFailed> =>
    (args[0] === 'reset' || args[0] === 'clean'
      ? ToCompletion.within(spawned(args, cwd), Duration.millis(timeoutMs))
      : Effect.timeoutOption(spawned(args, cwd), Duration.millis(timeoutMs))
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                args,
                -1,
                '',
                `Git did not finish within ${timeoutMs} ms; raise the plugin's \`timeoutMs\` or run the command in a terminal to see what it waits on.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
      Effect.withSpan(`checkpoints git ${args[0] ?? 'run'}`, { attributes: { cwd } }),
    )

  const text = (args: ReadonlyArray<string>, cwd: string) =>
    Effect.flatMap(run(args, cwd), result => {
      // A list without its start would read as every changed file, or as no conflict. A restore already happened, and a
      // patch is shown with its cut (`clipPatch`).
      if (result.cut && result.exitCode === 0 && (args.includes('--name-status') || args[0] === 'ls-files' || args[0] === 'status'))
        return Effect.fail(
          failure(
            args,
            0,
            '',
            'Git printed more than the 4 MiB read here, so files would be missing from the answer. Run the command in a terminal to see all of it.',
          ),
        )

      return result.exitCode === 0
        ? Effect.succeed(result.stdout.trim())
        : Effect.fail(
            failure(
              args,
              result.exitCode,
              result.stderr,
              'The repository may need a commit, or the folder may not be a working tree; run the command in a terminal for the full output.',
            ),
          )
    })

  const status = (cwd: string) => text(['status', '--porcelain'], cwd)

  return {
    state: (cwd: string) =>
      Effect.gen(function* () {
        const commitId = yield* text(['rev-parse', 'HEAD'], cwd)

        return { operationId: null, changeId: commitId, commitId } satisfies GitCheckpointState
      }),
    diff: (cwd: string, fromCommit: string) =>
      Effect.gen(function* () {
        // `git diff <commit>` covers commits made since the checkpoint plus the working-copy edits of tracked files;
        // untracked files are listed separately because a diff never shows them.
        const tracked = yield* text(['diff', '--name-status', fromCommit, '--'], cwd)
        const changes: Array<FileChange> = tracked
          .split('\n')
          .map(line => line.trimEnd())
          .filter(line => line.length > 1)
          .map(line => {
            const [code = 'M', ...rest] = line.split('\t')
            const path = rest.at(-1) ?? ''
            return { path, change: code.startsWith('A') ? 'added' : code.startsWith('D') ? 'removed' : 'modified' } satisfies FileChange
          })
        const untracked = yield* text(['ls-files', '--others', '--exclude-standard'], cwd)

        for (const path of untracked
          .split('\n')
          .map(entry => entry.trim())
          .filter(entry => entry.length > 0))
          changes.push({ path, change: 'added' })
        return changes.sort((left, right) => left.path.localeCompare(right.path))
      }),
    patch: (cwd: string, fromCommit: string) => text(['diff', fromCommit, '--'], cwd),
    restore: (cwd: string, commit: string) =>
      Effect.asVoid(
        Effect.gen(function* () {
          yield* text(['reset', '--hard', commit], cwd)
          // Untracked files appeared after the checkpoint, so the tree it recorded did not have them. Ignored files stay:
          // they are not part of the snapshot either.
          yield* text(['clean', '-fdq'], cwd)
        }),
      ),
    conflicted: (cwd: string) => Effect.map(status(cwd), output => /^(UU|AA|DD|AU|UA|DU|UD) /mu.test(output)),
  } satisfies Git
})
