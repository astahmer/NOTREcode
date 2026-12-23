import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `yield-to-gate.ts` in a real Vitest run of two files, one worker. The first file to run takes the gate's lock for a
 * "gate" process and goes on; that process writes its line two seconds after the file ended, then dies. Each writes to
 * one journal, so its order is the proof: the running file ends, nothing starts under the gate, the next file goes on.
 *
 * One child Vitest run: 60 s leaves room on a loaded machine, a healthy run takes about 4 s.
 */
const timeout = 60_000

const testFile = (name: string) =>
  [
    "import { expect, test } from 'vitest'",
    "const fs = process.getBuiltinModule('fs')",
    // Vitest's own limit is 1 s here: a wait inside a test or a hook would be red.
    `test('${name}', async () => {`,
    '  expect(process.env.NOTRECODE_YIELD_TO_GATE).toBe(undefined)',
    "  fs.appendFileSync('journal', 'start\\n')",
    "  if (!fs.existsSync('lock')) {",
    "    fs.mkdirSync('lock')",
    "    fs.copyFileSync('gate.pid', 'lock/pid')",
    '    await new Promise(resolve => setTimeout(resolve, 200))',
    '  }',
    "  fs.appendFileSync('journal', 'end\\n')",
    '})',
    '',
  ].join('\n')

const gate = 'echo $$ >gate.tmp && mv gate.tmp gate.pid; until grep -qs end journal; do sleep 0.1; done; sleep 2; echo gate >>journal'

describe('yield to a landing gate', () => {
  it.effect(
    'while a gate holds the host no new test file starts, the running one ends, and the run goes on after the gate',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const install = path.resolve(import.meta.dirname, '../../..')
        const root = yield* fs.makeTempDirectoryScoped({ directory: path.join(install, 'node_modules'), prefix: '.yield-fixture-' })
        const setup = JSON.stringify(path.join(install, 'tooling/vitest/yield-to-gate.ts'))
        yield* fs.writeFileString(
          path.join(root, 'vitest.config.ts'),
          `export default { test: { include: ['*.test.ts'], testTimeout: 1000, hookTimeout: 1000, setupFiles: [${setup}] } }\n`,
        )
        yield* fs.writeFileString(path.join(root, 'a.test.ts'), testFile('a'))
        yield* fs.writeFileString(path.join(root, 'b.test.ts'), testFile('b'))
        yield* spawner.spawn(ChildProcess.make('bash', ['-c', gate], { cwd: root, stdin: 'ignore' }))
        const started = 'until [ -s gate.pid ]; do sleep 0.05; done; exec node "$0" run --root . --maxWorkers=1 --no-color'
        const run = yield* spawner.spawn(
          ChildProcess.make('bash', ['-c', started, path.join(install, 'node_modules/vitest/vitest.mjs')], {
            cwd: root,
            env: { NO_COLOR: '1', CI: '1', NOTRECODE_YIELD_TO_GATE: path.join(root, 'lock') },
            extendEnv: true,
            stdin: 'ignore',
          }),
        )
        const [code, output] = yield* Effect.all([run.exitCode, Stream.mkString(Stream.decodeText(run.all))], { concurrency: 'unbounded' })
        assert.strictEqual(Number(code), 0, output)
        assert.strictEqual(yield* fs.readFileString(path.join(root, 'journal')), 'start\nend\ngate\nstart\nend\n')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
