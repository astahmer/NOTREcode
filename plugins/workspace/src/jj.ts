import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { Duration, Effect, Option, type PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { JjCommandFailed, type Revision } from './contracts.ts'
import { explainJjStderr } from './jj-stderr.ts'

/** Keeps a command's output bounded: JJ can print a lot for a large repository. */
const maxOutputBytes = 64 * 1024

/**
 * Every call carries these: JJ pages and colors when it thinks it writes to a terminal, and a scripted call is never one.
 * The output of most calls is parsed, so a pager or an escape sequence would corrupt it.
 */
const globalArgs = ['--no-pager', '--color=never']

const materializesTree = (args: ReadonlyArray<string>) => (args[0] === 'workspace' && args[1] === 'add') || (args[0] === 'sparse' && args[1] === 'reset')

/**
 * The commands whose only effect is to read: everything else (a new revision, a describe, a bookmark, a fetch, a push, an
 * undo, a workspace add, a rebase, a squash, a restore) writes the repository and its refs. A command is the first word
 * after the global flags, so a caller's `--ignore-working-copy` does not hide it. The list is the short one on purpose:
 * a command nobody listed here — a new one, or one jj grows — is a write, which is the safe way round.
 */
export const readsOnly = (args: ReadonlyArray<string>, runOptions: Pick<JjRunOptions, 'ignoreWorkingCopy'> = {}) => {
  const [command = '', subcommand = ''] = args.filter(arg => !arg.startsWith('-'))
  // `log`, `diff`, `status` and `show` only read when they are told to skip the snapshot: without it they snapshot the
  // working copy and import git refs first, which writes, so they run to their end like any other write.
  if (command === 'log' || command === 'diff' || command === 'status' || command === 'show')
    return runOptions.ignoreWorkingCopy === true || args.includes('--ignore-working-copy')
  if (command === 'cat' || command === 'version') return true
  if (command === 'file') return subcommand === 'show' || subcommand === 'list'
  if (command === 'git') return subcommand === 'root' || subcommand === 'remote'
  if (command === 'config') return subcommand === 'get' || subcommand === 'path' || subcommand === 'list'
  if (command === 'bookmark' || command === 'workspace' || command === 'sparse' || command === 'op')
    return subcommand === 'list' || subcommand === 'root' || subcommand === 'log'

  return false
}

export const commandText = (error: { readonly stderr: string; readonly hint: string }) => error.stderr.trim() || error.hint

// One line per revision, tab-separated; the description keeps its own tabs as the last field.
const revisionTemplate = String.raw`change_id ++ "\t" ++ commit_id.short() ++ "\t" ++ if(conflict, "conflict", "clear") ++ "\t" ++ if(empty, "empty", "content") ++ "\t" ++ diff.stat().files().len() ++ "\t" ++ diff.stat().total_added() ++ "\t" ++ diff.stat().total_removed() ++ "\t" ++ description.first_line() ++ "\n"`

/** Full change id: unique, stable across rewrites, and accepted in revsets. */
const changeIdTemplate = 'change_id'

const parseRevision = (line: string): Revision | undefined => {
  const [changeId, commitId, conflict, emptiness, files, additions, deletions, ...description] = line.split('\t')
  if (
    changeId === undefined ||
    commitId === undefined ||
    conflict === undefined ||
    emptiness === undefined ||
    files === undefined ||
    additions === undefined ||
    deletions === undefined
  )
    return undefined
  return {
    changeId,
    commitId,
    description: description.join('\t'),
    conflicted: conflict === 'conflict',
    empty: emptiness === 'empty',
    stats: { files: Number(files) || 0, additions: Number(additions) || 0, deletions: Number(deletions) || 0 },
  }
}

interface JjResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export interface JjRunOptions {
  readonly cwd: string
  /**
   * Overrides `maxOutputBytes` for this call. `jj file list` on a monorepo prints far more paths than the default bound,
   * and a silently truncated list would read as "these files are not tracked".
   */
  readonly maxOutputBytes?: number
  /**
   * Reads JJ's last snapshot instead of taking a new one (`--ignore-working-copy`). A read of history, bookmarks,
   * another workspace's revisions or a frozen revision answers the same either way, and skipping the snapshot keeps it
   * out of the repository's operation log: eight reads that snapshot are eight operations serialized on the repo lock
   * (the Workspaces panel took 5.9 s that way, 0.44 s with this). A read that must see edits no JJ command has recorded
   * yet keeps the snapshot, and it is the first read of its request: the reads after it pass this.
   */
  readonly ignoreWorkingCopy?: boolean
}

export interface JjOptions {
  /** The executable; `jj` on `PATH` by default. */
  readonly command?: string
  /** Extra environment on top of the host's, for example `JJ_USER` / `JJ_EMAIL` on a machine without a JJ identity. */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** Ordinary command deadline, default 60 s. A workspace checkout waits for the scoped process. */
  readonly timeoutMs?: number
}

export interface Jj {
  /** Runs JJ and returns its trimmed stdout; a nonzero exit is a `JjCommandFailed`. */
  readonly text: (args: ReadonlyArray<string>, options: JjRunOptions) => Effect.Effect<string, JjCommandFailed>
  /**
   * Runs JJ and returns its stdout exactly as it printed it. A command whose output *is* data — `jj file show`, which
   * hands back a file's bytes — must not be trimmed: a trailing newline is part of the file.
   */
  readonly raw: (args: ReadonlyArray<string>, options: JjRunOptions) => Effect.Effect<string, JjCommandFailed>
  /** Runs JJ and returns both streams, trimmed and joined: a write (`jj git fetch`, `jj undo`) reports on stderr. */
  readonly report: (args: ReadonlyArray<string>, options: JjRunOptions) => Effect.Effect<string, JjCommandFailed>
  /** `jj log` of a revset in JJ's order (newest first). */
  readonly log: (revset: string, options: JjRunOptions) => Effect.Effect<ReadonlyArray<Revision>, JjCommandFailed>
  /** The full change id of one revision. */
  readonly changeId: (revset: string, options: JjRunOptions) => Effect.Effect<string, JjCommandFailed>
  /** Files tracked in a revision (`jj file list`), as repository-root-relative POSIX paths. */
  readonly files: (revset: string, options: JjRunOptions) => Effect.Effect<ReadonlyArray<string>, JjCommandFailed>
  /** The repository root that contains a working copy: the base every tracked path is relative to. */
  readonly root: (options: JjRunOptions) => Effect.Effect<string, JjCommandFailed>
}

/**
 * Spawns the installed `jj` through Effect's `ChildProcess` (never a shell), so arguments such as revsets and
 * descriptions are passed verbatim. A failure carries JJ's stderr and a recovery hint.
 */
export const makeJj = Effect.fn('jj make')(function* (options: JjOptions = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const command = options.command ?? 'jj'
  const timeoutMs = options.timeoutMs ?? 60_000
  // The host environment plus these overrides; an `undefined` value removes a host variable.
  const env = options.environment ?? {}
  const commandLine = (args: ReadonlyArray<string>) => [command, ...args].join(' ')
  /** JJ's global flags first, so every command below is scripted and, when asked, snapshot-free. */
  const argv = (args: ReadonlyArray<string>, runOptions: JjRunOptions) =>
    runOptions.ignoreWorkingCopy === true ? [...globalArgs, '--ignore-working-copy', ...args] : [...globalArgs, ...args]

  const failure = (args: ReadonlyArray<string>, exitCode: number, stderr: string, fallback: string) => {
    const explained = explainJjStderr({ stderr, fallback })
    return new JjCommandFailed({
      command: commandLine(args),
      exitCode,
      stderr,
      hint: explained.hint,
      ...(explained.message === '' ? {} : { kind: explained.cause, message: explained.message }),
    })
  }

  const run = (args: ReadonlyArray<string>, runOptions: JjRunOptions): Effect.Effect<JjResult, JjCommandFailed> =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, argv(args, runOptions), { cwd: runOptions.cwd, env, extendEnv: true, stdin: 'ignore', forceKillAfter: '1 second' }),
        )
        const out = boundedOutput({ maxBytes: runOptions.maxOutputBytes ?? maxOutputBytes })
        const err = boundedOutput({ maxBytes: maxOutputBytes })
        return yield* Effect.all([handle.exitCode, out.capture(handle.stdout), err.capture(handle.stderr)], { concurrency: 'unbounded' }).pipe(
          Effect.map(([exitCode, stdout, stderr]): JjResult => ({ stdout, stderr, exitCode: Number(exitCode) })),
        )
      }),
    ).pipe(
      Effect.mapError((error: PlatformError.PlatformError) =>
        failure(args, -1, error.message, 'Check that `jj` is installed (`jj --version`) and that the working directory exists.'),
      ),
      Effect.timeoutOption(materializesTree(args) ? Duration.infinity : Duration.millis(timeoutMs)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                args,
                -1,
                '',
                `JJ did not finish within ${timeoutMs} ms; raise the plugin's \`timeoutMs\` or run the command in a terminal to see what it waits on.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
      Effect.withSpan(`jj ${args[0] ?? 'run'}`, { attributes: { cwd: runOptions.cwd } }),
    )

  /** A write keeps running after its caller goes (`ToCompletion`); a read is the caller's to cut. */
  const runToCompletion = (args: ReadonlyArray<string>, runOptions: JjRunOptions) =>
    readsOnly(args, runOptions) ? run(args, runOptions) : ToCompletion.run(run(args, runOptions))

  const text = (args: ReadonlyArray<string>, runOptions: JjRunOptions) =>
    Effect.flatMap(runToCompletion(args, runOptions), result =>
      result.exitCode === 0
        ? Effect.succeed(result.stdout.trim())
        : Effect.fail(
            failure(
              args,
              result.exitCode,
              result.stderr,
              'Read the stderr message; the repository or revision may need a fetch, a bookmark or a conflict resolution first.',
            ),
          ),
    )

  const report = (args: ReadonlyArray<string>, runOptions: JjRunOptions) =>
    Effect.flatMap(runToCompletion(args, runOptions), result =>
      result.exitCode === 0
        ? Effect.succeed(
            [result.stdout, result.stderr]
              .map(stream => stream.trim())
              .filter(stream => stream.length > 0)
              .join('\n'),
          )
        : Effect.fail(
            failure(args, result.exitCode, result.stderr, 'Read the stderr message; the remote may need credentials, or the operation a fetch first.'),
          ),
    )

  const raw = (args: ReadonlyArray<string>, runOptions: JjRunOptions) =>
    Effect.flatMap(run(args, runOptions), result =>
      result.exitCode === 0
        ? Effect.succeed(result.stdout)
        : Effect.fail(
            failure(
              args,
              result.exitCode,
              result.stderr,
              'Read the stderr message; the repository or revision may need a fetch, a bookmark or a conflict resolution first.',
            ),
          ),
    )

  const log = (revset: string, runOptions: JjRunOptions) =>
    Effect.map(text(['log', '--no-graph', '-r', revset, '-T', revisionTemplate], runOptions), output =>
      output
        .split('\n')
        .map(line => line.trimEnd())
        .filter(line => line.length > 0)
        .flatMap(line => {
          const revision = parseRevision(line)
          return revision === undefined ? [] : [revision]
        }),
    )

  const changeId = (revset: string, runOptions: JjRunOptions) => text(['log', '--no-graph', '-r', revset, '-T', changeIdTemplate], runOptions)

  const files = (revset: string, runOptions: JjRunOptions) =>
    Effect.map(text(['file', 'list', '-r', revset], runOptions), output =>
      output
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0),
    )

  const root = (runOptions: JjRunOptions) => text(['root'], runOptions)

  return { text, raw, report, log, changeId, files, root } satisfies Jj
})
