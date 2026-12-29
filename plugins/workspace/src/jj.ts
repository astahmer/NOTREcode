import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { Duration, Effect, Option, type PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { JjBase } from './base.ts'
import { JjCommandFailed, type Revision } from './contracts.ts'
import { makeJjSnapshots } from './jj-snapshots.ts'
import { cutHint } from './cut-output.ts'
import { explainJjStderr } from './jj-stderr.ts'
import type { RevisionsAgainstBase } from './vcs-backend.ts'

/** What a call may answer, unless it sets its own bound: a list of a large repository's revisions or bookmarks passes 64 KiB. */
const maxOutputBytes = 4 * 1024 * 1024
/** stderr is a message for a person: its end says why. */
const maxReportBytes = 64 * 1024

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
  if (command === 'version') return true
  if (command === 'config') return subcommand === 'get' || subcommand === 'path' || subcommand === 'list'
  // Every other command records the working copy and imports git's refs before it answers, a `bookmark list` as much as a
  // `log`: it only reads when it is told to skip that, and runs to its end like any other write when it is not.
  if (runOptions.ignoreWorkingCopy !== true && !args.includes('--ignore-working-copy')) return false
  if (command === 'log' || command === 'diff' || command === 'interdiff' || command === 'status' || command === 'show') return true
  if (command === 'file') return subcommand === 'show' || subcommand === 'list'
  if (command === 'git') return subcommand === 'root' || (subcommand === 'remote' && args.includes('list'))
  if (command === 'bookmark' || command === 'workspace' || command === 'sparse' || command === 'op')
    return subcommand === 'list' || subcommand === 'root' || subcommand === 'log'

  return false
}

/**
 * The reads that record the working copy before they answer, unless told not to: those that can share one recording
 * (`makeJjSnapshots`). A read pinned to an operation records nothing.
 */
const recordsFirst = (args: ReadonlyArray<string>, runOptions: Pick<JjRunOptions, 'ignoreWorkingCopy'>) => {
  if (runOptions.ignoreWorkingCopy === true) return false
  if (args.some(arg => arg === '--ignore-working-copy' || arg.startsWith('--at-op'))) return false
  const [command = '', subcommand = ''] = args

  return (
    command === 'log' ||
    command === 'diff' ||
    command === 'status' ||
    command === 'show' ||
    (command === 'op' && subcommand === 'log') ||
    (command === 'file' && (subcommand === 'list' || subcommand === 'show'))
  )
}

export const commandText = (error: { readonly stderr: string; readonly hint: string }) => error.stderr.trim() || error.hint

// One line per revision, tab-separated; the description keeps its own tabs as the last field.
const revisionTemplate = String.raw`change_id ++ "\t" ++ commit_id.short() ++ "\t" ++ if(conflict, "conflict", "clear") ++ "\t" ++ if(empty, "empty", "content") ++ "\t" ++ diff.stat().files().len() ++ "\t" ++ diff.stat().total_added() ++ "\t" ++ diff.stat().total_removed() ++ "\t" ++ description.first_line() ++ "\n"`

/** The line `logAgainst` prints for each revision of `JjBase.behind`; no tab, so `parseRevision` never reads it as one. */
const behindMark = 'behind'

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

const parseRevisions = (output: string): ReadonlyArray<Revision> =>
  output
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.length > 0)
    .flatMap(line => {
      const revision = parseRevision(line)
      return revision === undefined ? [] : [revision]
    })

interface JjResult {
  readonly stdout: string
  /** stdout passed its bound, so its start is gone. */
  readonly cut: boolean
  readonly stderr: string
  readonly exitCode: number
}

export interface JjRunOptions {
  readonly cwd: string
  /**
   * Overrides the 4 MiB stdout bound for this call: `jj file list` on a monorepo prints far more paths.
   */
  readonly maxOutputBytes?: number
  /**
   * What a read past its bound does. By default it fails: a list without its start would read as "these are all".
   * `tail` answers the end behind a `… (N bytes dropped)` line, for a caller that shows the cut or checks for it.
   */
  readonly whenCut?: 'fail' | 'tail'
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
  /**
   * How long a caller waits, default 60 s. A read is killed past it; a command that may write is left to finish and only
   * its caller stops waiting. A workspace checkout is waited for to its end.
   */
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
  /** A workspace against its base in one command: its revisions above `base` (newest first) and how far it is behind. */
  readonly logAgainst: (base: string, options: JjRunOptions) => Effect.Effect<RevisionsAgainstBase, JjCommandFailed>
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

  const wait = Duration.millis(timeoutMs)
  const leftRunning = `JJ did not finish within ${timeoutMs} ms and is left to finish: another command may hold the repository. Look again in a moment (\`jj op log\` shows when it is done) before you repeat it.`
  const killed = `JJ did not finish within ${timeoutMs} ms; raise the plugin's \`timeoutMs\` or run the command in a terminal to see what it waits on.`
  const answered = (args: ReadonlyArray<string>, hint: string) =>
    Effect.flatMap((answer: Option.Option<JjResult>) =>
      Option.match(answer, { onNone: () => Effect.fail(failure(args, -1, '', hint)), onSome: Effect.succeed }),
    )

