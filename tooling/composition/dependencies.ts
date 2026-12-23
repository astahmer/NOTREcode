import { CompositionImports, type DeclaredImport, type ImportingFile } from './imports.ts'

/**
 * What one direct dependency of a package manifest is for, decided from the imports the package writes — never from the
 * declaration itself. `plans/work/composition.md` ("Dependency classification") holds the table this produces.
 *
 * 1. `runtime`: a value import under `src/`, so the package's own code loads it: it stays in `dependencies`. A `/builtin`
 *    or `/builtins` subpath is its own verdict (`built-in registry`) because it is a registry entry, not an
 *    implementation, but it is still a module the code evaluates.
 * 2. `type-only`: `src/` names it in an erased clause only, so nothing loads: a `devDependency`.
 * 3. `test kit`: nothing under `src/` names it; the tests and the build scripts do: a `devDependency`.
 * 4. `unused`: nothing names it. Nothing keeps it.
 *
 * A bundle external (`tooling/build-externals.ts`) nothing imports is still `runtime`: the bundle leaves its specifier as
 * an import that resolves from the package's own `node_modules` (`@lydell/node-pty` for the CLI's terminals).
 */
export type DependencyVerdict = 'runtime' | 'built-in registry' | 'type-only' | 'test kit' | 'unused'

/** The section of the manifest a dependency is declared in. */
type DependencySection = 'dependencies' | 'devDependencies'

/** One direct dependency, and the imports that decide what it is for. */
export interface DependencyClass {
  readonly name: string
  readonly section: DependencySection
  readonly verdict: DependencyVerdict
  /** The imports behind the verdict, `<file>:<line> <specifier>`, the first few: the evidence a removal is argued on. */
  readonly evidence: ReadonlyArray<string>
  /** How many imports of it the package's `src/` binds as a value, erases as a type, and loads dynamically. */
  readonly srcValue: number
  readonly srcTypeOnly: number
  readonly srcDynamic: number
  /** How many imports of it the package's tests and build scripts write. */
  readonly other: number
}

/** A package manifest as this check reads it: the two sections a direct dependency can be declared in. */
export interface DependencyManifest {
  readonly dependencies?: Readonly<Record<string, string>> | undefined
  readonly devDependencies?: Readonly<Record<string, string>> | undefined
}

/** Every import of a package the sources write, split by which side of `src/` writes it. */
interface Usage {
  readonly srcValue: Array<DeclaredImport>
  readonly srcTypeOnly: Array<DeclaredImport>
  readonly other: Array<DeclaredImport>
}

const empty = (): Usage => ({ srcValue: [], srcTypeOnly: [], other: [] })

/** Every import the package writes, once, indexed by the package it names: the sources are parsed one time. */
const usageByPackage = (options: { readonly src: ReadonlyArray<ImportingFile>; readonly other: ReadonlyArray<ImportingFile> }): ReadonlyMap<string, Usage> => {
  const usage = new Map<string, Usage>()
  const add = (entry: DeclaredImport, inSrc: boolean) => {
    const found = usage.get(entry.packageName) ?? empty()
    if (!inSrc) found.other.push(entry)
    else if (entry.typeOnly) found.srcTypeOnly.push(entry)
    else found.srcValue.push(entry)
    usage.set(entry.packageName, found)
  }
  for (const file of options.src) for (const entry of CompositionImports.declarations(file)) add(entry, true)
  for (const file of options.other) for (const entry of CompositionImports.declarations(file)) add(entry, false)
  return usage
}

/** The registry subpaths of `imports.ts`: a package reached only through one of them is a registry entry, not code. */
const registrySubpath = (entry: DeclaredImport): boolean => entry.subpath === 'builtin' || entry.subpath === 'builtins'

const verdictOf = (usage: Usage, external: boolean): DependencyVerdict => {
  if (usage.srcValue.length > 0) return usage.srcValue.every(registrySubpath) ? 'built-in registry' : 'runtime'
  if (external) return 'runtime'
  if (usage.srcTypeOnly.length > 0) return 'type-only'
  if (usage.other.length > 0) return 'test kit'
  return 'unused'
}

const describe = (entry: DeclaredImport): string => `${entry.from}:${entry.line} ${entry.specifier}`

/**
 * Every direct dependency of one package, classified from its imports.
 *
 * `src` is the package's `src/` and `other` everything else it compiles: its tests, its build scripts. The split is what
 * makes `test kit` different from `runtime` — a package only `src/` erases is a `devDependency`, and a package `src/`
 * loads is not.
 */
