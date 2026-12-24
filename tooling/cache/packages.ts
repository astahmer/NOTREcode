import { Effect, FileSystem, Path, Schema } from 'effect'
import { expandInclude } from '../typecheck/affected.ts'
import { WorkspaceGraph } from '../workspace-cycles/cycles.ts'
import { digest, type Tree } from './inputs.ts'

/**
 * Typecheck as per-unit work instead of one whole-tree run. A unit is a workspace package, or the files outside every
 * package (`tooling/`, `docs/`, `deploy/`, the root configs) as one unit. Its key covers its own sources and, for a
 * package, the sources of every workspace package it depends on, transitively: a landing that changes one plugin then
 * typechecks that plugin and its dependents, and every other unit's pass still describes these bytes.
 *
 * The `outside` unit is keyed by the packages its sources import, read from the import specifiers they name: a package
 * change reaches the tooling that imports it without hashing the whole tree, and a tooling change reaches only the
 * tooling files that changed.
 */

/** What one unit's verdict depends on: the directories tsrs has to check for it, and the files whose content decides it. */
export interface TypecheckUnit {
  /** Its identity in the cache, stable across checkouts: `package:<name>` or `outside`. */
  readonly id: string
  /** The report names it this way: the package name, or `outside every package`. */
  readonly label: string
  /** Repo-relative directories this unit contributes to a tsrs run. */
  readonly include: ReadonlyArray<string>
  /** Repo-relative files whose content decides the unit's verdict, sorted. */
  readonly inputs: ReadonlyArray<string>
}

/** Files a TypeScript program reads: sources, declaration files and the JSON it resolves (tsconfig, package.json). */
const typed = /\.(?:[cm]?[jt]s|tsx|mts|cts|json)$/u

/** One workspace package as typechecking needs it: its directory and its workspace dependencies, transitively closed later. */
interface Scope {
  readonly name: string
  readonly directory: string
  readonly dependencies: ReadonlyArray<string>
}

const isInside = (file: string, directory: string) => file === directory || file.startsWith(`${directory}/`)

/** The deepest package directory above a file, so a test package owns its own files. */
const ownerOf = (file: string, scopes: ReadonlyArray<Scope>) =>
  scopes.reduce<Scope | undefined>(
    (best, candidate) => (isInside(file, candidate.directory) && (best === undefined || candidate.directory.length > best.directory.length) ? candidate : best),
    undefined,
  )

const scopesOf = Effect.fn('cache typecheck scopes')(function* (root: string) {
  const path = yield* Path.Path
  const manifests = yield* WorkspaceGraph.load(root)

  const edges = WorkspaceGraph.edges(manifests)
  return manifests.flatMap(manifest =>
    manifest.name === undefined
      ? []
      : [
          {
            name: manifest.name,
            directory: path.relative(root, manifest.directory).split(path.sep).join('/'),
            dependencies: edges.filter(edge => edge.from === manifest.name).map(edge => edge.to),
          } satisfies Scope,
        ],
  )
})

/** Every package a unit's sources can reach by importing a workspace package, the unit's own one included. */
const closureOf = (start: ReadonlyArray<string>, scopes: ReadonlyArray<Scope>) => {
  const reached = new Set(start)
  const queue = [...start]
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    const scope = scopes.find(candidate => candidate.name === next)
    for (const dependency of scope?.dependencies ?? [])
      if (!reached.has(dependency)) {
        reached.add(dependency)
        queue.push(dependency)
      }
  }
  return [...reached]
}

/** The workspace package a bare import specifier names, or `undefined` for a builtin, a library or a relative path. */
const packageOf = (specifier: string, scopes: ReadonlyArray<Scope>): Scope | undefined => {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return undefined
  const parts = specifier.split('/')
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? '')
  return scopes.find(scope => scope.name === name)
}

