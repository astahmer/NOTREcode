import { Effect, FileSystem, Path } from 'effect'
import { type ImportGraph, Outside } from './outside.ts'
import { ownerOf } from './scope.ts'

/**
 * Which packages a typecheck run has to cover.
 *
 * `tsrs -p <project>` checks the packages a project lists plus what they import, so a narrowed project misses the
 * packages that import the changed one: a changed signature breaks its dependents, which is exactly the error a
 * typecheck gate exists to catch. tsrs cannot be handed a project and files (`TS5042`), so the scope is a generated
 * tsconfig whose `include` holds the directories of the changed packages and of every package that depends on them,
 * transitively, over the pnpm workspace graph.
 *
 * A source or JSON file outside every workspace package (`tooling/`, `vitest.config.ts`) is followed through the
 * relative imports that name it (`outside.ts`): the packages among its readers join the closure, and the readers the
 * root `include` lists are checked themselves. A package the change reaches is followed the same way to the files outside
 * every package that import it, by its name or by a path into it: no manifest names those either. A change neither
 * closure can bound keeps the whole-repository run: the root tsconfigs, the lockfile, a patch, a base the repository
 * cannot diff against, or a closure wide enough that narrowing buys nothing, which is what a shared package looks like.
 */

/** One directory the root tsconfig's `include` selects, with the entry that selected it. */
export interface IncludeDirectory {
  readonly entry: string
  readonly directory: string
}

/** A workspace package as this scope needs it: its repo-relative directory and its workspace dependencies. */
export interface PackageScope {
  readonly name: string
  readonly directory: string
  readonly dependencies: ReadonlyArray<string>
}

/** What one run covers. */
export interface TypecheckPlan {
  readonly mode: 'all' | 'affected' | 'none'
  /** Why the run covers what it covers: printed, never parsed. */
  readonly reason: string
  /** The packages an `affected` run covers, sorted; empty when the run covers the whole repository. */
  readonly packages: ReadonlyArray<string>
  /** The repo-relative `include` directories of an `affected` run; empty for `all`, which uses the root tsconfig. */
  readonly include: ReadonlyArray<string>
}

/** What a plan knows of the files outside every package. */
interface OutsideFiles {
  readonly graph: ImportGraph
  readonly include: ReadonlyArray<string>
  /** Whether the root manifest changed in `scripts` alone. */
  readonly scriptsOnly: boolean
}

/** A closure that covers this share of the workspace is the whole repository in all but name. */
const defaultCoverageLimit = 0.6

const all = (reason: string): TypecheckPlan => ({ mode: 'all', reason, packages: [], include: [] })

/** Files no TypeScript program imports or resolves: prose, pictures, plain text, recorded output, shell scripts, JSON with comments (`resolveJsonModule` takes `.json` alone). */
const unread = /\.(jsonc|md|mdx|png|jpe?g|gif|webp|avif|svg|txt|log|sh|bash|zsh)$/iu

/** A file whose readers the relative imports name. A declaration file is not one: its ambient types reach files that import nothing. */
const followed = (file: string) => /\.(?:ts|tsx|mts|json)$/u.test(file) && !/\.d\.m?ts$/u.test(file) && !/(?:^|\/)(?:package|tsconfig[^/]*)\.json$/u.test(file)

/** The reverse of the workspace graph: for each package, the packages that depend on it. */
const dependentsOf = (packages: ReadonlyArray<PackageScope>): Map<string, ReadonlyArray<string>> => {
  const dependents = new Map<string, Array<string>>()
  for (const pkg of packages)
    for (const dependency of pkg.dependencies) if (dependency !== pkg.name) dependents.set(dependency, [...(dependents.get(dependency) ?? []), pkg.name])
  return dependents
}

/** Every package reachable from `roots` by following dependents: the packages one change can break. */
const closureOf = (options: { readonly roots: ReadonlyArray<string>; readonly dependents: Map<string, ReadonlyArray<string>> }): ReadonlySet<string> => {
  const reached = new Set(options.roots)
  const queue = [...options.roots]
  for (let next = queue.pop(); next !== undefined; next = queue.pop())
    for (const dependent of options.dependents.get(next) ?? [])
      if (!reached.has(dependent)) {
        reached.add(dependent)
        queue.push(dependent)
      }
  return reached
}