export const classifyDependencies = (options: {
  readonly manifest: DependencyManifest
  readonly src: ReadonlyArray<ImportingFile>
  readonly other: ReadonlyArray<ImportingFile>
  /** Specifiers the package's bundle leaves as runtime imports: `bundleExternals`. */
  readonly externals?: ReadonlyArray<string | RegExp>
}): ReadonlyArray<DependencyClass> => {
  const declared: ReadonlyArray<readonly [string, DependencySection]> = [
    ...Object.keys(options.manifest.dependencies ?? {}).map(name => [name, 'dependencies'] as const),
    ...Object.keys(options.manifest.devDependencies ?? {}).map(name => [name, 'devDependencies'] as const),
  ]
  const usage = usageByPackage({ src: options.src, other: options.other })
  return declared
    .map(([name, section]) => {
      const found = usage.get(name) ?? empty()
      const imports = [...found.srcValue, ...found.srcTypeOnly, ...found.other]
      const external = (options.externals ?? []).some(entry => (typeof entry === 'string' ? entry === name : entry.test(name)))
      return {
        name,
        section,
        verdict: verdictOf(found, external),
        evidence: imports.length === 0 && external ? ['tooling/build-externals.ts bundle external'] : imports.slice(0, 3).map(describe),
        srcValue: found.srcValue.length,
        srcTypeOnly: found.srcTypeOnly.length,
        srcDynamic: found.srcValue.filter(entry => entry.dynamic).length,
        other: found.other.length,
      } satisfies DependencyClass
    })
    .sort((left, right) => left.name.localeCompare(right.name))
}

/** The order a table reads them in: what `src/` loads first, then what it erases, then the dev side, then nothing. */
export const dependencyVerdicts: ReadonlyArray<DependencyVerdict> = ['runtime', 'built-in registry', 'type-only', 'test kit', 'unused']

/** One dependency class as the table row the plan shows. */
export const dependencyRow = (entry: DependencyClass): ReadonlyArray<string> => [
  entry.name,
  entry.section,
  entry.verdict,
  `${entry.srcValue}${entry.srcDynamic > 0 ? ` (${entry.srcDynamic} dynamic)` : ''}`,
  String(entry.srcTypeOnly),
  String(entry.other),
]

/**
 * The `@notrecode` packages `apps/cli/package.json` must declare: the distribution's `core` — what the client names itself —
 * plus every package a generated table of the release names. The tables are the client's whole plugin surface (one loader
 * per command, one per contract module, the entry list), so this set is the install a release needs and nothing more.
 */
const expectedCliDependencies = (options: { readonly core: ReadonlyArray<string>; readonly tables: ReadonlyArray<ImportingFile> }): ReadonlyArray<string> =>
  [...new Set([...options.core, ...options.tables.flatMap(table => CompositionImports.of(table).map(entry => entry.packageName))])].sort()

/**
 * The plugin dependencies a manifest declares: the `@notrecode` `dependencies` that are a plugin package of the workspace,
 * a `core` name, or a package a generated table names. A client's own libraries (`@notrecode/runtime`, `@notrecode/kernel`)
 * are its API, not a plugin set: the distribution decides the second only.
 */
const pluginDependencies = (options: {
  readonly manifest: DependencyManifest
  readonly plugins: ReadonlySet<string>
  readonly expected: ReadonlyArray<string>
}): ReadonlyArray<string> =>
  Object.keys(options.manifest.dependencies ?? {})
    .filter(name => options.plugins.has(name) || options.expected.includes(name))
    .sort()

/**
 * Where a manifest and the distribution disagree, one line each: a package the release needs and the manifest does not
 * install, then one it installs and nothing of the release names. Both are the same defect seen from either side — an
 * install and a command set that no longer match.
 */
const dependencyGap = (options: { readonly declared: ReadonlyArray<string>; readonly expected: ReadonlyArray<string> }): ReadonlyArray<string> => [
  ...options.expected.filter(name => !options.declared.includes(name)).map(name => `${name} is in the release, not in the manifest`),
  ...options.declared.filter(name => !options.expected.includes(name)).map(name => `${name} is in the manifest, not in the release`),
]

/**
 * A client manifest's plugin dependencies, decided by the distribution rather than by the manifest itself: the set a
 * release needs, the set the manifest declares, and the lines where the two disagree.
 */
export class CliDependencies {
  /** What `apps/cli/package.json` must install: the distribution's `core` plus every package a generated table names. */
  static readonly expected = expectedCliDependencies
  /** What it does install, limited to plugin packages, `core` names and the packages those tables name. */
  static readonly declared = pluginDependencies
  /** The disagreement, one line per package, both directions. */
  static readonly gap = dependencyGap
}
