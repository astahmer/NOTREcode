import { Schema } from 'effect'
import { parseSync, Visitor } from 'oxc-parser'

/** One source file, with the repository-relative path its imports are reported under. */
export interface SourceFile {
  readonly path: string
  readonly text: string
}

/** One plugin package of the workspace: its `plugins/<directory>` and its package name. */
export interface PluginPackage {
  readonly directory: string
  readonly name: string
}

/**
 * What one import of an `@notrecode` package is for, as plans/work/composition.md classifies it.
 *
 * 1. `type-only`: erased at compile time, so it loads nothing (`import type`, or every named specifier written `type`).
 * 2. `contract`: a value import of a published contract surface: a `packages/*` library's API (the composition core), or
 *    a plugin's `contracts`/`settings`/`schemas` subpath.
 * 3. `runtime`: a value import of a plugin's implementation — its root entry or any subpath that is not a contract. This
 *    is what a distribution owns, and what the boundary test refuses without an allowlist entry.
 * 4. `test-kit`: a package the CLI declares in `devDependencies` (`@notrecode/kernel-test`).
 * 5. `built-in registry`: a `/builtin` or `/builtins` subpath: registry entries a profile lists, not a plugin's code.
 */
export type ImportKind = 'type-only' | 'contract' | 'runtime' | 'test-kit' | 'built-in registry'

/**
 * The subpaths that carry no plugin implementation, and that anything may import statically: an operation's Schema, the
 * settings registry, the exposure lists, and `config` — the settings Schema a boot decodes, with the services and errors a
 * composition root wires from it. A plugin's root entry and every other subpath (`cli/*`, `seal`, `platform`, `render`, …)
 * are its runtime code.
 */
const contractSubpaths: ReadonlySet<string> = new Set([
  'contracts',
  'settings',
  'schemas',
  'options',
  'exposure',
  'exposures',
  'vocabulary',
  'manifest',
  'cli-settings',
  'settings-contracts',
  'vcs-source-contracts',
  'config',
])

/** The subpaths that list built-in registry entries: data and lazy loaders, not an implementation anything imports. */
const registrySubpaths: ReadonlySet<string> = new Set(['builtin', 'builtins'])

/** One import of a bare package a file writes, with the line it sits on. */
export interface DeclaredImport {
  /** The importing file, repository-relative. */
  readonly from: string
  readonly line: number
  /** The whole specifier, `@notrecode/threads/cli/threads`. */
  readonly specifier: string
  /** `@notrecode/threads`. */
  readonly packageName: string
  /** `cli/threads`, or `''` for the package root. */
  readonly subpath: string
  /** An `import(…)` expression: one row of a loader table, not a static edge of the module graph. */
  readonly dynamic: boolean
  /** A clause that binds nothing at runtime. */
  readonly typeOnly: boolean
}

/** A classified import: the declaration, and what it is for. */
export interface ClassifiedImport extends DeclaredImport {
  readonly kind: ImportKind
}

/** What a classification needs to know about the workspace: which packages are plugins, which are test kits. */
export interface CompositionContext {
  /** Every plugin package of the workspace: `plugins/*`, by name and directory. */
  readonly plugins: ReadonlyArray<PluginPackage>
  /** The packages `apps/cli` declares in `devDependencies`, by name. */
  readonly testKits: ReadonlySet<string>
}

/** One import of a plugin's runtime code. */
interface RuntimeCrossing extends DeclaredImport {
  /** The plugin directory it reaches into, `plugins/threads`. */
  readonly plugin: string
}

/**
 * One reviewed runtime import: the file, the specifier it writes (every specifier of that file when omitted, for a
 * generated loader table that names a plugin per command), and why it stays.
 */
const AllowedRuntimeImport = Schema.Struct({
  file: Schema.String,
  specifier: Schema.optionalKey(Schema.String),
  reason: Schema.NonEmptyString,
})
type AllowedRuntimeImport = typeof AllowedRuntimeImport.Type

/** `allow.json`: the distribution manifest the boundary answers to, the runtime imports reviewed so far, and the ones that stay module edges. */
export const RuntimeAllowlist = Schema.Struct({
  manifest: Schema.String,
  imports: Schema.Array(AllowedRuntimeImport),
  /** The plugin imports the core cannot defer: its boot composes the root services as a Layer before any plugin loads. */
  runtimeStatic: Schema.Array(AllowedRuntimeImport),
})
export type RuntimeAllowlist = typeof RuntimeAllowlist.Type

const lineStarts = (text: string): ReadonlyArray<number> => {
  const starts = [0]
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') starts.push(index + 1)
  return starts
}

