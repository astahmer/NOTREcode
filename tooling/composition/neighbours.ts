/** One module and the workspace packages it imports, as the tree pass read them. */
interface ImportingModule {
  /** Repository-relative, `plugins/runs/src/plugin.ts`. */
  readonly path: string
  readonly specifiers: ReadonlyArray<string>
}

interface WorkspacePackage {
  /** `plugins/runs`. */
  readonly directory: string
  /** `@notrecode/runs`. */
  readonly name: string
}

/** Who imports whom, package to package: what a package ships, and what only its tests, benches and evidence reach. */
interface PackageGraph {
  readonly source: ReadonlyMap<string, ReadonlySet<string>>
  readonly tests: ReadonlyMap<string, ReadonlySet<string>>
}

/** `plugins/runs` for `plugins/runs/src/plugin.ts`, when the path is inside a package or a plugin. */
const packageOf = (path: string): string | undefined => /^(?:packages|plugins)\/[^/]+(?=\/)/u.exec(path)?.[0]

/** What a package ships: its `src/` and `ui/`, but for the test helpers it publishes and the tests that sit beside them. */
const ships = (path: string): boolean =>
  /^(?:packages|plugins)\/[^/]+\/(?:src|ui)\//u.test(path) && !/\/(?:test|testing)\/|(?:\/|-)testing\.tsx?$|\.test\.tsx?$/u.test(path)

/** `@notrecode/runs` for `@notrecode/runs/contracts`. */
const packageNameOf = (specifier: string): string => specifier.split('/').slice(0, 2).join('/')

const graphOf = (options: { readonly modules: ReadonlyArray<ImportingModule>; readonly packages: ReadonlyArray<WorkspacePackage> }): PackageGraph => {
  const directories = new Map(options.packages.map(entry => [entry.name, entry.directory]))
  const source = new Map<string, Set<string>>()
  const tests = new Map<string, Set<string>>()
  for (const { path, specifiers } of options.modules) {
    const from = packageOf(path)
    if (from === undefined) continue
    const edges = ships(path) ? source : tests
    for (const specifier of specifiers) {
      const to = directories.get(packageNameOf(specifier))
      if (to === undefined || to === from) continue
      const known = edges.get(from)
      if (known === undefined) edges.set(from, new Set([to]))
      else known.add(to)
    }
  }
  return { source, tests }
}

/** Every package `start` needs to run, through any number of others. */
const reachedFrom = (options: { readonly source: PackageGraph['source']; readonly start: string }): ReadonlySet<string> => {
  const reached = new Set<string>()
  const waiting = [options.start]
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop())
    for (const target of options.source.get(next) ?? []) {
      if (reached.has(target)) continue
      reached.add(target)
      waiting.push(target)
    }
  return reached
}

/**
 * `plugins/runs → plugins/threads`: the tests of the first import the second, whose own code needs the first. The two
 * cannot be tested, moved out or versioned apart, and one careless source import turns the pair into a real cycle.
 */
const testLoops = (graph: PackageGraph): ReadonlyArray<string> =>
  [...graph.tests].flatMap(([from, targets]) =>
    [...targets]
      .filter(to => graph.source.get(from)?.has(to) !== true && reachedFrom({ source: graph.source, start: to }).has(from))
      .map(to => `${from} → ${to}`),
  )

/** A plugin needing more plugins than this is composed of its neighbours more than it composes with them. */
const maxPluginDependencies = 5

/** The plugins past `maxPluginDependencies`, each with how many other plugins its own code imports, types included. */
const crowded = (graph: PackageGraph): ReadonlyMap<string, number> =>
  new Map(
    [...graph.source]
      .filter(([from]) => from.startsWith('plugins/'))
      .map(([from, targets]) => [from, [...targets].filter(to => to.startsWith('plugins/')).length] as const)
      .filter(([, count]) => count > maxPluginDependencies),
  )

/** Who depends on whom among packages and plugins, judged from imports alone. Pure: the guards and tests hand it the modules. */
export class Neighbours {
  static readonly maxPluginDependencies = maxPluginDependencies
  static readonly graph = graphOf
  static readonly testLoops = testLoops
  static readonly crowded = crowded
}
