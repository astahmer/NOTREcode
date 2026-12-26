import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Duration, Effect, Option } from 'effect'

interface Repository {
  readonly gitDir: string
  readonly cwd: string
}

const run = Effect.fn('bookmark removal command')(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly writes: boolean },
) {
  const captured = yield* captureProcess({
    command,
    args,
    cwd: options.cwd,
    timeout: Duration.seconds(60),
    maxBytes: 1024 * 1024,
    writes: options.writes,
  }).pipe(Effect.option)
  if (Option.isNone(captured)) return { ok: false, stdout: '', stderr: `${command} did not start` }

  // Cut output lost its beginning, so it is no answer.
  return { ok: captured.value.exitCode === 0 && !captured.value.truncated, stdout: captured.value.stdout, stderr: captured.value.stderr }
})

/** Runs these `git update-ref --stdin` lines as one transaction. */
export const updateRefs = Effect.fn('bookmark removal update refs')(function* (input: Repository, lines: ReadonlyArray<string>) {
  if (lines.length === 0) return
  yield* run('sh', ['-c', 'git=$1; shift; printf "%s\\n" "$@" | git "$git" update-ref --stdin', 'sh', `--git-dir=${input.gitDir}`, ...lines], {
    cwd: input.cwd,
    writes: true,
  })
})

/** The `update-ref` lines that delete these refs, each only at the commit it holds now. */
const deletionsOf = Effect.fn('bookmark removal read refs')(function* (input: Repository & { readonly refs: ReadonlyArray<string> }) {
  if (input.refs.length === 0) return []
  const listed = yield* run('git', [`--git-dir=${input.gitDir}`, 'for-each-ref', '--format=delete %(refname) %(objectname)', ...input.refs], {
    cwd: input.cwd,
    writes: false,
  })
  const wanted = new Set(input.refs)

  // A pattern also matches everything below it (`refs/heads/a` lists `refs/heads/a/b`): only the exact names go.
  return listed.stdout.split('\n').filter(line => wanted.has(line.split(' ')[1] ?? ''))
})

/**
 * Deletes these refs in one transaction, so git rewrites `packed-refs` once. A push that deletes branches, and jj when it
 * exports forgotten bookmarks, both rewrite the whole file for every ref: 4 s each in a repository with 167,000 of them,
 * under the lock every jj command waits for (2026-12-23). Each ref goes only while it still holds the value just read;
 * when one moved, nothing is deleted here and the push or jj does it the slow way. Answers the lines it ran.
 */
export const dropRefs = Effect.fn('bookmark removal drop refs')(function* (input: Repository & { readonly refs: ReadonlyArray<string> }) {
  const deletions = yield* deletionsOf(input)
  yield* updateRefs(input, deletions)

  return deletions
})

/**
 * Forgets these local bookmarks and drops their git copies in one step right after. Without the second half the next
 * ordinary jj command, whoever's it is, deletes the copies one by one under the lock all others wait for, and one that is
 * stopped midway leaves `packed-refs.lock` behind, which blocks every jj command of the repository (2026-12-26). `cwd` is
 * any checkout of the repository and `jj` the caller's own runner; no commit is touched and no deletion waits to be pushed.
 */
export const forgetBookmarks = Effect.fn('bookmark removal forget')(function* <E, R>(input: {
  readonly cwd: string
  readonly names: ReadonlyArray<string>
  readonly jj: (args: ReadonlyArray<string>) => Effect.Effect<string, E, R>
}) {
  const { cwd, names, jj } = input
  if (names.length === 0) return
  const root = yield* jj(['--ignore-working-copy', 'git', 'root']).pipe(Effect.option)
  const git = { gitDir: Option.getOrElse(root, () => '').trim(), cwd }
  // Read before jj forgets: a name somebody makes again in between stays, unless it is at the same commit.
  const deletions = git.gitDir === '' ? [] : yield* deletionsOf({ ...git, refs: names.map(name => `refs/heads/${name}`) })
  yield* jj(['--ignore-working-copy', 'bookmark', 'forget', ...names.map(name => `exact:${JSON.stringify(name)}`)])
  // After jj, never before: a jj command in between would take a missing ref for a deletion somebody made.
  yield* updateRefs(git, deletions)
})
