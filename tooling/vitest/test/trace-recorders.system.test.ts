import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `trace-reads.ts` charges a test file with what it reads. Each case runs a scratch Vitest project with it and reads the
 * traces it wrote.
 *
 * One child run: 120 s leaves room on a loaded machine, a healthy run takes about 3 s.
 */
const timeout = 120_000

/** What keep-awake runs under `systemd-inhibit`: `keep-awake.test.ts` holds it to the same text. */
const keepAwakeWait = ['sh', '-c', 'while kill -0 "$1" 2>/dev/null; do sleep 2; done', 'notrecode', '1']

const Trace = Schema.Struct({ file: Schema.String, read: Schema.Array(Schema.String), ran: Schema.optionalKey(Schema.Array(Schema.String)) })

const elementModule = [
  'export class Chip extends HTMLElement {}',
  "export const defineChip = () => { if (customElements.get('trace-chip') === undefined) customElements.define('trace-chip', Chip) }",
  '',
].join('\n')

const elementTest = [
  "import { expect, test } from 'vitest'",
  "import { Chip, defineChip } from './chip.ts'",
  '',
  "test('the tag makes elements of the class this file imported', () => {",
  '  defineChip()',
  "  expect(document.createElement('trace-chip')).toBeInstanceOf(Chip)",
  '})',
  '',
].join('\n')

const pageConfig = (install: string) =>
  [
    'export default {',
    '  test: {',
    `    projects: [{ test: { name: 'trace-page', environment: 'happy-dom', isolate: false, pool: 'threads', maxWorkers: 1, include: ['*.test.ts'], setupFiles: [${JSON.stringify(`${install}/tooling/vitest/trace-reads.ts`)}] } }],`,
    '  },',
    '}',
    '',
  ].join('\n')

/** A file that reads its own data at its top level through a shared helper, and imports `extra`. */
const loadingFile = (own: string, extra: string) =>
  [
    "import { expect, test } from 'vitest'",
    "import { Effect } from 'effect'",
    "import { text } from './helper.ts'",
    extra,
    `const own = await Effect.runPromise(text('${own}'))`,
    `test('has its data', () => expect(own).toBe('${own}'))`,
    '',
  ].join('\n')

const helperFile = [
  "import { Effect, FileSystem } from 'effect'",
  "import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'",
  'export const text = (path: string) =>',
  '  Effect.gen(function* () {',
  '    const fs = yield* FileSystem.FileSystem',
  '    yield* fs.exists(path)',
  '    return yield* fs.readFileString(path)',
  '  }).pipe(Effect.provide(NodeFileSystem.layer))',
  '',
].join('\n')

/** A line that starts a child process in the checkout, as a turn does. */
const starting = (command: string, ...args: ReadonlyArray<string>) =>
  `process.getBuiltinModule('child_process').execFileSync('${command}', ${JSON.stringify(args)})`

/** Hands a program outside the checkout a script that names the checkout, and starts `command` there. */
const startingOutside = (outside: string, command: string, args: ReadonlyArray<string>) =>
  [
    `process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(`${outside}/copy.sh`)}, \`cat ${'${process.cwd()}'}/a.txt\`)`,
    `const child = process.getBuiltinModule('child_process').spawn('${command}', ${JSON.stringify(args)}, { cwd: ${JSON.stringify(outside)} })`,
    // The host may have only one of the two inhibitors; stopping a child that never started would stop this process group.
    "child.on('error', () => undefined)",
    'if (child.pid !== undefined) child.kill()',
  ].join('\n')

/** One worker for every file, in the order of their names. */
const sharedConfig = (install: string) =>
  [
    "import { BaseSequencer } from 'vitest/node'",
    'class ByName extends BaseSequencer {',
    '  async sort(files) { return files.toSorted((a, b) => (a.moduleId < b.moduleId ? -1 : 1)) }',
    '}',
    'export default {',
    '  test: {',
    '    isolate: false, fileParallelism: false, sequence: { sequencer: ByName },',
    `    projects: [{ extends: true, test: { name: 'trace-fixture', include: ['*.test.ts'], setupFiles: [${JSON.stringify(`${install}/tooling/vitest/trace-reads.ts`)}] } }],`,
    '  },',
    '}',
    '',
  ].join('\n')

