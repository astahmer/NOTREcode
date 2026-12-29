import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { Duration, Effect, Option, type PlatformError, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { GitCommandFailed, type Revision } from './contracts.ts'
import { cutHint } from './cut-output.ts'
import { withTrailers, type Trailer } from './trailers.ts'

/** What a call may answer, unless it sets its own bound: a list of a large repository's files or commits passes 64 KiB. */
const maxOutputBytes = 4 * 1024 * 1024
/** stderr is a message for a person: its end says why. */
const report = boundedOutput({ maxBytes: 64 * 1024 })
/** One untracked file's patch, which a person reads: its end is enough, and there can be many of them. */
const shownPatch = { maxOutputBytes: 64 * 1024, whenCut: 'tail' } as const

export interface GitResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export interface GitRunOptions {
  readonly cwd: string
  /** Extra environment for this one command, on top of the plugin's. */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** Overrides the 4 MiB stdout bound for this call: `git ls-files` on a large repository prints far more. */
  readonly maxOutputBytes?: number
  /**
   * What a read past its bound does. By default it fails: a list without its start would read as "these are all".
   * `tail` answers the end behind a `… (N bytes dropped)` line, for a caller that shows the cut or checks for it.
   */
  readonly whenCut?: 'fail' | 'tail'
  /** Keeps stdout as git printed it: a file's bytes (`cat-file blob`) end where the file does, trailing newline included. */
  readonly untrimmed?: boolean
  /** Overrides the plugin's deadline for this call: a fetch from a forge takes longer than a local read. */
  readonly timeoutMs?: number
}

export interface GitOptions {
  /** The executable; `git` on `PATH` by default. */
  readonly command?: string
  /** Extra environment on top of the host's. */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** A command still running after this long is killed; default 60 s. */
  readonly timeoutMs?: number
}

/** The merge/rebase outcome of one repository, before the caller decides what to report. */
export interface GitIntegration {
  readonly revisions: ReadonlyArray<Revision>
  /** Unmerged paths left by the rebase; empty means clean. */
  readonly conflicts: ReadonlyArray<string>
  /** The base branch now points at the integrated commit. */
  readonly baseAdvanced: boolean
  /** The branch had no commit above the base, so nothing was rebased. */
  readonly upToDate: boolean
  readonly note: string | null
}

export interface Git {
  /** Runs git and returns its trimmed stdout; a nonzero exit is a `GitCommandFailed`. */
  readonly text: (args: ReadonlyArray<string>, options: GitRunOptions) => Effect.Effect<string, GitCommandFailed>
  /** Runs git and keeps the exit code, for commands that answer with 1 (`diff --no-index`, `merge-base --is-ancestor`). */
  readonly raw: (args: ReadonlyArray<string>, options: GitRunOptions) => Effect.Effect<GitResult, GitCommandFailed>
  /**
   * Runs git and keeps every exit code, for a caller that turns git's own refusals into its typed errors (a fetch the
   * remote refuses); only a git that cannot start or does not finish is a `GitCommandFailed`.
   */
  readonly answer: (args: ReadonlyArray<string>, options: GitRunOptions) => Effect.Effect<GitResult, GitCommandFailed>
  /** Runs a git read and returns its stdout as raw bytes (`cat-file blob` of a picture); the caller bounds it by asking the size first. */
  readonly bytes: (args: ReadonlyArray<string>, options: GitRunOptions) => Effect.Effect<Uint8Array, GitCommandFailed>
  /** The command line a failure names, as `GitCommandFailed.command` prints it. */
  readonly commandLine: (args: ReadonlyArray<string>) => string
  readonly worktreeAdd: (options: {
    readonly project: string
    readonly path: string
    readonly branch: string
    readonly base: string
  }) => Effect.Effect<void, GitCommandFailed>
  /** Removes a worktree and its folder; `force` skips the dirty check git would make. */
  readonly worktreeRemove: (options: { readonly project: string; readonly path: string }) => Effect.Effect<void, GitCommandFailed>
  readonly branchDelete: (options: { readonly project: string; readonly branch: string }) => Effect.Effect<void, GitCommandFailed>
  readonly status: (cwd: string) => Effect.Effect<string, GitCommandFailed>
  /** The working copy against `base`, untracked files included, as a `--git` patch. */
  readonly diff: (options: { readonly cwd: string; readonly base: string }) => Effect.Effect<string, GitCommandFailed>
  /** Commits every change under the worktree; `null` when there was nothing to commit. */
  readonly snapshot: (options: { readonly cwd: string; readonly message: string }) => Effect.Effect<{ readonly commitId: string } | null, GitCommandFailed>
  readonly revisions: (options: { readonly cwd: string; readonly base: string }) => Effect.Effect<ReadonlyArray<Revision>, GitCommandFailed>
  /** Whether the worktree holds edits no commit carries, untracked files included and ignored ones not. */
  readonly dirty: (cwd: string) => Effect.Effect<boolean, GitCommandFailed>
  readonly head: (cwd: string) => Effect.Effect<string, GitCommandFailed>
  /** Rebases the worktree's branch onto `base` and, when clean, advances `base` in the project checkout. */
  readonly integrate: (options: {
    readonly project: string
    readonly cwd: string
    readonly base: string
    readonly branch: string
    /** false: rebase and stop, leaving the base branch where it is. */
    readonly land?: boolean | undefined
    /** Git-style trailers stamped into the pending commit messages before the base moves. */
    readonly trailers?: ReadonlyArray<Trailer> | undefined
  }) => Effect.Effect<GitIntegration, GitCommandFailed>
  /** Initializes and checks out nested submodules of a superproject worktree. */
  readonly submoduleUpdate: (cwd: string) => Effect.Effect<void, GitCommandFailed>
  /** `checkout -B <branch>` in a nested repository (a submodule starts on a detached HEAD). */
  readonly checkoutBranch: (options: { readonly cwd: string; readonly branch: string }) => Effect.Effect<void, GitCommandFailed>
  /** The commit a superproject records for a submodule path, or null when the path is not a gitlink. */
  readonly pinnedCommit: (options: { readonly project: string; readonly path: string }) => Effect.Effect<string | null, GitCommandFailed>
  readonly conflicts: (cwd: string) => Effect.Effect<ReadonlyArray<string>, GitCommandFailed>
}

const parseHead = (output: string): string => output.split('\n')[0]?.trim() ?? ''

const gitReads = new Set('cat-file check-ignore diff for-each-ref log ls-files ls-remote ls-tree merge-base name-rev rev-list rev-parse show status'.split(' '))

/** The git commands that only read. Everything else counts as a write, which is the safe way round. */
const gitReadsOnly = (args: ReadonlyArray<string>): boolean => {
  const [command = '', option = ''] = args
  if (command === 'config') return option === '--get'
  if (command === 'worktree') return option === 'list'
  // One name reads the symbolic ref; two of them point it elsewhere.
  if (command === 'symbolic-ref') return args.filter(arg => !arg.startsWith('-')).length === 2 && !args.includes('--delete') && !args.includes('-d')

  return gitReads.has(command)
}

/**
 * Spawns the installed `git` through Effect's `ChildProcess` (never a shell), so paths, revisions and messages are passed
 * verbatim. Ported in shape from the JJ adapter: bounded output, a timeout with its own hint, a span per command.
 */
export const makeGit = Effect.fn('git make')(function* (options: GitOptions = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const command = options.command ?? 'git'
  const defaultTimeoutMs = options.timeoutMs ?? 60_000
  const env = options.environment ?? {}
  const commandLine = (args: ReadonlyArray<string>) => [command, ...args].join(' ')

  const failure = (args: ReadonlyArray<string>, exitCode: number, stderr: string, hint: string) =>
    new GitCommandFailed({ command: commandLine(args), exitCode, stderr, hint })

  /** One git process: its exit code, its stdout as `capture` keeps it, and the end of its stderr. */
  const captured = <A>(
    args: ReadonlyArray<string>,
    runOptions: GitRunOptions,
    capture: (stdout: Stream.Stream<Uint8Array, PlatformError.PlatformError>) => Effect.Effect<A, PlatformError.PlatformError>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, args, {
            cwd: runOptions.cwd,
            env: runOptions.environment === undefined ? env : { ...env, ...runOptions.environment },
            extendEnv: true,
            stdin: 'ignore',
            forceKillAfter: '1 second',
          }),
        )
        return yield* Effect.all([handle.exitCode, capture(handle.stdout), report.capture(handle.stderr)], { concurrency: 'unbounded' }).pipe(
          Effect.map(([exitCode, stdout, stderr]) => ({ stdout, stderr, exitCode: Number(exitCode) })),
        )
      }),
    ).pipe(
      Effect.mapError((error: PlatformError.PlatformError) =>
        failure(args, -1, error.message, 'Check that `git` is installed (`git --version`) and that the working directory exists.'),
      ),
      Effect.withSpan(`git ${args[0] ?? 'run'}`, { attributes: { cwd: runOptions.cwd } }),
    )

  const spawned = (args: ReadonlyArray<string>, runOptions: GitRunOptions): Effect.Effect<GitResult & { readonly cut: boolean }, GitCommandFailed> =>
    captured(args, runOptions, boundedOutput({ maxBytes: runOptions.maxOutputBytes ?? maxOutputBytes }).captureTail).pipe(
      Effect.map(({ stdout, ...result }) => ({ ...result, stdout: stdout.text, cut: stdout.truncated })),
    )

  const bytes = (args: ReadonlyArray<string>, runOptions: GitRunOptions): Effect.Effect<Uint8Array, GitCommandFailed> => {
    const timeoutMs = runOptions.timeoutMs ?? defaultTimeoutMs

    return captured(args, runOptions, stdout => Stream.mkUint8Array(stdout)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(failure(args, -1, '', `Git did not finish within ${timeoutMs} ms; raise the plugin's \`timeoutMs\`.`)),
      }),
      Effect.flatMap(({ exitCode, stderr, stdout }) =>
        exitCode === 0 ? Effect.succeed(stdout) : Effect.fail(failure(args, exitCode, stderr, 'Read the stderr message; the object may need a fetch first.')),
      ),
    )
  }

  /** A read is killed at its deadline or when its caller leaves; a write is left to finish past both (`ToCompletion`). */
  const raw = (args: ReadonlyArray<string>, runOptions: GitRunOptions): Effect.Effect<GitResult, GitCommandFailed> => {
    const reads = gitReadsOnly(args)
    const timeoutMs = runOptions.timeoutMs ?? defaultTimeoutMs
    const wait = Duration.millis(timeoutMs)

    return Effect.flatMap(
      reads ? Effect.timeoutOption(spawned(args, runOptions), wait) : ToCompletion.within(spawned(args, runOptions), wait),
      Option.match({
        onNone: () =>
          Effect.fail(
            failure(
              args,
              -1,
              '',
              reads
                ? `Git did not finish within ${timeoutMs} ms; raise the plugin's \`timeoutMs\` or run the command in a terminal to see what it waits on.`
                : `Git did not finish within ${timeoutMs} ms and is left to finish: look at the repository again in a moment before you repeat it.`,
            ),
          ),
        // A read whose answer was cut is no answer. A write already happened, however long its report.
        onSome: ({ cut, ...result }) =>
          cut && reads && result.exitCode === 0 && runOptions.whenCut !== 'tail'
            ? Effect.fail(failure(args, 0, '', cutHint('Git', runOptions.maxOutputBytes ?? maxOutputBytes)))
            : Effect.succeed(result),
      }),
    )
  }

  const text = (args: ReadonlyArray<string>, runOptions: GitRunOptions) =>
    Effect.flatMap(raw(args, runOptions), result =>
      result.exitCode === 0
        ? Effect.succeed(runOptions.untrimmed === true ? result.stdout : result.stdout.trim())
        : Effect.fail(
            failure(
              args,
              result.exitCode,
              result.stderr,
              'Read the stderr message; the branch, the base ref or the worktree may need a fetch, a commit or a conflict resolution first.',
            ),
          ),
    )

  const answer = (args: ReadonlyArray<string>, runOptions: GitRunOptions) =>
    Effect.map(raw(args, runOptions), result => (runOptions.untrimmed === true ? result : { ...result, stdout: result.stdout.trim() }))

  /** `git` exits 1 for `diff --no-index` differences and `merge-base --is-ancestor` answers: treat 0 and 1 as answers. */
  const tolerant = (args: ReadonlyArray<string>, runOptions: GitRunOptions) =>
    Effect.flatMap(raw(args, runOptions), result =>
      result.exitCode === 0 || result.exitCode === 1
        ? Effect.succeed(runOptions.untrimmed === true ? result : { ...result, stdout: result.stdout.trim() })
        : Effect.fail(
            failure(
              args,
              result.exitCode,
              result.stderr,
              'Read the stderr message; the branch, the base ref or the worktree may need a fetch, a commit or a conflict resolution first.',
            ),
          ),
    )

  const dirty = (cwd: string) => Effect.map(text(['status', '--porcelain'], { cwd }), output => output.length > 0)

  const conflicts = (cwd: string) =>
    Effect.map(text(['diff', '--name-only', '--diff-filter=U'], { cwd }), output =>
      output
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0),
    )

  /**
   * Rewrites the commit messages above `base` that lack a trailer, keeping trees and authors. A commit whose parent was
   * rewritten is recreated even when its own message already matches, so the chain stays linear. Nothing is rewritten
   * when every message already carries the trailers, which keeps a second integrate idempotent.
   */
  const stampTrailers = ({ cwd, base, trailers }: { readonly cwd: string; readonly base: string; readonly trailers: ReadonlyArray<Trailer> }) =>
    Effect.gen(function* () {
      const commits = (yield* text(['rev-list', '--reverse', `${base}..HEAD`], { cwd }))
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
      const rewritten = new Map<string, string>()
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a commit's rewritten parent must exist before the commit that builds on it
      for (const commit of commits) {
        const [message, tree, parents, author] = yield* Effect.all(
          [
            text(['log', '-1', '--format=%B', commit], { cwd }),
            text(['rev-parse', `${commit}^{tree}`], { cwd }),
            text(['show', '-s', '--format=%P', commit], { cwd }),
            text(['log', '-1', '--format=%an%x00%ae%x00%aI', commit], { cwd }),
          ],
          { concurrency: 'unbounded' },
        )
        const [name, email, date] = author.split('\u0000')
        // Keep the original author; a field git printed empty stays unset so commit-tree reads it from config.
        const authorEnvironment: Record<string, string> = {}
        if (name !== undefined && name.length > 0) authorEnvironment.GIT_AUTHOR_NAME = name
        if (email !== undefined && email.length > 0) authorEnvironment.GIT_AUTHOR_EMAIL = email
        if (date !== undefined && date.length > 0) authorEnvironment.GIT_AUTHOR_DATE = date
        const next = withTrailers({ message, trailers })
        const oldParents = parents.split(/\s+/u).filter(parent => parent.length > 0)
        const newParents = oldParents.map(parent => rewritten.get(parent) ?? parent)
        if (next === message && newParents.every((parent, index) => parent === oldParents[index])) continue
        const commitId = yield* text(['commit-tree', tree, ...newParents.flatMap(parent => ['-p', parent]), '-m', next], {
          cwd,
          environment: authorEnvironment,
        })
        rewritten.set(commit, commitId)
      }
      const head = yield* text(['rev-parse', 'HEAD'], { cwd })
      const stamped = rewritten.get(head)
      if (stamped === undefined) return
      // The trees are byte-identical: only messages moved, so the working copy and index still match.
      yield* text(['reset', '--hard', stamped], { cwd })
    })

  /** Untracked files are part of a thread's work: a plain `git diff <base>` misses them, so each gets its own patch. */
  const untrackedPatch = (cwd: string) =>
    Effect.gen(function* () {
      const listed = yield* text(['ls-files', '--others', '--exclude-standard'], { cwd })
      const files = listed
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
      const patches = yield* Effect.forEach(
        files,
        file => Effect.map(tolerant(['diff', '--no-color', '--no-index', '--', '/dev/null', file], { cwd, ...shownPatch }), result => result.stdout),
        { concurrency: 1 },
      )

      return patches.filter(patch => patch.length > 0).join('\n')
    })

  const diff = ({ cwd, base }: { readonly cwd: string; readonly base: string }) =>
    Effect.gen(function* () {
      const tracked = yield* text(['diff', '--no-color', base], { cwd, whenCut: 'tail' })
      const untracked = yield* untrackedPatch(cwd)

      return [tracked, untracked].filter(part => part.length > 0).join('\n')
    })

  const integrate = ({
    project,
    cwd,
    base,
    branch,
    land,
    trailers,
  }: {
    readonly project: string
    readonly cwd: string
    readonly base: string
    readonly branch: string
    readonly land?: boolean | undefined
    readonly trailers?: ReadonlyArray<Trailer> | undefined
  }): Effect.Effect<GitIntegration, GitCommandFailed> =>
    Effect.gen(function* () {
      const above = yield* text(['rev-list', '--count', `${base}..HEAD`], { cwd })
      const dirty = (yield* text(['status', '--porcelain'], { cwd })).length > 0
      if (Number(above) === 0 && !dirty)
        return {
          revisions: [],
          conflicts: [],
          baseAdvanced: false,
          upToDate: true,
          note: 'The workspace has no changes above its base; nothing to integrate.',
        }
      if (dirty)
        return {
          revisions: yield* text(['log', '--format=%H%x09%s', `${base}..HEAD`], { cwd }).pipe(Effect.map(parseGitLog)),
          conflicts: [],
          baseAdvanced: false,
          upToDate: false,
          note: 'The worktree has uncommitted changes; snapshot the turn (`workspaces.snapshot`) before integrating, then run this again.',
        }
      // A rebase rewrites the branch in place; a conflict leaves it mid-rebase for the user to resolve, like `jj
      // rebase` leaves a conflicted revision rather than aborting.
      const rebase = yield* raw(['rebase', base], { cwd })
      const unmerged = yield* conflicts(cwd)
      if (rebase.exitCode !== 0 && unmerged.length === 0) {
        const inProgress = (yield* text(['status', '--porcelain'], { cwd })).length > 0
        return {
          revisions: yield* text(['log', '--format=%H%x09%s', `${base}..HEAD`], { cwd }).pipe(Effect.map(parseGitLog)),
          conflicts: [],
          baseAdvanced: false,
          upToDate: false,
          note: inProgress
            ? `git rebase ${base} could not run: ${rebase.stderr.trim().slice(0, 300)}`
            : `git rebase ${base} found nothing to move; inspect with \`git status\` in ${cwd}.`,
        }
      }
      const revisionsBefore = parseGitLog(yield* text(['log', '--format=%H%x09%s', `${base}..HEAD`], { cwd }))
      if (unmerged.length > 0)
        return {
          revisions: revisionsBefore,
          conflicts: unmerged,
          baseAdvanced: false,
          upToDate: false,
          note: 'The rebase left conflicts. Resolve them in the thread workspace (`git status`, `git add`, `git rebase --continue`), then land the thread again with `notre landing enqueue --thread <id>`; the base branch was not moved.',
        }
      if (trailers !== undefined && trailers.length > 0) yield* stampTrailers({ cwd, base, trailers })
      const revisions = parseGitLog(yield* text(['log', '--format=%H%x09%s', `${base}..HEAD`], { cwd }))
      if (land === false) return { revisions, conflicts: [], baseAdvanced: false, upToDate: false, note: null }
      // Advance the base: through the project's own checkout when it holds the branch (git refuses `branch -f` on a
      // checked-out branch), else by moving the branch ref, which fails with a hint when another worktree holds it.
      const current = yield* raw(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: project })
      const onBase = current.exitCode === 0 && current.stdout.trim() === base
      const head = yield* text(['rev-parse', 'HEAD'], { cwd })
      if (onBase) {
        const projectStatus = yield* text(['status', '--porcelain'], { cwd: project })
        const clean = projectStatus.length === 0
        if (clean) {
          yield* text(['merge', '--ff-only', branch], { cwd: project })
          return { revisions, conflicts: [], baseAdvanced: true, upToDate: false, note: null }
        }
        return {
          revisions,
          conflicts: [],
          baseAdvanced: false,
          upToDate: false,
          note: `The project checkout of ${base} has uncommitted changes (${projectStatus.split('\n').join(' | ')}), so only the rebase ran. Commit or stash them in ${project}, then run \`git merge --ff-only ${branch}\` there.`,
        }
      }
      const moved = yield* Effect.result(text(['branch', '-f', base, head], { cwd: project }))

      if (moved._tag === 'Failure')
        return {
          revisions,
          conflicts: [],
          baseAdvanced: false,
          upToDate: false,
          note: `Only the rebase ran: \`${base}\` is checked out in another worktree. Run \`git merge --ff-only ${branch}\` in that worktree once its working copy is clean.`,
        }
      return { revisions, conflicts: [], baseAdvanced: true, upToDate: false, note: null }
    })

  return {
    text,
    raw: tolerant,
    answer,
    bytes,
    commandLine,
    worktreeAdd: ({ project, path, branch, base }) => Effect.asVoid(text(['worktree', 'add', '-b', branch, path, base], { cwd: project })),
    worktreeRemove: ({ project, path }) => Effect.asVoid(text(['worktree', 'remove', '--force', path], { cwd: project })),
    branchDelete: ({ project, branch }) => Effect.asVoid(text(['branch', '-D', branch], { cwd: project })),
    status: (cwd: string) => text(['status', '--short', '--branch'], { cwd, whenCut: 'tail' }),
    diff,
    snapshot: ({ cwd, message }) =>
      Effect.gen(function* () {
        if ((yield* text(['status', '--porcelain'], { cwd })).length === 0) return null
        yield* text(['add', '-A'], { cwd })
        // Hooks and signing belong to the project's own flow: a thread snapshot must never wait on them.
        yield* text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message], { cwd })

        return { commitId: parseHead(yield* text(['rev-parse', 'HEAD'], { cwd })) }
      }),
    revisions: ({ cwd, base }) => Effect.map(text(['log', '--format=%H%x09%s', '--numstat', `${base}..HEAD`], { cwd }), output => parseGitLog(output, true)),
    dirty,
    head: (cwd: string) => Effect.map(text(['rev-parse', 'HEAD'], { cwd }), parseHead),
    integrate,
    submoduleUpdate: (cwd: string) => Effect.asVoid(text(['submodule', 'update', '--init', '--recursive'], { cwd })),
    checkoutBranch: ({ cwd, branch }) => Effect.asVoid(text(['checkout', '-B', branch], { cwd })),
    pinnedCommit: ({ project, path }) =>
      Effect.gen(function* () {
        const result = yield* raw(['ls-tree', 'HEAD', '--', path], { cwd: project })

        if (result.exitCode !== 0) return null
        const [mode, type, commitId] = (result.stdout.trim().split('\n')[0] ?? '').split(/\s+/u)
        return mode === '160000' && type === 'commit' && commitId !== undefined ? commitId : null
      }),
    conflicts,
  } satisfies Git
})

