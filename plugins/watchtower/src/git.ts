import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, Option, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { Commit } from './contracts.ts'

/** A command that could not run or exited non-zero. Scans turn it into a source warning; it never fails a scan. */
export class CommandFailed extends Schema.TaggedError<CommandFailed>()('CommandFailed', {
  command: Schema.String,
  exitCode: Schema.Int,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Check that the command is installed and the source is reachable; the scan reports it as a warning and continues.'),
    ),
  ),
}) {}

/** `--help` pages and git logs are small; past the cap an answer is refused, never read in part. */
const maxOutputBytes = 512 * 1024

export interface CommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/** Cut halfway these leave a lock or a half checkout behind, so past the timeout only the scan moves on. */
const gitWrites = new Set(['checkout', 'clone', 'fetch', 'merge', 'pull', 'reset', 'update-ref'])

/** Runs executables without a shell, with a timeout, through Effect's `ChildProcess`. */
export interface Runner {
  readonly run: (command: string, args: ReadonlyArray<string>, cwd?: string) => Effect.Effect<CommandResult, CommandFailed>
  /** stdout of a command that must exit 0. */
  readonly text: (command: string, args: ReadonlyArray<string>, cwd?: string) => Effect.Effect<string, CommandFailed>
}

export const makeRunner = Effect.fn('runner make')(function* (options: {
  readonly timeoutMs: number
  readonly environment?: Readonly<Record<string, string | undefined>>
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  // A git that waits on a credential prompt would hang a scheduled scan until the timeout. `extendEnv` merges these over
  // the inherited environment, so no adapter reads the host's variables here.
  const env = { GIT_TERMINAL_PROMPT: '0', ...options.environment }
  const run = (command: string, args: ReadonlyArray<string>, cwd?: string): Effect.Effect<CommandResult, CommandFailed> => {
    const line = [command, ...args].join(' ')
    const failed = (message: string) => new CommandFailed({ command: line, exitCode: -1, message })
    const writes = command === 'git' && gitWrites.has(args[0] ?? '')

    return captureProcess({ command, args, cwd, env, timeout: options.timeoutMs, maxBytes: maxOutputBytes, writes }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError(error => failed(error.message)),
      Effect.flatMap(({ exitCode, stdout, stderr, timedOut }) => {
        if (timedOut) return Effect.fail(failed(`did not finish within ${options.timeoutMs} ms`))
        return exitCode === null ? Effect.fail(failed('was ended by a signal')) : Effect.succeed({ stdout, stderr, exitCode })
      }),
    )
  }
  const text = (command: string, args: ReadonlyArray<string>, cwd?: string) =>
    Effect.flatMap(run(command, args, cwd), result =>
      result.exitCode === 0
        ? Effect.succeed(result.stdout)
        : Effect.fail(
            new CommandFailed({
              command: [command, ...args].join(' '),
              exitCode: result.exitCode,
              message: result.stderr.replace(/\s+/g, ' ').trim().slice(0, 300),
            }),
          ),
    )
  const runner: Runner = { run, text }
  return runner
})

const field = '\u001f'
const record = '\u001e'

const parseLog = (output: string): ReadonlyArray<Commit> =>
  output
    .split(record)
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
    .flatMap(entry => {
      const [hash, at, author, subject] = entry.split(field)
      return hash === undefined || at === undefined || author === undefined || subject === undefined ? [] : [{ hash, at, author, subject }]
    })

/**
 * Read-only git: clone/fetch into watchtower's own cache, read heads and logs, and move a reference copy the source
 * marks `refreshLocal` to its remote's tip. Never pushes; never moves a checkout with local changes.
 */
export const makeGit = (runner: Runner) => {
  const git = (args: ReadonlyArray<string>, cwd?: string) => runner.text('git', args, cwd)

  const head = (directory: string) =>
    git(['rev-parse', 'HEAD'], directory).pipe(
      Effect.map(output => output.trim()),
      Effect.option,
      Effect.map(Option.getOrNull),
    )

  /** Clones `repo` into `directory`, or fetches and moves the cache's detached HEAD to the remote default branch. */
  const sync = (options: { readonly repo: string; readonly directory: string; readonly exists: boolean }) =>
    (options.exists
      ? Effect.andThen(
          git(['fetch', '--quiet', '--prune', 'origin'], options.directory),
          git(['checkout', '--quiet', '--force', '--detach', 'origin/HEAD'], options.directory),
        )
      : git(['clone', '--quiet', '--filter=blob:none', options.repo, options.directory])
    ).pipe(Effect.asVoid, Effect.withSpan('watchtower git sync', { attributes: { directory: options.directory, clone: !options.exists } }))

  /**
   * Fetches the remote's default branch (`origin HEAD`, at depth 50 for a shallow copy) into a reference checkout and
   * checks it out detached. Fails, without fetching, when the checkout has uncommitted or untracked changes.
   */
  const refresh = (directory: string) =>
    Effect.gen(function* () {
      const changes = yield* git(['status', '--porcelain'], directory)
      if (changes.trim().length > 0)
        return yield* Effect.fail(new CommandFailed({ command: `git -C ${directory} status`, exitCode: 0, message: 'has uncommitted changes' }))
      const shallow = (yield* git(['rev-parse', '--is-shallow-repository'], directory)).trim() === 'true'
      yield* git(['fetch', '--quiet', ...(shallow ? ['--depth', '50'] : []), 'origin', 'HEAD'], directory)
      yield* git(['checkout', '--quiet', '--detach', 'FETCH_HEAD'], directory)
    }).pipe(Effect.withSpan('watchtower git refresh', { attributes: { directory } }))

  const hasCommit = (directory: string, hash: string) =>
    runner.run('git', ['cat-file', '-e', `${hash}^{commit}`], directory).pipe(
      Effect.map(result => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    )

  /**
   * Commits in `to` that `from` does not have, newest first, at most `max`. Without a usable `from` (first scan, or a
   * rewritten history) it returns the newest `max` commits and says so.
   */
  const commitsBetween = (options: { readonly directory: string; readonly from: string | null; readonly to: string; readonly max: number }) =>
    Effect.gen(function* () {
      if (options.from === options.to) return { commits: [], rewritten: false }
      const known = options.from !== null && (yield* hasCommit(options.directory, options.from))
      const range = known && options.from !== null ? [`${options.from}..${options.to}`] : [options.to]
      const output = yield* git(['log', `--max-count=${options.max}`, `--format=%H${field}%cI${field}%an${field}%s${record}`, ...range], options.directory)

      return { commits: parseLog(output), rewritten: options.from !== null && !known }
    })

  return { head, sync, refresh, commitsBetween }
}
