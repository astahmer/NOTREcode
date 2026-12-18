import { runChild } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schema } from 'effect'
import type { Viewport } from '@notrecode/web-plugin/testing'

export const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
export const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const identity = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
}

export const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(runChild({ command: 'git', args: ['-c', 'commit.gpgsign=false', ...args], cwd, env: identity }), run =>
    run.exitCode === 0 ? Effect.succeed(run.stdout.trim()) : Effect.die(new Error(`git ${args.join(' ')} failed in ${cwd}: ${run.stderr}`)),
  )

/**
 * A git repository `app` with `main`, a `release` branch, a remote-tracking `origin/main` and a `fix` worktree beside it,
 * next to the server's own folder (no repository).
 */
export const makeFolders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-r13-' }))
  const project = path.join(parent, 'app')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* git(project, ['init', '-b', 'main'])
  yield* fs.writeFileString(path.join(project, 'README.md'), 'the app\n')
  yield* git(project, ['add', '-A'])
  yield* git(project, ['commit', '--no-verify', '-m', 'docs: the readme'])
  yield* git(project, ['branch', 'release'])
  yield* git(project, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  const tree = path.join(parent, 'app-trees', 'fix')
  yield* git(project, ['worktree', 'add', '-b', 'fix', tree])
  const server = path.join(parent, 'server-root')
  yield* fs.makeDirectory(server, { recursive: true })
  // A thread's worktree goes beside its project: remove it with the folders even when the test fails first.
  yield* Effect.addFinalizer(() => fs.remove(`${project}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))

  return { project, server, tree }
})

export const Workspaces = Schema.Array(
  Schema.Struct({ thread: Schema.String, project: Schema.String, path: Schema.String, base: Schema.String, vcs: Schema.String }),
)
export const Threads = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, project: Schema.NullOr(Schema.String) })) })

/** A start bar menu is placed once the kit wrote its anchor's size on the positioner. */
export const placed = (id: string) => {
  const popup = document.getElementById(id)
  return popup !== null && popup.parentElement !== null && popup.parentElement.style.getPropertyValue('--anchor-width') !== ''
}

/** Every session compiles its own dev server cold: on a loaded fleet host the first load took past the 60 s default. */
export const coldLoad = { navigationTimeout: 120_000 }