/** The import specifiers one source names: every `from '…'`, `import '…'` and `import('…')`, which is what a module can resolve. */
const specifiersOf = (text: string) => [
  ...[...text.matchAll(/(?:^|[^.\w$])(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/gu)].map(match => match[1] ?? ''),
  ...[...text.matchAll(/(?:^|[^.\w$])import\s*(?:\(\s*)?['"]([^'"]+)['"]/gu)].map(match => match[1] ?? ''),
]

/**
 * The units of this checkout: the workspace packages whose directory holds a root-tsconfig `include` entry, plus one
 * `outside` unit for every include directory no package owns. A package with no include entry is checked through its
 * files' imports and has no unit of its own, so the set of files a run covers is the set of include directories, which is
 * what the whole-repository run covers too.
 */
export const unitsOf = Effect.fn('cache typecheck units')(function* (input: { readonly root: string; readonly tree: Tree }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = input.root
  const scopes = yield* scopesOf(root)
  const text = yield* fs.readFileString(path.join(root, 'tsconfig.json'))
  const config = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ include: Schema.Array(Schema.String) })))(text)
  const directories = yield* expandInclude({ root, include: config.include })
  const units: Array<TypecheckUnit> = []
  const outsideInclude: Array<string> = []
  const owned = new Map<string, Array<string>>()
  for (const entry of directories) {
    const scope = ownerOf(entry.directory, scopes)
    if (scope === undefined) outsideInclude.push(entry.directory)
    else owned.set(scope.name, [...(owned.get(scope.name) ?? []), entry.directory])
  }
  // Group the tree's typed files by the deepest directory any unit reads, in one pass: a unit's inputs are then the
  // groups of its own directories and of its dependencies'. A whole-tree scan per unit costs seconds on 11k files.
  const deepest = [...scopes.map(scope => scope.directory), ...outsideInclude, ...directories.map(entry => entry.directory)]
    .filter((directory, index, all) => all.indexOf(directory) === index)
    .sort((left, right) => right.length - left.length)
  const grouped = new Map<string, Array<string>>()
  for (const file of input.tree.keys()) {
    if (!typed.test(file)) continue
    const directory = deepest.find(candidate => isInside(file, candidate))
    if (directory !== undefined) grouped.set(directory, [...(grouped.get(directory) ?? []), file])
  }
  const typedUnder = (directory: string) =>
    (grouped.get(directory) ?? []).concat(
      ...directories.filter(entry => entry.directory !== directory && isInside(entry.directory, directory)).map(entry => grouped.get(entry.directory) ?? []),
    )
  for (const [name, include] of [...owned].sort(([left], [right]) => (left < right ? -1 : 1))) {
    const scope = scopes.find(candidate => candidate.name === name)
    if (scope === undefined) continue
    const inputs = [
      ...new Set(
        closureOf([name], scopes)
          .flatMap(dependency => scopes.find(candidate => candidate.name === dependency)?.directory)
          .filter((directory): directory is string => directory !== undefined)
          .flatMap(typedUnder),
      ),
    ].sort()
    units.push({ id: `package:${name}`, label: name, include: include.sort(), inputs })
  }
  if (outsideInclude.length > 0) {
    // Entries that select files (`deploy/*.ts`, `vitest.config.ts`) are no directory: a whole-repository run reads them,
    // so the outside unit hashes them too, and a change to one rechecks the outside unit.
    const literal: Array<string> = []
    for (const entry of config.include) {
      if (entry.includes('*')) {
        // `deploy/*.ts`, `poc/*/*.ts`: `*` stays inside one path segment, and only files are collected.
        const pattern = new RegExp(
          `^${entry
            .split('*')
            .map(part => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&'))
            .join('[^/]*')}$`,
          'u',
        )
        for (const file of input.tree.keys()) if (pattern.test(file) && typed.test(file)) literal.push(file)
        continue
      }
      const info = yield* fs.stat(path.join(root, entry)).pipe(Effect.orElseSucceed((): { readonly type: string } | undefined => undefined))
      if (info?.type === 'File' && input.tree.has(entry) && typed.test(entry)) literal.push(entry)
    }
    const own = [...outsideInclude.flatMap(typedUnder), ...literal]
    // The packages the outside sources import: a change to one of their types reaches the tooling that uses it.
    const imported = new Set<string>()
    for (const file of own) {
      const source = yield* fs.readFileString(path.join(root, file)).pipe(Effect.orElseSucceed(() => ''))
      for (const specifier of specifiersOf(source)) {
        const scope = packageOf(specifier, scopes)
        if (scope !== undefined) imported.add(scope.name)
      }
    }
    for (const dependency of closureOf([...imported], scopes))
      for (const file of typedUnder(scopes.find(candidate => candidate.name === dependency)?.directory ?? '')) own.push(file)
    units.push({
      id: 'outside',
      label: 'outside every package',
      include: outsideInclude.sort(),
      inputs: [...new Set(own)].sort(),
    })
  }

  return units
})

