import { Schema } from 'effect'
import { ImportScan } from '../tree-rules/rules/imports.ts'

/**
 * One plugin of the workspace and the specifiers its `exports` map publishes. A plugin is a package like any other: the
 * exports map is its contract, and everything under `src/` that the map does not name is internal.
 */
export interface PluginPackage {
  /** `plugins/<directory>`, repository-relative. */
  readonly directory: string
  /** The package name, `@notrecode/keep-awake`. */
  readonly name: string
  /** Every specifier a consumer may import: `@notrecode/keep-awake`, `@notrecode/keep-awake/contracts`. */
  readonly specifiers: ReadonlySet<string>
}

/** One source file, with the repository-relative path its importers are reported under. */
export interface SourceFile {
  readonly path: string
  readonly text: string
}

/** One source file as the check judges it: the specifiers it imports, each with the line it sits on. */
interface ImportingFile {
  readonly path: string
  readonly imports: ReadonlyArray<{ readonly specifier: string; readonly line: number }>
}

/** Why an import crossed into another plugin's files instead of its contract. */
type CrossingReason =
  /** The specifier names a subpath the other package's `exports` map does not publish. */
  | 'unexported-subpath'
  /** A relative path whose target lands inside another plugin's directory. */
  | 'relative-into-another-plugin'
  /** A published specifier, but neither a contract subpath nor one the target lists in `notrecode.extends`. */
  | 'non-contract-subpath'

/** One import that reaches into another plugin's `src/` instead of importing what that package publishes. */
interface CrossPluginImport {
  /** The importing file, repository-relative. */
  readonly from: string
  /** Its plugin directory, `plugins/models`. */
  readonly importer: string
  /** The plugin it reaches into, `plugins/observability`. */
  readonly imported: string
  readonly specifier: string
  readonly line: number
  readonly reason: CrossingReason
}

/** One reviewed crossing kept on purpose: the file, the specifier, and why it stays. */
export const AllowedCrossing = Schema.Struct({
  from: Schema.String,
  specifier: Schema.String,
  reason: Schema.NonEmptyString,
})
export type AllowedCrossing = typeof AllowedCrossing.Type

/** The plugin directory a repository-relative path belongs to, `plugins/models`, or `undefined` outside `plugins/`. */
const pluginPathOf = (path: string): string | undefined => {
  const segments = path.split('/')
  if (segments.length < 3 || segments[0] !== 'plugins') return undefined
  return `plugins/${segments[1] ?? ''}`
}

/** A relative specifier resolved against the importing file's directory, with no `.` or `..` left. */
const resolveRelative = (from: string, specifier: string): string => {
  const base = from.split('/').slice(0, -1)
  for (const segment of specifier.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') base.pop()
    else base.push(segment)
  }
  return base.join('/')
}

/** The plugin whose package name the specifier starts with, longest name first so `@a/b-c` never matches `@a/b`. */
const ownerOf = <Candidate extends Pick<PluginPackage, 'name'>>(specifier: string, candidates: ReadonlyArray<Candidate>): Candidate | undefined =>
  [...candidates]
    .sort((left, right) => right.name.length - left.name.length)
    .find(plugin => specifier === plugin.name || specifier.startsWith(`${plugin.name}/`))

/**
 * Every import that reaches into another plugin's files instead of the contract it publishes. A plugin may import its own
 * files however it likes, and any other package (a `packages/*` library, a third-party module) is none of this check's
 * business: the rule is plugin to plugin, through the exported surface.
 */
const crossingsIn = (options: {
  readonly files: ReadonlyArray<ImportingFile>
  readonly plugins: ReadonlyArray<PluginPackage>
}): ReadonlyArray<CrossPluginImport> =>
  options.files.flatMap(file => {
    const importer = pluginPathOf(file.path)
    if (importer === undefined) return []
    return file.imports.flatMap(({ specifier, line }): ReadonlyArray<CrossPluginImport> => {
      if (specifier.startsWith('.')) {
        const reached = pluginPathOf(resolveRelative(file.path, specifier))
        if (reached === undefined || reached === importer) return []
        return [{ from: file.path, importer, imported: reached, specifier, line, reason: 'relative-into-another-plugin' }]
      }
      const owner = ownerOf(specifier, options.plugins)
      if (owner === undefined || owner.directory === importer) return []
      // The exports map is the contract: a specifier it publishes is the plugin's public surface, anything else is not.
      if (owner.specifiers.has(specifier)) return []
      return [{ from: file.path, importer, imported: owner.directory, specifier, line, reason: 'unexported-subpath' }]
    })
  })

/**
 * The subpaths another plugin may import (plans composition §2.3.3): the operation Schemas, the settings and config
 * Schemas. Anything else is the target's implementation, reachable only through `Kernel.invoke` or a subpath the target
 * lists in its manifest's `notrecode.extends`.
 */
const contractSubpaths: ReadonlySet<string> = new Set(['contracts', 'settings', 'config', 'schemas'])

/**
 * Every import of another plugin that is not through its contract: its root entry, `cli/*`, `render`, … `extensions` names,
 * per package, the extension subpaths its manifest declares (`notrecode.extends`).
 */
const nonContractIn = (options: {
  readonly files: ReadonlyArray<ImportingFile>
  readonly plugins: ReadonlyArray<Pick<PluginPackage, 'directory' | 'name'>>
  readonly extensions: ReadonlyMap<string, ReadonlySet<string>>
}): ReadonlyArray<CrossPluginImport> =>
  options.files.flatMap(file => {
    const importer = pluginPathOf(file.path)
    if (importer === undefined) return []
    return file.imports.flatMap(({ specifier, line }): ReadonlyArray<CrossPluginImport> => {
      const owner = ownerOf(specifier, options.plugins)
      if (owner === undefined || owner.directory === importer) return []
      const subpath = specifier.slice(owner.name.length + 1)
      if (contractSubpaths.has(subpath.split('/')[0] ?? '') || options.extensions.get(owner.name)?.has(subpath) === true) return []
      return [{ from: file.path, importer, imported: owner.directory, specifier, line, reason: 'non-contract-subpath' }]
    })
  })

/** A crossing is allowed by the exact pair (`from`, `specifier`), so an edited path or specifier stops matching. */
const isAllowed = (crossing: CrossPluginImport, allow: ReadonlyArray<AllowedCrossing>): boolean =>
  allow.some(entry => entry.from === crossing.from && entry.specifier === crossing.specifier)

/** `plugins/models/src/plugin.ts:2 imports @notrecode/x/src/y (that subpath is not in the package exports)`. */
const reasons = {
  'unexported-subpath': 'that subpath is not in the package exports',
  'relative-into-another-plugin': "a relative path into another plugin's files",
  'non-contract-subpath': 'not a contract subpath nor one the plugin lists in notrecode.extends',
} satisfies Record<CrossingReason, string>

const describe = (crossing: CrossPluginImport): string => `${crossing.from}:${crossing.line} imports ${crossing.specifier} (${reasons[crossing.reason]})`

/** Reading plugin imports, and judging which of them cross a plugin boundary. Pure: the test hands it the imports. */
export class PluginImports {
  /** Every module specifier one file imports: a static `import`, a re-`export`, and a dynamic `import()`, type-only or not. */
  static readonly of = ImportScan.of
  static readonly pluginOf = pluginPathOf
  static readonly cross = crossingsIn
  static readonly nonContract = nonContractIn
  static readonly allowed = isAllowed
  static readonly describe = describe
}
