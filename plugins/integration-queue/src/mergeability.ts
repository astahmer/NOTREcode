import { captureProcessTail } from '@notrecode/kernel/bounded-output'
import { Context, Effect } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { LandingQueueUnavailable, LandingWriteFailed } from './contracts.ts'

/**
 * Refuses a line at enqueue time when it would not merge onto the queue's base branch on origin, so a conflict costs the author one command
 * instead of a landing slot. `git merge-tree --write-tree` merges in memory: it reads the queue repo's object store and
 * writes nothing to any working copy, bookmark or operation log.
 */

export const run = (input: {
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
}) =>
  captureProcessTail({ command: input.command, args: input.args, cwd: input.cwd, timeout: '1 minute', maxBytes: 64 * 1024 }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
  )

/** The git store behind the jj checkout `repo`: a colocated `.git` or the store inside `.jj`. */
export const gitDirOf = Effect.fn('mergeability git dir')(function* (input: {
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
  readonly repo: string
}) {
  const ran = yield* run({
    spawner: input.spawner,
    command: 'jj',
    args: ['--no-pager', '--color=never', 'git', 'root', '--ignore-working-copy'],
    cwd: input.repo,
  }).pipe(Effect.orElseSucceed(() => null))
  if (ran === null || ran.exitCode !== 0 || ran.stdout.trim() === '')
    return yield* Effect.fail(
      new LandingQueueUnavailable({
        message: `the queue repo ${input.repo} has no git store jj can name`,
        hint: 'Point `integration-queue.fleet.repo` at a jj checkout with the git backend (`jj git root` answers there).',
      }),
    )

  return ran.stdout.trim()
})

/** Answers when `id` merges cleanly onto the base branch on origin (`main` unless the queue names another); otherwise refuses with the conflicted files and the fix. */
export const requireMergeable = Effect.fn('mergeability check')(function* (input: {
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
  readonly repo: string
  readonly id: string
  readonly base?: string
}) {
  const base = input.base ?? 'main'
  const gitDir = yield* gitDirOf(input)
  const ran = yield* run({
    spawner: input.spawner,
    command: 'git',
    args: ['--git-dir', gitDir, 'merge-tree', '--write-tree', '--name-only', '--no-messages', `refs/remotes/origin/${base}`, input.id],
  }).pipe(
    Effect.mapError(
      error =>
        new LandingWriteFailed({ message: `git merge-tree could not run: ${error.message}`, hint: 'Check that `git` answers in a shell here, then retry.' }),
    ),
  )
  if (ran.exitCode === 0) return
  // git exits 1 for a conflict, and also for a commit or branch it does not have: then it prints no tree and no files.
  if (ran.exitCode !== 1 || ran.stdout.trim() === '')
    return yield* Effect.fail(
      new LandingWriteFailed({
        message: `the mergeability check of ${input.id} against ${base}@origin failed: ${ran.stderr.trim()}`,
        hint: `Run \`jj git fetch\` in the queue repo so ${base}@origin and the commit are both there, then enqueue again.`,
      }),
    )
  const files = ran.stdout.trim().split('\n').slice(1).filter(Boolean)

  return yield* Effect.fail(
    new LandingWriteFailed({
      message: `${input.id} does not rebase cleanly onto ${base}@origin; conflicted files: ${files.join(', ')}`,
      hint: `Run \`jj rebase -d ${base}@origin\` on the line, resolve the conflicts, then enqueue the new commit id. Nothing was appended.`,
    }),
  )
})