/** Repository files that decide how every unit runs, whatever the typecheck tooling imports. */
const pinned = ['package.json', 'tsconfig.base.json', 'tsconfig.json', 'pnpm-workspace.yaml']
/** Where a typecheck starts, and this file: it splits the units and names the checker's arguments. */
const runEntries = ['tooling/typecheck/main.ts', 'tooling/cache/packages.ts']
/** What counts whole when an import cannot be read from the text. */
const runRoots = ['tooling/typecheck', 'tooling/gate-cache', 'tooling/cache']

/** The run the units of a landing get. It is here because its arguments decide a verdict, so they have to end the passes. */
export const checkerArgs = (include: ReadonlyArray<string>) => ['tooling/typecheck/main.ts', '--include', include.join(','), '--no-cache', '--no-state']

/** An import whose module is only known when it runs. */
const computedImport = /(?:^|[^.\w$])import\s*\(\s*[^'"\s]/u

/**
 * The tooling files that decide a typecheck: what the entries import, read from their sources, so a new helper counts from
 * the change that imports it, and a README, a test or a trusted key there ends no pass. A computed import could load any
 * file: then every file of the tooling folders counts.
 */
const decidingFiles = Effect.fn('cache typecheck tooling')(function* (input: { readonly root: string; readonly tree: Tree }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const reached = new Set(runEntries.filter(file => input.tree.has(file)))
  for (const file of reached) {
    const source = yield* fs.readFileString(path.join(input.root, file)).pipe(Effect.orElseSucceed(() => ''))
    if (computedImport.test(source)) return [...input.tree.keys()].filter(name => reached.has(name) || runRoots.some(root => isInside(name, root))).sort()
    for (const specifier of specifiersOf(source)) {
      if (specifier.startsWith('.'))
        reached.add(
          path
            .relative(input.root, path.resolve(input.root, path.dirname(file), specifier))
            .split(path.sep)
            .join('/'),
        )
    }
  }

  return [...reached].sort()
})

/** The part of a unit's key that no unit owns: the toolchain, and the files that decide how a typecheck runs at all. */
export const typecheckToolchain = Effect.fn('cache typecheck toolchain')(function* (input: {
  readonly root: string
  readonly tree: Tree
  readonly toolchain: ReadonlyArray<string>
}) {
  const files = [...pinned.filter(file => input.tree.has(file)).sort(), ...(yield* decidingFiles(input))]

  return [...input.toolchain, ...files.map(file => `${file} ${input.tree.get(file) ?? 'missing'}`)]
})

/** One unit's key: its identity, the toolchain, and the content id of every file its verdict depends on. */
export const unitKey = (input: { readonly unit: TypecheckUnit; readonly tree: Tree; readonly toolchain: ReadonlyArray<string> }) =>
  digest([
    'typecheck unit v1',
    input.unit.id,
    ...input.toolchain,
    ...input.unit.inputs.map(file => `${file} ${input.tree.get(file) ?? 'missing'}`),
    // the directories it checks, so a dropped include entry cannot serve an old pass for a smaller scope
    ...input.unit.include.map(directory => `include ${directory}`),
  ])
