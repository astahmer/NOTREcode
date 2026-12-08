import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, type PlatformError, Schema, Stdio } from 'effect'
import { Audit, type DefinedOperation, type Finding, type PackageShape, type SourceFile } from './rules.ts'

/**
 * `pnpm run audit <path…> [--json] [--report]`: the mechanical half of the principles-audit skill. Prints a findings
 * table (rule → status → evidence → fix) for every TypeScript file and package under the paths. Exits 1 when an
 * `error` finding exists, unless `--report`.
 */

class AuditFindings extends Schema.TaggedError<AuditFindings>()('AuditFindings', { message: Schema.String, hint: Schema.String }) {}

class AuditUsage extends Schema.TaggedError<AuditUsage>()('AuditUsage', { message: Schema.String, hint: Schema.String }) {}

const skipped = new Set(['node_modules', 'dist', '.turbo', 'coverage'])

/** Walks without descending into `skipped` directories or symlinks (pnpm links every package into node_modules). */
const listFiles = (root: string): Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const info = yield* fs.stat(root)
    if (info.type === 'File') return [root]
    if (info.type !== 'Directory') return []
    const entries = (yield* fs.readDirectory(root)).filter(entry => !skipped.has(entry) && !entry.startsWith('.'))
    const nested = yield* Effect.forEach(entries, entry => listFiles(path.join(root, entry)), { concurrency: 8 })
    return nested.flat()
  })

const readSources = (files: ReadonlyArray<string>, repoRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const typescript = files.filter(file => /\.tsx?$/.test(file) && !file.endsWith('.d.ts'))
    return yield* Effect.forEach(
      typescript,
      file => Effect.map(fs.readFileString(file), (text): SourceFile => ({ path: path.relative(repoRoot, file), text })),
      { concurrency: 16 },
    )
  })

/**
 * Package roots at or below the target: directories holding a package.json. A `test/` directory with its own manifest
 * is its parent's test suite, split out so its dependencies cannot close a workspace cycle: not a package to audit.
 */
const packagesUnder = (files: ReadonlyArray<string>, repoRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const manifests = files.filter(file => path.basename(file) === 'package.json')
    const roots = manifests
      .map(file => path.dirname(file))
      .filter(root => !(path.basename(root) === 'test' && manifests.includes(path.join(path.dirname(root), 'package.json'))))
    return yield* Effect.forEach(
      roots,
      root =>
        Effect.gen(function* () {
          const hasReadme = yield* fs.exists(path.join(root, 'README.md'))
          const testFiles = files.filter(file => file.startsWith(path.join(root, 'test') + path.sep) && /\.test\.tsx?$/.test(file)).length
          return { root: path.relative(repoRoot, root) || '.', hasReadme, testFiles } satisfies PackageShape
        }),
      { concurrency: 8 },
    )
  })

/**
 * Everything the repository classifies: every `{ _tag: 'Tool' | 'Internal' | 'View', operation }` exposure entry, and the
 * identifiers inside `exposeTools(...)` calls (entries built by mapping over operation constants), in the source of
 * every plugin, package and app. The transport allowlist (`packages/runtime/src/exposure.ts`) is not exposure: it says
 * which client may call what, not which channels offer it.
 */
const exposureIndex = (repoRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const roots = ['plugins', 'packages', 'apps'].map(root => path.join(repoRoot, root))
    const files = (yield* Effect.forEach(roots, root => Effect.flatMap(fs.exists(root), exists => (exists ? listFiles(root) : Effect.succeed([]))))).flat()
    const sources = yield* readSources(
      files.filter(file => file.includes(`${path.sep}src${path.sep}`)),
      repoRoot,
    )
    const reports = sources
      .filter(
        source =>
          source.text.includes("'Tool'") || source.text.includes("'Internal'") || source.text.includes("'View'") || source.text.includes('exposeTools('),
      )
      .map(Audit.analyzeFile)
    const entries = reports.flatMap(report => report.exposureEntries)
    return {
      ids: new Set(entries.flatMap(entry => (entry.id === undefined ? [] : [entry.id]))),
      names: new Set([
        ...reports.flatMap(report => report.exposedNames),
        ...entries.flatMap(entry => (entry.constName === undefined ? [] : [entry.constName])),
      ]),
    }
  })

const parseArgs = (argv: ReadonlyArray<string>) => ({
  paths: argv.filter(argument => !argument.startsWith('--')),
  json: argv.includes('--json'),
  report: argv.includes('--report'),
})

const summary = (findings: ReadonlyArray<Finding>, operations: ReadonlyArray<DefinedOperation>, files: number): string => {
  const count = (severity: Finding['severity']) => findings.filter(finding => finding.severity === severity).length
  const byRule = new Map<string, number>()
  for (const finding of findings) byRule.set(finding.rule, (byRule.get(finding.rule) ?? 0) + 1)
  const rules = [...byRule.entries()].map(([rule, total]) => `${rule} ${total}`).join(', ')
  return `${files} files, ${operations.length} operations: ${count('error')} error, ${count('warn')} warn, ${count('info')} info${rules === '' ? '' : ` (${rules})`}`
}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const args = parseArgs(yield* (yield* Stdio.Stdio).args)
  if (args.paths.length === 0)
    return yield* new AuditUsage({ message: 'no path to audit', hint: 'pass one or more paths: pnpm run audit packages/kernel [--json] [--report]' })
  const repoRoot = path.resolve('.')
  const files = (yield* Effect.forEach(args.paths, target => listFiles(path.resolve(target)))).flat()
  const sources = yield* readSources(files, repoRoot)
  const reports = sources.map(Audit.analyzeFile)
  const operations = reports.flatMap(report => report.operations)
  const exposure = yield* exposureIndex(repoRoot)
  const findings = Audit.sortFindings([
    ...reports.flatMap(report => report.findings),
    ...(yield* packagesUnder(files, repoRoot)).flatMap(Audit.packageFindings),
    ...Audit.exposureFindings({ operations, exposedIds: exposure.ids, exposedNames: exposure.names }),
  ])
  if (args.json) yield* Console.log(JSON.stringify({ findings, operations: operations.map(operation => operation.id) }, null, 2))
  else {
    yield* Console.log(findings.length === 0 ? 'No findings.' : Audit.markdownTable(findings))
    yield* Console.log(`\n${summary(findings, operations, sources.length)}`)
  }
  const errors = findings.filter(finding => finding.severity === 'error').length
  if (errors > 0 && !args.report)
    return yield* new AuditFindings({
      message: `${errors} error finding(s)`,
      hint: 'fix them (the Fix column says how), or rerun with --report to only list them',
    })
})

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
