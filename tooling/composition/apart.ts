import { ownDirectory, type PathClimb } from '../tree-rules/rules/path-climbs.ts'

/**
 * Whether a plugin still works from another repository: its files name only packages its manifests declare, and none of
 * them reaches a file by a path that leaves the plugin (`README.md`, G20 and G22).
 */

interface Imported {
  readonly specifier: string
  readonly typeOnly: boolean
}

/** What one manifest lets its files import: `runtime` is installed for a consumer, `all` adds the dev dependencies. */
export interface Declared {
  readonly name: string
  readonly runtime: ReadonlySet<string>
  readonly all: ReadonlySet<string>
}

/** The package a bare specifier names; nothing for a relative path, a Node built-in, a virtual module or a `#` import. */
const packageOf = (specifier: string): string | undefined => {
  if (/^[./#]/u.test(specifier) || /^[a-z]+:/u.test(specifier)) return undefined
  return specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')
}

/**
 * G22: the packages one file imports that nothing declares. A test may use what its own package or the plugin declares:
 * both are installed with it. `src/` may load only what a consumer gets, so a dev dependency counts there for types alone.
 */
const undeclared = (options: {
  readonly path: string
  readonly imports: ReadonlyArray<Imported>
  readonly plugin: Declared
  readonly test: Declared | undefined
}): ReadonlyArray<string> => {
  const shipped = options.path.split('/')[2] === 'src'
  const missing = options.imports.flatMap(({ specifier, typeOnly }) => {
    const name = packageOf(specifier)
    if (name === undefined || name === options.plugin.name || name === options.test?.name) return []
    if (shipped && !typeOnly) return options.plugin.runtime.has(name) ? [] : [name]
    return options.plugin.all.has(name) || options.test?.all.has(name) === true ? [] : [name]
  })

  return [...new Set(missing)]
}

/** The directories a path out of a plugin can mean in this repository; any other target is text, such as `../../etc/passwd`. */
const roots: ReadonlySet<string> = new Set(['apps', 'packages', 'tooling', 'docs', 'plans', 'verification', 'packs', 'poc'])

/**
 * G20: where one file's paths leave its plugin, as the package or root directory each reaches (`.` is the repository
 * root). `directories` are the plugin directories that exist, so a made-up neighbour in a fixture is not a finding.
 */
const outside = (options: { readonly path: string; readonly climbs: ReadonlyArray<PathClimb>; readonly directories: ReadonlySet<string> }) => {
  const own = ownDirectory(options.path)
  const reached = options.climbs.flatMap(({ target }) => {
    if (target === own || target.startsWith(`${own}/`)) return []
    if (target === '') return ['.']
    const [root = '', name] = target.split('/')
    if (root === 'plugins') return name === undefined ? ['plugins'] : options.directories.has(`plugins/${name}`) ? [`plugins/${name}`] : []
    return roots.has(root) ? [name === undefined ? root : `${root}/${name}`] : []
  })

  return [...new Set(reached)]
}

export class PluginApart {
  static readonly undeclared = undeclared
  static readonly outside = outside
}