/** For each package, the files elsewhere that import it by its name or by a path into it, each with the package that owns it. */
const enteredFrom = (graph: ImportGraph, packages: ReadonlyArray<PackageScope>) => {
  const entered = new Map<string, Map<string, string | undefined>>()
  const names = new Set(packages.map(pkg => pkg.name))
  const owners = new Map<string, string | undefined>()
  const nameOf = (file: string) => {
    const folder = file.slice(0, Math.max(file.lastIndexOf('/'), 0))
    if (!owners.has(folder)) owners.set(folder, ownerOf(folder, packages)?.name)
    return owners.get(folder)
  }
  for (const [to, importers] of graph.importers) {
    const name = names.has(to) ? to : nameOf(to)
    if (name === undefined) continue
    const known = entered.get(name) ?? new Map<string, string | undefined>()
    entered.set(name, known)
    for (const from of importers) {
      const owner = nameOf(from)
      if (owner !== name) known.set(from, owner)
    }
  }
  return entered
}

/**
 * The scope a set of changed files needs. `changed` and every directory are repository-relative, so the decision is a
 * pure function of the workspace graph and the `include` directories the caller expanded from disk.
 */
export const plan = (options: {
  readonly changed: ReadonlyArray<string>
  readonly packages: ReadonlyArray<PackageScope>
  readonly include: ReadonlyArray<IncludeDirectory>
  readonly coverageLimit?: number
  /** The imports of the repository, and the root `include`: without them a file outside every package means the whole repository. */
  readonly outside?: OutsideFiles | undefined
}): TypecheckPlan => {
  if (options.changed.length === 0) return all('no file changed since the base')
  // A note, a picture or a shell script is in no program: it cannot break a type, so it cannot widen the run (2026-12-07:
  // a skill's feature-map.md made a one-plugin line typecheck the whole repository; 2026-12-10: a shell-only line ran the
  // whole repository, OOM-killed tsrs twice and was refused as `gate=typecheck`). With nothing readable left, there is
  // nothing to check: `none` skips the run instead of spending the gate's 45-100 s on main's own tree.
  const read = options.changed.filter(file => !unread.test(file))
  if (read.length === 0) return { mode: 'none', reason: 'only files no program reads changed', packages: [], include: [] }
  const roots = new Set<string>()
  const files = new Set<string>()
  /** Adds what reads a file outside every package; returns the file whose imports cannot be followed, if one is among them. */
  const follow = (file: string, outside: OutsideFiles) => {
    const readers = Outside.readers(file, outside.graph)
    for (const reader of readers.files) {
      const owner = ownerOf(reader, options.packages)
      if (owner !== undefined) roots.add(owner.name)
      else if (!reader.endsWith('.json') && Outside.listed(reader, outside.include)) files.add(reader)
    }

    return readers.opaque
  }
  for (const file of read) {
    const owner = ownerOf(file, options.packages)
    if (owner !== undefined) {
      roots.add(owner.name)
      continue
    }
    const { outside } = options
    // The root manifest: a new script changes nothing the compiler reads, unless a source imports the manifest itself.
    const manifest = file === 'package.json' && outside?.scriptsOnly === true
    if (outside === undefined || !(manifest || followed(file))) return all(`${file} is outside every workspace package`)
    const opaque = follow(file, outside)
    if (opaque !== undefined) return all(`${opaque} holds an import that names no file, and ${file} reaches it`)
  }
  if (roots.size === 0 && files.size === 0) return { mode: 'none', reason: 'no program reads what changed', packages: [], include: [] }
  const dependents = dependentsOf(options.packages)
  let reached = closureOf({ roots: [...roots], dependents })
  if (options.outside !== undefined) {
    const entered = enteredFrom(options.outside.graph, options.packages)
    const seen = new Set<string>()
    // A file outside can lead back into a package (a test that imports a tooling helper): the closure grows until a round
    // adds nothing. A computed import among these readers widens nothing: the reader is known, and what it computes is `any`.
    for (let size = -1; size !== reached.size; reached = closureOf({ roots: [...roots], dependents })) {
      size = reached.size
      for (const name of reached)
        for (const [file, owner] of entered.get(name) ?? []) {
          if (seen.has(file) || (owner !== undefined && reached.has(owner))) continue
          seen.add(file)
          if (owner === undefined) follow(file, options.outside)
          // Its package as a whole would pull in what depends on that one, which is most of the workspace: the files that
          // read the import are checked alone, and a type passed on through that package's own name is left to the whole run.
          else for (const reader of Outside.readers(file, options.outside.graph).files) if (Outside.listed(reader, options.outside.include)) files.add(reader)
        }
    }
  }
  const affected = options.packages.filter(pkg => reached.has(pkg.name))
  const limit = options.coverageLimit ?? defaultCoverageLimit
  if (affected.length >= Math.ceil(options.packages.length * limit))
    return all(`${affected.length} of ${options.packages.length} workspace packages depend on the change`)
  const directories = options.include.filter(entry => reached.has(ownerOf(entry.directory, options.packages)?.name ?? '')).map(entry => entry.directory)
  const alone = [...files].filter(file => !reached.has(ownerOf(file, options.packages)?.name ?? ''))
  const include = [...new Set([...directories, ...alone])].toSorted()
  // A root package outside the include directories is checked by no scope of its own: the whole run decides.
  if (include.length === 0 || (affected.length > 0 && directories.length === 0)) return all('no included directory belongs to an affected package')
  return {
    mode: 'affected',
    reason: `${affected.length} of ${options.packages.length} workspace packages depend on the change${alone.length === 0 ? '' : `, ${String(alone.length)} files outside them`}`,
    packages: affected.map(pkg => pkg.name).toSorted(),
    include,
  }
}