/**
 * `git log --format=%H%x09%s` lines as revisions, with the `--numstat` lines after each commit counted into `stats`
 * when `withStats` asks. A git change id is its commit hash: unique and accepted by revsets.
 */
const parseGitLog = (output: string, withStats = false): ReadonlyArray<Revision> => {
  const revisions: Array<Revision> = []
  let current: { readonly revision: Revision; stats: { files: number; additions: number; deletions: number } } | undefined
  const close = () => {
    if (current === undefined) return
    revisions.push(withStats ? { ...current.revision, stats: current.stats } : current.revision)
    current = undefined
  }
  for (const raw of output.split('\n')) {
    const line = raw.trimEnd()
    if (line.length === 0) continue
    const tab = line.indexOf('\t')
    if (tab === -1) continue
    const head = line.slice(0, tab)
    if (/^[0-9a-f]{40}$/u.test(head)) {
      close()
      current = {
        revision: { changeId: head, commitId: head.slice(0, 12), description: line.slice(tab + 1), conflicted: false, empty: false },
        stats: { files: 0, additions: 0, deletions: 0 },
      }
      continue
    }
    if (current === undefined) continue
    const [added = '', deleted = '', ...path] = line.split('\t')
    if (path.length === 0) continue
    current.stats.files += 1
    current.stats.additions += added === '-' ? 0 : Number(added) || 0
    current.stats.deletions += deleted === '-' ? 0 : Number(deleted) || 0
  }
  close()
  return revisions
}
