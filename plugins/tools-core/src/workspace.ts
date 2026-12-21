import { invoke } from '@notrecode/kernel/kernel-service'
import { Config, Context, Effect, FileSystem, Layer, Option, Path, type PlatformError } from 'effect'
import { FsFailure, PathOutsideWorkspace, workspaceReadRoots, workspaceRoot } from './contracts.ts'
import { isNotFound, toFsFailure } from './fs-errors.ts'

/**
 * The installation's default workspace root, provided once at the entry point. `workspace.root` serves it unless a
 * workspace plugin (per-thread JJ workspaces) contributes a more specific implementation.
 */
export class Workspace extends Context.Service<Workspace, { readonly root: string }>()('notrecode/tools-core/Workspace') {
  static readonly layer = (root: string): Layer.Layer<Workspace> => Layer.succeed(Workspace, { root })
}

export interface Resolved {
  readonly root: string
  readonly absolute: string
  /** `/`-separated, relative to the root; `.` for the root itself. */
  readonly relative: string
}

/** `write` (the default) stays inside the workspace root; `read` also reaches the folders `workspace.readRoots` names. */
export type Access = 'read' | 'write'

/**
 * Resolves a tool path against the calling thread's workspace root. The lexical check refuses `..` and foreign absolute
 * paths; the real-path check refuses a symbolic link (also a dangling one) that leads outside the root. A `read` outside
 * the root is accepted inside a read root, except under a hidden folder at its top (`~/.ssh`) or in a `.env` file; its
 * `relative` is then the absolute path, since no workspace path names it. `~` and `~/…` name the user's home, as in a
 * shell, so a path an agent writes the way a person would still resolves.
 */
/**
 * `absolute` as `/`-separated segments of `root` (`.` for the root itself), or `undefined` outside it. Lexical: the
 * caller resolves symbolic links first when it must.
 */
export const insideRoot = (path: Path.Path, root: string, absolute: string): string | undefined => {
  const relative = path.relative(root, absolute)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative)) ? relative.split(path.sep).join('/') || '.' : undefined
}

/**
 * A path under a read root or a volume that stays closed: a hidden folder or file at its top, or a `.env` file anywhere.
 * The one guard `fs.read` and `fs.open` share, so opening any file cannot become a way around the file tools.
 */
export const isClosedRelative = (path: Path.Path, relative: string) =>
  (relative !== '.' && relative.startsWith('.')) || /^\.env(?:\..*)?$/u.test(path.basename(relative))

export const makeResolver = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const outside = (input: string, root: string, access: Access) =>
    new PathOutsideWorkspace({
      path: input,
      root,
      hint:
        access === 'read'
          ? `Use a path inside ${root} or inside a folder \`notre config search tools.readRoots\` names (none by default); a hidden folder at its top and .env files stay closed.`
          : `Use a path inside ${root}; paths are relative to the workspace root. Only reads reach other folders: ask the user to run this outside the workspace if it is really needed.`,
    })

  // A thread's JJ workspace folder deleted by hand is the usual cause; the tools never fall back to another directory.
  const missingRoot = (root: string) =>
    new FsFailure({
      path: root,
      message: `the workspace root ${root} does not exist`,
      hint: "If it is this thread's JJ workspace, `workspaces.remove` with `force: true` and `confirm: true` forgets it and `workspaces.create` makes a new one; otherwise create the directory or fix the configured project path.",
    })

  const inside = (root: string, absolute: string) => insideRoot(path, root, absolute)

  /** Real path of the nearest existing ancestor, with the missing tail appended. */
  const realOfNearest = (absolute: string): Effect.Effect<string | undefined, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      if (yield* fs.exists(absolute)) return yield* fs.realPath(absolute)
      const link = yield* Effect.option(fs.readLink(absolute))
      if (link._tag === 'Some') return undefined
      const parent = path.dirname(absolute)
      if (parent === absolute) return absolute
      const real = yield* realOfNearest(parent)

      return real === undefined ? undefined : path.join(real, path.basename(absolute))
    })

  /** A path under a read root that stays closed: a hidden folder or file at its top, or a `.env` file anywhere. */
  const closed = (relative: string) => isClosedRelative(path, relative)

  /**
   * The read root that holds what `absolute` really names (a link inside the workspace counts where it leads), or
   * `undefined`; only asked once the workspace root said no, so a call inside the workspace never pays for it.
   */
  const inReadRoot = (absolute: string) =>
    Effect.gen(function* () {
      const roots = yield* invoke(workspaceReadRoots, {}).pipe(
        Effect.map(answer => answer.roots),
        Effect.orElseSucceed(() => []),
      )
      if (roots.length === 0) return undefined
      const real = yield* realOfNearest(absolute).pipe(Effect.orElseSucceed(() => undefined))
      if (real === undefined) return undefined
      for (const readRoot of roots) {
        const realRoot = yield* Effect.option(fs.realPath(readRoot))
        if (realRoot._tag === 'None') continue
        const relative = inside(realRoot.value, real)
        if (relative !== undefined && !closed(relative)) return { root: realRoot.value, absolute: real, relative: absolute } satisfies Resolved
      }

      return undefined
    })

  /** `~` or `~/…` against `HOME`; anything else, or no home (a page, a worker), unchanged. */
  const expandHome = Effect.fnUntraced(function* (input: string) {
    if (input !== '~' && !input.startsWith('~/')) return input
    const home = yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))

    return Option.isSome(home) && home.value !== '' ? home.value + input.slice(1) : input
  })

  return Effect.fn('workspace resolve')(function* (input: string, access: Access = 'write') {
    const root = (yield* invoke(workspaceRoot, {})).root
    const expanded = yield* expandHome(input)
    const absolute = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(root, expanded)
    const relative = inside(root, absolute)
    const elsewhere = Effect.gen(function* () {
      const target = access === 'read' ? yield* inReadRoot(absolute) : undefined
      if (target === undefined) return yield* outside(input, root, access)

      return target
    })
    if (relative === undefined) return yield* elsewhere
    const realRoot = yield* fs.realPath(root).pipe(Effect.mapError(error => (isNotFound(error) ? missingRoot(root) : toFsFailure(root)(error))))
    const real = yield* realOfNearest(absolute).pipe(Effect.mapError(toFsFailure(input)))
    if (real === undefined || inside(realRoot, real) === undefined) return yield* elsewhere

    return { root, absolute, relative } satisfies Resolved
  })
})

export type Resolver = Effect.Success<typeof makeResolver>