describe('trace recorders', () => {
  it.effect(
    'a recorded file of a shared worker gets its own copy of a custom element, not the one an earlier file defined',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const install = path.resolve(import.meta.dirname, '../../..')
          const root = yield* fs.makeTempDirectoryScoped({ directory: path.join(install, 'node_modules'), prefix: '.trace-page-' })
          yield* fs.writeFileString(path.join(root, 'vitest.config.ts'), pageConfig(install))
          yield* fs.writeFileString(path.join(root, 'chip.ts'), elementModule)
          yield* fs.writeFileString(path.join(root, 'a.test.ts'), elementTest)
          yield* fs.writeFileString(path.join(root, 'b.test.ts'), elementTest)

          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const handle = yield* spawner.spawn(
            ChildProcess.make('node', [path.join(install, 'node_modules/vitest/vitest.mjs'), 'run', '--root', root, '--no-color'], {
              cwd: root,
              env: { NO_COLOR: '1', CI: '1', NOTRECODE_TRACE_READS: '1' },
              extendEnv: true,
            }),
          )
          const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], { concurrency: 'unbounded' })
          assert.strictEqual(Number(exitCode), 0, output)
          assert.match(output, /Tests\s+2 passed/u)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.effect(
    'a file inherits what a module it loads read for an earlier file, and nothing of what another file read',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const install = path.resolve(import.meta.dirname, '../../..')
          const root = yield* fs.makeTempDirectoryScoped({ directory: path.join(install, 'node_modules'), prefix: '.trace-fixture-' })
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'trace-outside-' })
          const files = {
            'vitest.config.ts': sharedConfig(install),
            'helper.ts': helperFile,
            // Its second read runs in a callback, with no module left on the stack.
            'shared.ts': [
              "import { Effect } from 'effect'",
              "import { text } from './helper.ts'",
              "export const shared = await Effect.runPromise(text('shared.txt'))",
              "export const later = () => import('./later.ts')",
              '',
            ].join('\n'),
            'through.ts': "export { shared } from './shared.ts'\n",
            'later.ts': 'export const later = 1\n',
            'shared.txt': 'shared.txt',
            'a.txt': 'a.txt',
            'b.txt': 'b.txt',
            'c.txt': 'c.txt',
            'a.test.ts': loadingFile('a.txt', `import './shared.ts'\n${starting('node', '--version')}`),
            'b.test.ts': loadingFile('b.txt', "import './through.ts'"),
            'c.test.ts': loadingFile('c.txt', starting('uname')),
            // These end in the name of a host program and run something of the checkout, or may.
            'line.test.ts': loadingFile('a.txt', "process.getBuiltinModule('child_process').execSync('node --version; /bin/df')"),
            'own.test.ts': loadingFile('a.txt', starting('./bin/uname')),
            'path.test.ts': loadingFile(
              'a.txt',
              "process.getBuiltinModule('child_process').execFileSync('uname', [], { env: { PATH: `${process.cwd()}/bin:${process.env.PATH}` } })",
            ),
            // An inhibitor that only waits, and one that runs a script which reads the checkout.
            'waits-linux.test.ts': loadingFile('a.txt', startingOutside(outside, 'systemd-inhibit', ['--what=idle:sleep', ...keepAwakeWait])),
            'waits-mac.test.ts': loadingFile('a.txt', startingOutside(outside, 'caffeinate', ['-i', '-d', '-s', '-w', '1'])),
            'wraps-linux.test.ts': loadingFile('a.txt', startingOutside(outside, 'systemd-inhibit', ['--what=sleep', 'sh', 'copy.sh'])),
            'wraps-mac.test.ts': loadingFile('a.txt', startingOutside(outside, 'caffeinate', ['-i', 'sh', 'copy.sh'])),
            // The last two of the worker: one leaves its PATH behind, the next finds the checkout's `uname` with it.
            'y-leaves.test.ts': loadingFile('a.txt', 'process.env.PATH = `${process.cwd()}/bin:${process.env.PATH}`'),
            'z-finds.test.ts': loadingFile('a.txt', starting('uname')),
          }
          yield* Effect.forEach(Object.entries(files), ([name, content]) => fs.writeFileString(path.join(root, name), content))
          yield* fs.makeDirectory(path.join(root, 'bin'))
          yield* fs.writeFileString(path.join(root, 'bin/uname'), '#!/bin/sh\necho checkout\n', { mode: 0o755 })

          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const handle = yield* spawner.spawn(
            ChildProcess.make('node', [path.join(install, 'node_modules/vitest/vitest.mjs'), 'run', '--root', root, '--no-color'], {
              cwd: root,
              env: { NO_COLOR: '1', CI: '1', NOTRECODE_TRACE_READS: '1' },
              extendEnv: true,
            }),
          )
          const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], { concurrency: 'unbounded' })
          assert.strictEqual(Number(exitCode), 0, output)

          const readBy = (name: string) =>
            fs.readFileString(path.join(root, `node_modules/.vitest/reads/${name}.test.ts.json`)).pipe(
              Effect.map(Schema.decodeUnknownSync(Schema.fromJsonString(Trace))),
              Effect.map(trace => trace.read.filter(each => each.endsWith('.txt'))),
            )
          // Whichever of the first two ran first loaded `shared.ts`; the other one depends on its read as much.
          assert.deepStrictEqual(yield* readBy('a'), ['a.txt', 'shared.txt'])
          assert.deepStrictEqual(yield* readBy('b'), ['b.txt', 'shared.txt'])
          assert.deepStrictEqual(yield* readBy('c'), ['c.txt'])
          // `shared.ts` could load `later.ts`, and no file asked it to: Vitest's own record lists it all the same.
          const ranBy = (name: string) =>
            fs.readFileString(path.join(root, `node_modules/.vitest/reads/${name}.test.ts.json`)).pipe(
              Effect.map(Schema.decodeUnknownSync(Schema.fromJsonString(Trace))),
              Effect.map(trace => trace.ran?.filter(each => !each.startsWith('tooling/')).map(each => path.basename(each))),
            )
          assert.deepStrictEqual(yield* ranBy('b'), ['b.test.ts', 'helper.ts', 'shared.ts', 'through.ts'])
          // Nobody sees what a child loads, unless it only asks about the host.
          assert.isUndefined(yield* ranBy('a'))
          for (const name of ['line', 'own', 'path', 'wraps-linux', 'wraps-mac', 'z-finds']) assert.isUndefined(yield* ranBy(name), name)
          for (const name of ['c', 'waits-linux', 'waits-mac', 'y-leaves'])
            assert.deepStrictEqual(yield* ranBy(name), ['helper.ts', `${name}.test.ts`].toSorted())
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
