import { Effect, FileSystem, Option, Path } from 'effect'

/**
 * The version-control store a workspace keeps outside its checkout, as the directories a sandboxed CLI must also write.
 *
 * A jj secondary workspace is a checkout beside the main one: its `.jj/repo` is a file holding the path to the store, so
 * every commit takes a lock in that other directory. A git worktree or submodule is the same shape with `.git` a file
 * naming its git dir. Codex's `workspace-write` sandbox allows only the working folder, so such a turn could not commit
 * and asked to escalate, which a headless turn cannot answer (`approval request failed`, owner r119, proved on a Linux CI host).
 *
 * The pointer files are read directly instead of spawning `jj`: the layout is the store's own, and a turn may start where
 * no `jj` is on `PATH`. A checkout that keeps its store inside needs nothing back, and an unreadable pointer is no
 * failure: the sandbox then stays as it was and the CLI's own message names what it could not write.
 */
export const vcsStoreDirs = Effect.fn('vcs store dirs')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  /** Whether the path is there; one this process may not read counts as absent, never as a failed turn. */
  const present = (file: string) =>
    Effect.map(
      Effect.option(fs.exists(file)),
      Option.getOrElse(() => false),
    )
  /** The nearest directory holding `.jj` or `.git`, walking up from `cwd`; none when the path leaves the filesystem. */
  const rootOf = (dir: string): Effect.Effect<Option.Option<string>> =>
    Effect.gen(function* () {
      if (yield* present(path.join(dir, '.jj'))) return Option.some(dir)
      if (yield* present(path.join(dir, '.git'))) return Option.some(dir)

      const parent = path.dirname(dir)
      return parent === dir ? Option.none() : yield* rootOf(parent)
    })
  /** The path a pointer file holds, relative to `base`; the file itself when it is a directory (the store in place). */
  const targetOf = (file: string, base: string): Effect.Effect<Option.Option<string>> =>
    Effect.gen(function* () {
      const info = yield* Effect.option(fs.stat(file))
      if (Option.isNone(info)) return Option.none()
      if (info.value.type === 'Directory') return Option.some(file)
      const text = (yield* Effect.option(fs.readFileString(file))).pipe(Option.getOrElse(() => ''))

      const held = text.trim()
      return held === '' ? Option.none() : Option.some(path.resolve(base, held))
    })
  /** The dir when it is outside `workspace`: an inside one is already writable, and naming it would be noise. */
  const beside = (workspace: string, dir: string): ReadonlyArray<string> => {
    const absolute = path.resolve(dir)
    const held = path.relative(workspace, absolute)
    return held !== '' && (held.startsWith('..') || path.isAbsolute(held)) ? [absolute] : []
  }
  const root = yield* rootOf(path.resolve(cwd))
  if (Option.isNone(root)) return []
  const workspace = root.value
  const jj = path.join(workspace, '.jj')
  if (yield* present(jj)) {
    // `<workspace>/.jj/repo` names the store, relative to `.jj` when the workspace is a secondary one.
    const store = yield* targetOf(path.join(jj, 'repo'), jj)
    return Option.isNone(store) ? [] : beside(workspace, store.value)
  }
  // A git worktree's `.git` file holds `gitdir: <path>`; a linked worktree commits into the git dir's `commondir`.
  const gitFile = path.join(workspace, '.git')
  const info = yield* Effect.option(fs.stat(gitFile))
  if (Option.isNone(info) || info.value.type !== 'File') return []
  const text = (yield* Effect.option(fs.readFileString(gitFile))).pipe(Option.getOrElse(() => ''))
  const held = /^gitdir:\s*(.+)$/mu.exec(text.trim())?.[1]
  if (held === undefined) return []
  const gitDir = path.resolve(workspace, held)
  const common = yield* targetOf(path.join(gitDir, 'commondir'), gitDir)

  return [...beside(workspace, gitDir), ...(Option.isNone(common) ? [] : beside(workspace, common.value))]
})