  /** The process itself, with no deadline: only its caller has one. */
  const spawned = (args: ReadonlyArray<string>, runOptions: JjRunOptions): Effect.Effect<JjResult, JjCommandFailed> =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, argv(args, runOptions), { cwd: runOptions.cwd, env, extendEnv: true, stdin: 'ignore', forceKillAfter: '1 second' }),
        )
        const out = boundedOutput({ maxBytes: runOptions.maxOutputBytes ?? maxOutputBytes })
        const err = boundedOutput({ maxBytes: maxReportBytes })
        return yield* Effect.all([handle.exitCode, out.captureTail(handle.stdout), err.capture(handle.stderr)], { concurrency: 'unbounded' }).pipe(
          Effect.map(([exitCode, stdout, stderr]): JjResult => ({ stdout: stdout.text, cut: stdout.truncated, stderr, exitCode: Number(exitCode) })),
        )
      }),
    ).pipe(
      Effect.mapError((error: PlatformError.PlatformError) =>
        failure(args, -1, error.message, 'Check that `jj` is installed (`jj --version`) and that the working directory exists.'),
      ),
      Effect.withSpan(`jj ${args[0] ?? 'run'}`, { attributes: { cwd: runOptions.cwd } }),
    )

  const snapshots = yield* makeJjSnapshots<JjCommandFailed>()
  const snapshotArgs = ['util', 'snapshot']
  const otherHint = 'Read the stderr message; the repository or revision may need a fetch, a bookmark or a conflict resolution first.'

  /**
   * A read is the caller's to cut, by leaving or by its deadline. A write goes on past both (`ToCompletion`): cut halfway,
   * it can leave the repository locked. A read that records the working copy first shares that recording with the other
   * reads of its folder, and a deadline ends the wait for it, never the recording. A recording that failed fails the read
   * under the read's own name: the person asked for a status, not for a snapshot.
   */
  const finished = (args: ReadonlyArray<string>, runOptions: JjRunOptions): Effect.Effect<JjResult, JjCommandFailed> => {
    if (recordsFirst(args, runOptions))
      return snapshots
        .read({
          cwd: runOptions.cwd,
          recording: spawned(args, runOptions),
          snapshot: Effect.flatMap(spawned(snapshotArgs, { cwd: runOptions.cwd }), result =>
            result.exitCode === 0 ? Effect.void : Effect.fail(failure(snapshotArgs, result.exitCode, result.stderr, otherHint)),
          ),
          recorded: spawned(args, { ...runOptions, ignoreWorkingCopy: true }),
        })
        .pipe(
          Effect.mapError(error => new JjCommandFailed({ ...error, message: error.message, command: commandLine(args) })),
          Effect.timeoutOption(wait),
          answered(args, leftRunning),
        )
    if (readsOnly(args, runOptions)) return spawned(args, runOptions).pipe(Effect.timeoutOption(wait), answered(args, killed))

    return ToCompletion.within(spawned(args, runOptions), materializesTree(args) ? Duration.infinity : wait).pipe(answered(args, leftRunning))
  }

  /** A read whose answer was cut is no answer. A write already happened, however long its report: it never fails for that. */
  const run = (args: ReadonlyArray<string>, runOptions: JjRunOptions) =>
    Effect.filterOrFail(
      finished(args, runOptions),
      result => !result.cut || result.exitCode !== 0 || runOptions.whenCut === 'tail' || !readsOnly(args, { ignoreWorkingCopy: true }),
      () => failure(args, 0, '', cutHint('JJ', runOptions.maxOutputBytes ?? maxOutputBytes)),
    )

  const text = (args: ReadonlyArray<string>, runOptions: JjRunOptions) =>
    Effect.flatMap(run(args, runOptions), result =>
      result.exitCode === 0 ? Effect.succeed(result.stdout.trim()) : Effect.fail(failure(args, result.exitCode, result.stderr, otherHint)),
    )

  const report = (args: ReadonlyArray<string>, runOptions: JjRunOptions) =>
    Effect.flatMap(run(args, runOptions), result =>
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
      result.exitCode === 0 ? Effect.succeed(result.stdout) : Effect.fail(failure(args, result.exitCode, result.stderr, otherHint)),
    )

  const log = (revset: string, runOptions: JjRunOptions) =>
    Effect.map(text(['log', '--no-graph', '-r', revset, '-T', revisionTemplate], runOptions), parseRevisions)

  const logAgainst = (base: string, runOptions: JjRunOptions) => {
    const above = `(${base})..@`
    const template = `if(self.contained_in(${JSON.stringify(above)}), ${revisionTemplate}, "${behindMark}\\n")`

    return Effect.map(text(['log', '--no-graph', '-r', `(${above}) | (${JjBase.behind(base)})`, '-T', template], runOptions), output => ({
      revisions: parseRevisions(output),
      behind: output.split('\n').filter(line => line === behindMark).length,
    }))
  }

  const changeId = (revset: string, runOptions: JjRunOptions) => text(['log', '--no-graph', '-r', revset, '-T', changeIdTemplate], runOptions)

  const files = (revset: string, runOptions: JjRunOptions) =>
    Effect.map(text(['file', 'list', '-r', revset], runOptions), output =>
      output
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0),
    )

  const root = (runOptions: JjRunOptions) => text(['root'], runOptions)

  return { text, raw, report, log, logAgainst, changeId, files, root } satisfies Jj
})