const lineAt = (starts: ReadonlyArray<number>, offset: number): number => {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if ((starts[middle] ?? 0) <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

/** The package a specifier names: `@notrecode/threads` for `@notrecode/threads/cli/threads`, `effect` for `effect/Schema`. */
const packageOf = (specifier: string): string => {
  const segments = specifier.split('/')
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : (segments[0] ?? specifier)
}

/** A relative, absolute, subpath-import or runtime-builtin specifier names no dependency of a manifest. */
const isBareSpecifier = (specifier: string): boolean =>
  !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/u.test(specifier)

/** The specifier's subpath, `cli/threads`, or `''` when it names the package root. */
const subpathOf = (specifier: string): string => specifier.slice(packageOf(specifier).length).replace(/^\//u, '')

/** One specifier node of a static import or export: `type` tells which kind, the rest says what it binds. */
interface ClauseSpecifier {
  readonly type: string
  readonly importKind?: string
  readonly exportKind?: string
}

/** An all-`type` named clause binds nothing at runtime; a default or namespace specifier always binds a value. */
const bindsTypesOnly = (specifiers: ReadonlyArray<ClauseSpecifier>): boolean =>
  specifiers.length > 0 && specifiers.every(specifier => (specifier.importKind ?? specifier.exportKind) === 'type')

/**
 * Every import of a bare package one file writes: static, re-exported and dynamic, with whether its clause binds a value.
 * A relative specifier is a module of the same package, so it is not a dependency of the manifest.
 */
const declarationsIn = (file: SourceFile): ReadonlyArray<DeclaredImport> => {
  // A file importing nothing cannot declare a dependency: the prefilter keeps the scan to real parses.
  if (!/from\s*['"]|import\s*\(|import\s*['"]/u.test(file.text)) return []
  const starts = lineStarts(file.text)
  const found: Array<DeclaredImport> = []
  const record = (options: { readonly at: number; readonly specifier: string; readonly typeOnly: boolean; readonly dynamic: boolean }) =>
    found.push({
      from: file.path,
      line: lineAt(starts, options.at),
      specifier: options.specifier,
      packageName: packageOf(options.specifier),
      subpath: subpathOf(options.specifier),
      dynamic: options.dynamic,
      typeOnly: options.typeOnly,
    })
  const parsed = parseSync(file.path, file.text, { lang: file.path.endsWith('x') ? 'tsx' : 'ts' })
  new Visitor({
    ImportDeclaration: node => {
      record({ at: node.start, specifier: node.source.value, typeOnly: node.importKind === 'type' || bindsTypesOnly(node.specifiers), dynamic: false })
    },
    ExportNamedDeclaration: node => {
      const source = node.source
      if (source === null || source === undefined) return
      record({ at: node.start, specifier: source.value, typeOnly: node.exportKind === 'type' || bindsTypesOnly(node.specifiers ?? []), dynamic: false })
    },
    ExportAllDeclaration: node => record({ at: node.start, specifier: node.source.value, typeOnly: node.exportKind === 'type', dynamic: false }),
    ImportExpression: node => {
      if (node.source.type !== 'Literal' || typeof node.source.value !== 'string') return
      record({ at: node.start, specifier: node.source.value, typeOnly: false, dynamic: true })
    },
  }).visit(parsed.program)
  return found.filter(found => isBareSpecifier(found.specifier))
}

/** Every `@notrecode` import one file writes: the composition scan that `allow.json` and the boundary test judge. */
const importsIn = (file: SourceFile): ReadonlyArray<DeclaredImport> => declarationsIn(file).filter(entry => entry.packageName.startsWith('@notrecode/'))

/** The plugin a specifier belongs to, longest name first so `@notrecode/x-y` never matches `@notrecode/x`. */
const pluginOf = (specifier: string, plugins: ReadonlyArray<PluginPackage>): PluginPackage | undefined =>
  [...plugins].sort((left, right) => right.name.length - left.name.length).find(plugin => specifier === plugin.name || specifier.startsWith(`${plugin.name}/`))

/** What one import is for. Order matters: a type binding is erased before anything else can be said about it. */
const classify = (declared: DeclaredImport, context: CompositionContext): ImportKind => {
  if (declared.typeOnly) return 'type-only'
  if (context.testKits.has(declared.packageName)) return 'test-kit'
  if (registrySubpaths.has(declared.subpath)) return 'built-in registry'
  if (contractSubpaths.has(declared.subpath)) return 'contract'
  // A plugin's root entry and its remaining subpaths are its implementation; every other package is core API.
  const plugin = pluginOf(declared.specifier, context.plugins)
  return plugin === undefined ? 'contract' : 'runtime'
}

/** Every import one file writes, classified. */
const classified = (options: { readonly file: SourceFile; readonly context: CompositionContext }): ReadonlyArray<ClassifiedImport> =>
  importsIn(options.file).map(declared => ({ ...declared, kind: classify(declared, options.context) }))

/** Every import of a plugin's runtime code: what the boundary refuses unless `allow.json` reviewed that exact import. */
const crossingsIn = (options: { readonly files: ReadonlyArray<SourceFile>; readonly context: CompositionContext }): ReadonlyArray<RuntimeCrossing> =>
  options.files.flatMap(file =>
    classified({ file, context: options.context }).flatMap((entry): ReadonlyArray<RuntimeCrossing> => {
      if (entry.kind !== 'runtime') return []
      const plugin = pluginOf(entry.specifier, options.context.plugins)
      return plugin === undefined ? [] : [{ ...entry, plugin: plugin.directory }]
    }),
  )

/** A reviewed entry matches one file's exact specifier, or every specifier of a file when it names none. */
const isAllowed = (crossing: RuntimeCrossing, allow: ReadonlyArray<AllowedRuntimeImport>): boolean =>
  allow.some(entry => entry.file === crossing.from && (entry.specifier === undefined || entry.specifier === crossing.specifier))

/** `apps/cli/src/commands/setup.ts:2 imports @notrecode/plugin-manager/cli/setup-walk (a plugin's runtime code)`. */
const describe = (crossing: RuntimeCrossing): string =>
  `${crossing.from}:${crossing.line} imports ${crossing.specifier} (${crossing.plugin} runtime code${crossing.dynamic ? ', dynamically' : ''})`

/** Reading the CLI's imports, and judging which of them reach into a plugin's runtime code. Pure: the caller reads. */
export class CompositionImports {
  static readonly of = importsIn
  static readonly contractSubpaths: ReadonlySet<string> = new Set([...contractSubpaths, ...registrySubpaths])
  static readonly bindsTypesOnly = bindsTypesOnly
  /** Every package one file imports, `@notrecode` or not: what a manifest's `dependencies` are classified from. */
  static readonly declarations = declarationsIn
  static readonly classified = classified
  static readonly cross = crossingsIn
  static readonly allowed = isAllowed
  static readonly describe = describe
}
