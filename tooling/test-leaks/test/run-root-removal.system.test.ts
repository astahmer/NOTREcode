import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A run's temporary root goes with the run: real vitest runs with the leak check's setup, each on a scratch temporary
 * directory of its own. Only a real run shows it, because the root is made and removed in vitest's main process, and a
 * killed one runs no teardown at all.
 */

/** Four short vitest starts at most in one case, about 2 s each on an idle host. */
const timeout = 60_000

const repoRoot = (path: Path.Path) => path.resolve(import.meta.dirname, '../../..')

/** Leaves a directory in the run's temporary directory, as a browser or a library does. */
const leave = (prefix: string) => `await leave('${prefix}')`
const head = [
  "import * as NodeServices from '@effect/platform-node/NodeServices'",
  "import { Effect, FileSystem } from 'effect'",
  'const leave = prefix => Effect.runPromise(Effect.gen(function* () {',
  '  const fs = yield* FileSystem.FileSystem',
  "  yield* fs.writeFileString(`${yield* fs.makeTempDirectory({ prefix })}/file`, 'left')",
  '}).pipe(Effect.provide(NodeServices.layer)))',
]
const files = {
  // Names no harness makes, so the check never speaks of them: what real runs leave.
  'green.test.mjs': [...head, `test('green', async () => { ${leave('playwright-artifacts-')} })`],
  'red.test.mjs': [...head, `test('red', async () => { ${leave('playwright-artifacts-')}; expect(1).toBe(2) })`],
  // The prefix is this file's own, so the report has a test to name.
  'leaking.test.mjs': [...head, `test('leaks a home', async () => { ${leave('notrecode-run-root-leak-')} })`],
  'waiting.test.mjs': [
    ...head,
    `test('waits', async () => { ${leave('playwright-artifacts-')}; console.log('WAITING'); await new Promise(() => {}) }, 60_000)`,
  ],
}
export const leakPrefix = { prefix: 'notrecode-run-root-leak-' }

const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const install = repoRoot(path)
  const root = yield* fs.makeTempDirectoryScoped({ directory: path.join(install, 'node_modules'), prefix: '.run-root-fixture-' })
  const temporary = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-run-roots-' }))
  const setup = path.join(install, 'tooling/test-leaks/global.ts')
  const config = path.join(root, 'vitest.config.mjs')
  yield* fs.writeFileString(
    config,
    `export default { test: { globals: true, include: ['*.test.mjs'], pool: 'threads', globalSetup: [${JSON.stringify(setup)}] } }\n`,
  )
  yield* Effect.forEach(Object.entries(files), ([name, lines]) => fs.writeFileString(path.join(root, name), `${lines.join('\n')}\n`))

  const start = (file: string, env: Record<string, string> = {}) =>
    spawner.spawn(
      ChildProcess.make(
        'node',
        [path.join(install, 'node_modules/vitest/vitest.mjs'), 'run', '--root', root, '--config', config, file, '--disable-console-intercept'],
        {
          cwd: root,
          env: { NO_COLOR: '1', CI: '1', TMPDIR: temporary, NOTRECODE_TEST_KEEP_TMP: '', ...env },
          extendEnv: true,
          stdin: 'ignore',
        },
      ),
    )
  /** One run to its end. */
  const run = (file: string, env?: Record<string, string>) =>
    Effect.gen(function* () {
      const child = yield* start(file, env)
      const [code, output] = yield* Effect.all([child.exitCode, Stream.mkString(Stream.decodeText(child.all))], { concurrency: 'unbounded' })

      return { code: Number(code), output }
    }).pipe(Effect.scoped)
  /** A run ended by `signal` while its test is going. */
  const cut = (signal: 'SIGTERM' | 'SIGKILL') =>
    Effect.gen(function* () {
      const child = yield* start('waiting.test.mjs')
      yield* Stream.decodeText(child.all).pipe(
        Stream.splitLines,
        Stream.takeUntil(line => line.includes('WAITING')),
        Stream.runDrain,
      )
      const during = yield* fs.readDirectory(temporary)
      yield* child.kill({ killSignal: signal }).pipe(Effect.ignore)
      yield* Effect.exit(child.exitCode)

      return during
    }).pipe(Effect.scoped)
  const left = Effect.map(fs.readDirectory(temporary), names => [...names].sort())
  return { temporary, run, cut, left }
})

describe('a test run’s temporary root goes with the run', () => {
  it.live(
    'when it ends green, when it ends red, and when a signal cuts it',
    () =>
      Effect.gen(function* () {
        const { run, cut, left } = yield* project
        const green = yield* run('green.test.mjs')
        assert.strictEqual(green.code, 0, green.output)
        assert.deepStrictEqual(yield* left, [], 'a green run leaves nothing')

        const red = yield* run('red.test.mjs')
        assert.strictEqual(red.code, 1, red.output)
        assert.deepStrictEqual(yield* left, [], 'a red run leaves nothing')

        assert.strictEqual((yield* cut('SIGTERM')).length, 1, 'the run had a root while its test ran')
        assert.deepStrictEqual(yield* left, [], 'a stopped run leaves nothing')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'and the report still names the test that left a home behind',
    () =>
      Effect.gen(function* () {
        const { run, left } = yield* project
        const leaking = yield* run('leaking.test.mjs')
        assert.notStrictEqual(leaking.code, 0, 'a leaked home fails the run')
        assert.match(leaking.output, /notrecode-run-root-leak-\w+\n\s+holds file\n\s+made by tooling\/test-leaks\/test\/run-root-removal\.system\.test\.ts/u)
        assert.deepStrictEqual(yield* left, [])

        yield* run('leaking.test.mjs', { NOTRECODE_TEST_KEEP_TMP: '1' })
        assert.strictEqual((yield* left).length, 1, 'the root stays when asked')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a later run removes what a killed one left once it is old, and never a root in use or one nobody signed',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { temporary, run, cut, left } = yield* project
        const [killed = ''] = yield* cut('SIGKILL')
        assert.deepStrictEqual(yield* left, [killed], 'a killed run cannot remove its root')

        yield* run('green.test.mjs')
        assert.deepStrictEqual(yield* left, [killed], 'its owner is gone, but it is too young to take')

        const longAgo = new Date('2026-01-01T00:00:00Z')
        const owner = path.join(temporary, killed, '.run-owner')
        const [deadPid = '', namespace = ''] = (yield* fs.readFileString(owner)).split('\n')
        const root = Effect.fn(function* (name: string, signed: string | undefined) {
          yield* fs.makeDirectory(path.join(temporary, name, 'node-compile-cache'), { recursive: true })
          if (signed === undefined) return yield* fs.utimes(path.join(temporary, name), longAgo, longAgo)
          yield* fs.writeFileString(path.join(temporary, name, '.run-owner'), signed)
          yield* fs.utimes(path.join(temporary, name, '.run-owner'), longAgo, longAgo)
        })
        yield* fs.utimes(owner, longAgo, longAgo)
        yield* root('mtr-in-use', `${process.pid}\n${namespace}\n`)
        yield* root('mtr-sandbox', `${deadPid}\npid:[1]\n`)
        yield* root('mtr-unsigned', undefined)
        yield* root('someone-else', `${deadPid}\n${namespace}\n`)

        yield* run('green.test.mjs')
        assert.deepStrictEqual(yield* left, ['mtr-in-use', 'mtr-sandbox', 'mtr-unsigned', 'someone-else'])
        assert.isTrue(yield* fs.exists(path.join(temporary, 'mtr-in-use', 'node-compile-cache')))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