/** One `include` segment against one directory name: `*` stays inside the name, as a tsconfig pattern does. */
const matches = (segment: string, name: string): boolean => {
  const [head, ...tail] = segment.split('*')
  if (head === undefined) return false
  if (!name.startsWith(head)) return false
  let cursor = head.length
  for (const part of tail) {
    const index = part === '' ? cursor : name.indexOf(part, cursor)
    if (index === -1) return false
    cursor = index + part.length
  }
  return segment.endsWith('*') || cursor === name.length
}

/**
 * Every directory under `root` the root tsconfig's `include` selects: a literal path, or `*` segments expanded from
 * disk. Entries that select files (`deploy/*.ts`, `vitest.config.ts`) select no directory and are dropped here; a run
 * that needs them is the whole-repository run, because they are outside every workspace package.
 */
export const expandInclude = Effect.fn('expand include')(function* (options: {
  readonly root: string
  readonly include: ReadonlyArray<string>
}): Effect.fn.Return<ReadonlyArray<IncludeDirectory>, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const expand = (directories: ReadonlyArray<string>, segments: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      const [segment, ...rest] = segments
      if (segment === undefined) return directories
      if (!segment.includes('*'))
        return yield* expand(
          directories.map(directory => path.join(directory, segment)),
          rest,
        )
      const next: Array<string> = []
      for (const directory of directories) {
        const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        for (const entry of entries) if (matches(segment, entry)) next.push(path.join(directory, entry))
      }
      return yield* expand(next, rest)
    })
  const found = yield* Effect.forEach(options.include, entry =>
    Effect.gen(function* () {
      const selected: Array<IncludeDirectory> = []
      for (const candidate of yield* expand([options.root], entry.split('/'))) {
        const info = yield* fs.stat(candidate).pipe(Effect.orElseSucceed((): { readonly type: string } | undefined => undefined))
        if (info?.type === 'Directory') selected.push({ entry, directory: path.relative(options.root, candidate).split(path.sep).join('/') })
      }

      return selected
    }),
  )

  return found.flat()
})
