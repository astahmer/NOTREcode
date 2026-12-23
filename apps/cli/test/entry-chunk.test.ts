import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { parseAst } from 'rolldown/parseAst'

/**
 * What a `notre` invocation pays before it can run: the entry chunk it parses and evaluates, then whatever that chunk
 * imports statically. `src/main.ts` defers the whole CLI (`import('./start.ts')`), so the entry must hold nothing but its
 * own few lines, `version.ts` and `@notrecode/host/process-name` — both import-free, so the bundler inlines them.
 *
 * A source-level `import()` is not the guarantee: the bundler decides what is a chunk. A command or a plugin reached by a
 * *static* import instead of a dynamic one lands in the entry chunk itself (the whole graph, 1.4 MiB: measured by adding
 * `import './commands/drop.ts'` to the entry) or in a chunk the entry then parses at start. This reads the bundle the
 * build actually wrote, so it sees the one that ships.
 *
 * The entry is the same file either way: `--no-web` only skips embedding the UI's own map, which lives in a chunk.
 */
const root = new URL('../../../', import.meta.url)

/**
 * 16 KiB. The entry is 1 085 B measured 2026-11-30 (Apple M4, `--no-web --no-binaries`): its own statements plus the two
 * import-free modules it inlines. One command or plugin pulled in statically costs two orders of magnitude more (1 404
 * KiB for `commands/drop.ts`), so the budget separates "a helper grew a little" from "a domain module is eager"; it is
 * the invariant that matters, not the 1 085 B.
 */
const entryBudgetBytes = 16 * 1024

/** Runs one command to completion, capturing what it printed: the build's own output names what failed. */
const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** The specifiers `file` imports statically: no `import()` among them, which is what makes them eager. */
const staticImports = (code: string): ReadonlyArray<string> => {
  const program = parseAst(code)
  const specifiers: Array<string> = []
  for (const statement of program.body) if (statement.type === 'ImportDeclaration') specifiers.push(statement.source.value)
  return specifiers
}

describe('the shipped bundle’s entry chunk', () => {
  it.live(
    'parses no command, plugin or other emitted chunk before it runs',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-entry-chunk-' })
          const dist = path.join(scratch, 'dist')
          // The shipped build, not a second bundler configuration beside it: `--no-binaries` stops before Bun compiles
          // the same file, and `--no-web` skips embedding the UI map this check does not read.
          const built = yield* run('node', [path.join(project, 'apps/cli/build.ts'), '--out-dir', dist, '--no-binaries', '--no-web'], {
            cwd: project,
          })
          assert.strictEqual(built.exitCode, 0, `the CLI build failed:\n${built.stdout}\n${built.stderr}`)

          // `notre.mjs` is one import of the entry, which carries the build's own name.
          const [own = '', ...others] = staticImports(yield* fs.readFileString(path.join(dist, 'notre.mjs')))
          assert.match(own, /^\.\/notre-[\w-]+\.mjs$/)
          assert.lengthOf(others, 0)
          const entry = path.join(dist, own)
          const entryCode = yield* fs.readFileString(entry)
          const entryBytes = Number((yield* fs.stat(entry)).size)

          // Every emitted chunk the entry parses at start, resolved as Node resolves it: only a relative specifier can be
          // one, since the build leaves `node:` and the native addons external.
          const chunksDir = path.dirname(entry)
          const eager: Array<{ readonly specifier: string; readonly file: string; readonly bytes: number }> = []
          for (const specifier of staticImports(entryCode)) {
            if (!specifier.startsWith('./')) continue
            const file = path.resolve(chunksDir, specifier)
            const info = yield* Effect.option(fs.stat(file))
            eager.push({ specifier, file, bytes: info._tag === 'Some' ? Number(info.value.size) : 0 })
          }
          assert.deepStrictEqual(
            eager.map(chunk => `${chunk.specifier} (${chunk.bytes} B)`),
            [],
            'the entry chunk statically imports an emitted chunk, so a `notre --version` parses it: find the static import that reaches it in `src/main.ts` (today only `version.ts` and `@notrecode/host/process-name`, both inlined)',
          )
          assert.isAtMost(
            entryBytes,
            entryBudgetBytes,
            `dist/${own} is ${entryBytes} B, over its ${entryBudgetBytes} B budget: a command or a plugin is reachable through a static import from the entry, and the bundler inlined its graph instead of deferring it to a chunk`,
          )

          // The bundle is the code-split one: a check that passes on a single-file bundle proves nothing about chunks.
          const names = yield* fs.readDirectory(path.join(dist, 'chunks'))
          assert.isAbove(names.length, 300, `the build emitted ${names.length} chunks: it did not split the CLI, so this check read nothing`)
          assert.isTrue(
            names.some(name => name.startsWith('start-')),
            'the bundle has no `start-*.mjs` chunk: the CLI itself is not the deferred chunk the entry loads',
          )
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      ),
    // One real CLI build of the whole repository (~4 s on an Apple M4).
    60_000,
  )
})
