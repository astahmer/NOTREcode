import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * The two recorders main-check loads together: `trace-reads.ts` charges a file with what it reads, and `trace-coverage.ts`
 * reads every module the file loaded to hash and map it. Those reads are the recorder's. Charged to the file, each module
 * the file imports would look like a data input, and the selector would never carry the file (2026-12-22: the packages
 * recording read 1488 paths for `packages/sdk/test/codegen.test.ts`, 281 without them). This runs a scratch Vitest project
 * with both recorders and proves the file's trace holds its own read and not the module it imports.
 *
 * One child run with source-mapped coverage: 120 s leaves room on a loaded machine, a healthy run takes about 3 s.
 */
const timeout = 120_000

const Trace = Schema.Struct({ file: Schema.String, read: Schema.Array(Schema.String) })

const testFile = [
  "import { expect, test } from 'vitest'",
  "import { twice } from './lib.ts'",
  '',
  "const fs = process.getBuiltinModule('fs')",
  '',
  "test('reads its data file and calls an imported function', () => {",
  "  expect(fs.readFileSync('data.txt', 'utf8')).toBe('data')",
  '  expect(twice(2)).toBe(4)',
  '})',
  '',
].join('\n')

const configFile = (install: string) =>
  [
    'export default {',
    '  test: {',
    `    projects: [{ test: { name: 'trace-fixture', include: ['*.test.ts'], hookTimeout: 60_000, setupFiles: [${JSON.stringify(`${install}/tooling/vitest/trace-reads.ts`)}, ${JSON.stringify(`${install}/tooling/vitest/trace-coverage.ts`)}] } }],`,
    '  },',
    '}',
    '',
  ].join('\n')

describe('trace recorders', () => {
  it.effect(
    'the coverage recorder reads the modules a file loaded without charging them to the file',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const install = path.resolve(import.meta.dirname, '../../..')
          const root = yield* fs.makeTempDirectoryScoped({ directory: path.join(install, 'node_modules'), prefix: '.trace-fixture-' })
          yield* fs.writeFileString(path.join(root, 'vitest.config.ts'), configFile(install))
          yield* fs.writeFileString(path.join(root, 'lib.ts'), 'export const twice = (value: number) => value * 2\n')
          yield* fs.writeFileString(path.join(root, 'data.txt'), 'data')
          yield* fs.writeFileString(path.join(root, 'a.test.ts'), testFile)

          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const handle = yield* spawner.spawn(
            ChildProcess.make('node', [path.join(install, 'node_modules/vitest/vitest.mjs'), 'run', '--root', root, '--isolate', '--no-color'], {
              cwd: root,
              env: { NO_COLOR: '1', CI: '1', NOTRECODE_TRACE_READS: '1', NOTRECODE_TRACE_COVERAGE: '1' },
              extendEnv: true,
            }),
          )
          const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], { concurrency: 'unbounded' })
          assert.strictEqual(Number(exitCode), 0, output)

          // The coverage recorder ran: it observed the imported module, which it had to read to do so.
          const coverage = JSON.parse(yield* fs.readFileString(path.join(root, 'node_modules/.vitest/coverage/a.test.ts.json')))
          assert.property(coverage.modules, 'lib.ts')
          const trace = Schema.decodeUnknownSync(Schema.fromJsonString(Trace))(
            yield* fs.readFileString(path.join(root, 'node_modules/.vitest/reads/a.test.ts.json')),
          )
          assert.include(trace.read, 'data.txt')
          assert.notInclude(trace.read, 'lib.ts')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
