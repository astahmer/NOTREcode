import { Effect, FileSystem, Option, Path } from 'effect'
import { LanderGit } from './lander-git.ts'

const captureStamps = 'apps/web/artifacts/capture-stamps'

const listed = (text: Option.Option<string>) => Option.match(text, { onNone: () => [], onSome: found => found.split('\n').filter(line => line !== '') })

const takeMain = Effect.fn('lander rebase take main')(function* (input: { readonly work: string; readonly file: string }) {
  if (Option.isSome(yield* LanderGit.git(input.work, ['cat-file', '-e', `HEAD:${input.file}`])))
    return Option.isSome(yield* LanderGit.git(input.work, ['checkout', '-q', 'HEAD', '--', input.file]))
  // A path main deleted is deleted: `git checkout --ours` has no side to take there.
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* LanderGit.git(input.work, ['rm', '-q', '-f', '--cached', '--', input.file])
  yield* fs.remove(path.join(input.work, input.file), { force: true }).pipe(Effect.ignore)

  return true
})

const takeLine = Effect.fn('lander rebase take line')(function* (input: { readonly work: string; readonly file: string }) {
  if (Option.isNone(yield* LanderGit.git(input.work, ['checkout', '--theirs', '--', input.file]))) return false

  return Option.isSome(yield* LanderGit.git(input.work, ['add', '--', input.file]))
})

/** The word-level three-way merge land-line runs, on git's rebase stages (:1 base, :2 main, :3 line). */
const mergeMarkdown = Effect.fn('lander rebase merge markdown')(function* (input: {
  readonly work: string
  readonly file: string
  readonly mergeTool: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const work = path.resolve(input.work)
  const directory = path.join(work, '.tmp-land-merge')
  const stage = (n: number) => LanderGit.gitRaw({ work, args: ['show', `:${n}:${input.file}`] })
  const main = yield* stage(2)
  const line = yield* stage(3)
  if (Option.isNone(main) || Option.isNone(line)) return false
  yield* fs.makeDirectory(directory, { recursive: true })
  yield* fs.writeFileString(
    path.join(directory, 'base'),
    Option.getOrElse(yield* stage(1), () => ''),
  )
  yield* fs.writeFileString(path.join(directory, 'main'), main.value)
  yield* fs.writeFileString(path.join(directory, 'line'), line.value)
  const merge = LanderGit.runProcess({
    command: 'node',
    args: [input.mergeTool, ...['base', 'main', 'line'].map(side => path.join(directory, side)), path.join(work, input.file), input.file],
    cwd: work,
  })
  if (Option.isNone(yield* merge)) {
    // A fresh worktree has no node_modules yet: one offline install, then one retry (the merge tool imports effect).
    yield* LanderGit.runProcess({ command: 'pnpm', args: ['install', '--frozen-lockfile', '--prefer-offline'], cwd: work }).pipe(
      Effect.timeout('600 seconds'),
      Effect.ignore,
    )
    if (Option.isNone(yield* merge)) return false
  }

  return Option.isSome(yield* LanderGit.git(work, ['add', '--', input.file]))
})

/**
 * One stop of the lander's rebase, resolved as land-line resolves it: classify.ts names each conflicted path's rule (main's
 * side, regenerate, the line's side, the Markdown merge); anything it calls unhandled stays a real conflict. A picture that
 * took main's side sends every stamp the commit changed back to main's, so captures:check reads the group stale.
 */
const resolve = Effect.fn('lander rebase resolve')(function* (input: {
  readonly work: string
  readonly classify: string
  readonly mergeTool: string
  readonly budgetFiles: ReadonlyArray<string>
}) {
  const unmerged = listed(yield* LanderGit.gitRaw({ work: input.work, args: ['diff', '--name-only', '--diff-filter=U'] }))
  const budgets = unmerged.some(file => input.budgetFiles.includes(file))
  const classify = (file: string) =>
    input.classify === ''
      ? Effect.succeed('unhandled')
      : LanderGit.runProcess({ command: 'node', args: [input.classify, file], cwd: input.work }).pipe(
          Effect.map(out =>
            Option.getOrElse(
              Option.map(out, text => text.trim()),
              () => 'unhandled',
            ),
          ),
        )
  const outcomes = yield* Effect.forEach(unmerged, file =>
    Effect.gen(function* () {
      const kind = yield* classify(file)
      const target = { work: input.work, file }
      if (kind === 'main' || kind === 'capture' || kind === 'main-regen') return { kind, handled: yield* takeMain(target) }
      // Rebuilding the lockfile is only safe when it is the stop's one conflict: beside another path it stays a refusal.
      if (kind === 'lockfile') return { kind, handled: unmerged.length === 1 && (yield* takeMain(target)) }
      if (kind === 'line') return { kind, handled: yield* takeLine(target) }
      if (kind === 'merge' || kind === 'stamps') return { kind, handled: yield* mergeMarkdown({ ...target, mergeTool: input.mergeTool }) }

      return { kind, handled: false }
    }),
  )
  const captured = outcomes.some(outcome => outcome.kind === 'capture' && outcome.handled)
  const stamps = captured ? listed(yield* LanderGit.gitRaw({ work: input.work, args: ['diff', '--cached', '--name-only', 'HEAD', '--', captureStamps] })) : []
  const stampsTaken = yield* Effect.forEach(stamps, file => takeMain({ work: input.work, file }))

  return {
    handled: unmerged.length > 0 && outcomes.every(outcome => outcome.handled) && stampsTaken.every(Boolean),
    regen: outcomes.some(outcome => outcome.kind === 'main-regen' && outcome.handled),
    lockfile: outcomes.some(outcome => outcome.kind === 'lockfile' && outcome.handled),
    budgets,
  }
})

export const LanderRebase = { resolve } as const
