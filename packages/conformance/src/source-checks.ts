import { Effect, FileSystem, Path } from 'effect'
import { type CheckResult, type Finding, Results } from './report.ts'

const sourceFile = /\.(?:[cm]?[jt]s|tsx)$/u
const skippedDirectories = new Set(['node_modules', '.git', 'dist', '.runtime', 'artifacts'])

/** Node built-ins under their bare names (`fs`): the same escape hatch as the `node:` scheme. */
const bareBuiltins = [
  'assert',
  'buffer',
  'child_process',
  'cluster',
  'crypto',
  'dgram',
  'dns',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'readline',
  'stream',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
].join('|')

// Static imports and re-exports, dynamic `import()` and `require()`, also inside template strings that become child
// scripts (the same reach as tooling/tree-rules/node-adapters.ts).
const nodeSpecifier = new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)["'\`](node:[\\w/]+|(?:${bareBuiltins})["'\`])`, 'gu')

const walk = Effect.fn('conformance walk')(function* (directory: string): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const nested = yield* Effect.forEach(
    names.filter(name => !skippedDirectories.has(name)),
    name =>
      Effect.gen(function* () {
        const full = path.join(directory, name)
        const info = yield* fs.stat(full).pipe(Effect.option)
        if (info._tag === 'None') return []
        if (info.value.type === 'Directory') return yield* walk(full)

        return sourceFile.test(name) ? [full] : []
      }),
    { concurrency: 8 },
  )

  return nested.flat()
})

/**
 * No `node:*` import anywhere in the plugin's sources (AGENTS.md, Effect 5): Effect platform services keep it running
 * on Node, Bun, workerd and the browser. `allow` lists `<relative file>: <specifier>` exceptions, one reviewed adapter each.
 */
export const checkNoNodeImports = (options: { readonly directory: string; readonly allow?: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const allow = new Set(options.allow ?? [])
    const files = yield* walk(options.directory)
    const findings = yield* Effect.forEach(
      files,
      file =>
        Effect.map(fs.readFileString(file).pipe(Effect.orElseSucceed(() => '')), (text): ReadonlyArray<Finding> => {
          const relative = path.relative(options.directory, file)
          return [...text.matchAll(nodeSpecifier)].flatMap(match => {
            const specifier = (match[1] ?? '').replace(/["'`]$/u, '')
            if (allow.has(`${relative}: ${specifier}`)) return []
            const line = text.slice(0, match.index).split('\n').length
            return [
              {
                severity: 'error',
                message: `${relative}:${line} imports ${specifier}`,
                fix: 'Use the Effect platform service instead (FileSystem, Path, effect/process ChildProcess, effect/http, effect/socket, effect/crypto) and provide the platform layer at the entry point.',
              },
            ]
          })
        }),
      { concurrency: 8 },
    )

    return Results.of('no-node-imports', findings.flat(), `${files.length} source files`) satisfies CheckResult
  }).pipe(Effect.withSpan('conformance scan', { attributes: { directory: options.directory } }))
