import { Effect, FileSystem, Path, Predicate, Record, Schema } from 'effect'
import { ImportScan } from '../tree-rules/rules/imports.ts'
import { CompositionImports } from './imports.ts'

/**
 * Which plugin packages a core statically needs (plans/work/cli-core-split.md S1, C1): the source-level twin of
 * `core-bundle.ts`. Starting at `apps/cli/src/main.ts`, it follows every import a module can load — static, and literal
 * `import()` — the way a bundle with every plugin outside `keep` left external would. A module of a kept package, of a
 * library (`packages/*`, `apps/*`), or the entry of a contract or registry subpath (`contracts`, `settings`, `builtin`…:
 * the command metadata the core carries for what it does not ship) is in, and so is every module it reaches inside its own
 * package. A **static** import of an outside plugin's runtime code (its root entry or any other subpath) is a violation:
 * that module fails to load as soon as its importer does. A dynamic one is a loader row and fails only when it runs.
 */

/** One static import of an outside plugin's runtime code. */
export interface CoreViolation {
  /** The importing file, repository-relative. */
  readonly from: string
  readonly specifier: string
  readonly packageName: string
}

interface ModuleImport {
  readonly specifier: string
  readonly dynamic: boolean
}

interface WorkspacePackage {
  readonly name: string
  readonly directory: string
  readonly plugin: boolean
  readonly exports: Record.ReadonlyRecord<string, string>
}

const Manifest = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, exports: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Json]))) }),
)

const valueImportsIn = (path: string, text: string): ReadonlyArray<ModuleImport> =>
  ImportScan.of({ path, text })
    .filter(entry => !entry.typeOnly)
    .map(({ specifier, dynamic }) => ({ specifier, dynamic }))

/** Every workspace package (`apps/*`, `packages/*`, `plugins/*`) with its string `exports`, by name. */
const workspacePackages = Effect.fn('composition workspace packages')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const packages = new Map<string, WorkspacePackage>()
  for (const group of ['apps', 'packages', 'plugins']) {
    for (const directory of (yield* fs.readDirectory(path.join(root, group))).toSorted()) {
      const file = path.join(root, group, directory, 'package.json')
      if (!(yield* fs.exists(file))) continue
      const manifest = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Manifest)))
      const exports = Record.filter(manifest.exports ?? {}, Predicate.isString)
      packages.set(manifest.name, { name: manifest.name, directory: `${group}/${directory}`, plugin: group === 'plugins', exports })
    }
  }

  return packages
})

/**
 * Reads the workspace once and answers closures for any number of kept sets: each file is parsed at most once, so asking
 * "is this carried package still needed" per package costs a graph walk, not a re-read.
 */
export const makeCoreClosure = Effect.fn('composition core-closure make')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const packages = yield* workspacePackages(root)
  const parsed = new Map<string, ReadonlyArray<ModuleImport>>()
  const importsOf = (file: string) =>
    Effect.gen(function* () {
      const cached = parsed.get(file)
      if (cached !== undefined) return cached
      const text = yield* fs.readFileString(path.join(root, file)).pipe(Effect.orElseSucceed(() => ''))

      const imports = valueImportsIn(file, text)
      parsed.set(file, imports)
      return imports
    })
  const bareTarget = (specifier: string) => {
    const name = specifier.split('/').slice(0, 2).join('/')
    const entry = packages.get(name)
    if (entry === undefined) return undefined
    const subpath = specifier.slice(name.length + 1)
    const exported = entry.exports[subpath === '' ? '.' : `./${subpath}`]
    return { entry, subpath, file: exported === undefined ? undefined : path.normalize(path.join(entry.directory, exported)) }
  }

  /** The static imports of outside plugin runtime code a core with `keep` makes, and the plugin packages it reaches. */
  const walk = (keep: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const violations: Array<CoreViolation> = []
      const seen = new Set<string>()
      const pending = ['apps/cli/src/main.ts']
      while (pending.length > 0) {
        const file = pending.pop() ?? ''
        if (seen.has(file)) continue
        seen.add(file)
        for (const imported of yield* importsOf(file)) {
          if (imported.specifier.startsWith('.')) {
            const target = path.normalize(path.join(path.dirname(file), imported.specifier))
            if (/\.tsx?$/u.test(target)) pending.push(target)
            continue
          }
          if (!imported.specifier.startsWith('@notrecode/')) continue
          const target = bareTarget(imported.specifier)
          if (target === undefined || target.file === undefined) continue
          const inside = !target.entry.plugin || keep.has(target.entry.name) || CompositionImports.contractSubpaths.has(target.subpath)
          if (inside) pending.push(target.file)
          else if (!imported.dynamic) violations.push({ from: file, specifier: imported.specifier, packageName: target.entry.name })
        }
      }

      return { violations, files: seen.size }
    })

  return { walk, plugins: [...packages.values()].filter(entry => entry.plugin).map(entry => entry.name) }
})

/**
 * The packages a core must carry beyond `keep` today, transitively: every package a violation names joins the kept set
 * until none is left. Each package maps to the violations that first pulled it in.
 */
export const carriedBeyond = Effect.fn('composition core-closure carried')(function* (options: {
  readonly closure: Effect.Success<ReturnType<typeof makeCoreClosure>>
  readonly keep: ReadonlySet<string>
}) {
  const kept = new Set(options.keep)
  const carried = new Map<string, ReadonlyArray<CoreViolation>>()
  for (;;) {
    const { violations } = yield* options.closure.walk(kept)
    if (violations.length === 0) return carried
    for (const violation of violations) {
      kept.add(violation.packageName)
      carried.set(violation.packageName, [...(carried.get(violation.packageName) ?? []), violation])
    }
  }
})
