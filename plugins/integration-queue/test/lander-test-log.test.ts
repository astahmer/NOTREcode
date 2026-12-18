import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderTestLog } from '../src/lander-test-log.ts'

/**
 * What the fleet lander reads off a vitest log (one-landing-path P16, the parsers `failing_ids`, `ran_files` and
 * `complete` in land-git.sh): the failing test ids, the files that ran, and whether the run printed its summary. The
 * lines are a real gate log's bytes (landq 1692's tests.log), color codes included.
 */

const esc = '\u001b'
const badge = (project: string) => `${esc}[30m${esc}[42m ${project} ${esc}[49m${esc}[39m`
const fileLine = (input: { readonly mark: string; readonly project: string; readonly file: string }) =>
  ` ${esc}[32m${input.mark}${esc}[39m ${badge(input.project)} ${input.file} ${esc}[2m(${esc}[22m2 tests${esc}[2m)${esc}[22m 57ms`
const failLine = (id: string) => `${esc}[41m${esc}[1m FAIL ${esc}[22m${esc}[49m ${badge('unit')} ${id.replaceAll(' > ', `${esc}[2m > ${esc}[22m`)}`

const gateLog = [
  fileLine({ mark: '✓', project: 'unit', file: 'tooling/x/test/a.test.ts' }),
  fileLine({ mark: '❯', project: 'unit', file: 'tooling/agents-md/test/agents-md.test.ts' }),
  '   ❯ AGENTS.md checks (18)',
  '     ✓ a working plan is archived as a snapshot under plans/work/ 1ms',
  '     × every relative link in AGENTS.md resolve 10ms',
  ` ${esc}[31m×${esc}[39m |system| plugins/y/test/y.system.test.tsx 3ms`,
  failLine('tooling/composition/test/apps-no-plugin.test.ts > apps reach plugins only through the kernel (G1, G2) > G2: frozen count'),
  failLine('tooling/agents-md/test/agents-md.test.ts > AGENTS.md checks > every relative link in AGENTS.md resolve'),
  failLine('tooling/agents-md/test/agents-md.test.ts > AGENTS.md checks > every relative link in AGENTS.md resolve'),
  ` FAIL  |system| plugins/y/test/y.system.test.tsx [ plugins/y/test/y.system.test.tsx ]`,
  ' FAIL  unit  tooling/x/test/slow.test.ts > slow > times out 5003ms',
  ' FAIL  [22:11:06.350] ERROR (#1): the worker died',
  `${esc}[2m Test Files ${esc}[22m 3 failed | 1 passed (4)`,
  '',
].join('\n')

const lander = (input: { readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
    const child = yield* spawner.spawn(ChildProcess.make('node', [main, ...input.args], { stdin: 'ignore' }))
    const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))], {
      concurrency: 2,
    })
    const code = yield* child.exitCode

    return { stdout, stderr, code: Number(code) }
  }).pipe(Effect.scoped)

describe('the lander reads a vitest log', () => {
  it('names each failing test id once, sorted, and nothing that is not a test file', () => {
    assert.deepStrictEqual(LanderTestLog.failingIds(gateLog), [
      'plugins/y/test/y.system.test.tsx',
      'tooling/agents-md/test/agents-md.test.ts > AGENTS.md checks > every relative link in AGENTS.md resolve',
      'tooling/composition/test/apps-no-plugin.test.ts > apps reach plugins only through the kernel (G1, G2) > G2: frozen count',
      'tooling/x/test/slow.test.ts > slow > times out',
    ])
  })

  it('names the test files that ran, with or without pipes around the project, and no test case line', () => {
    assert.deepStrictEqual(LanderTestLog.ranFiles(gateLog), [
      'plugins/y/test/y.system.test.tsx',
      'tooling/agents-md/test/agents-md.test.ts',
      'tooling/x/test/a.test.ts',
    ])
  })

  it('is complete only once vitest printed its Test Files summary', () => {
    assert.isTrue(LanderTestLog.complete(gateLog))
    assert.isFalse(LanderTestLog.complete(gateLog.replace(/.*Test Files.*\n/u, '')))
  })

  it.effect(
    'answers land-git.sh from the command line: ids and files on stdout, completeness as the exit code, a missing log as nothing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-log-' })
        const log = path.join(root, 'tests.log')
        const partial = path.join(root, 'partial.log')
        yield* fs.writeFileString(log, gateLog)
        yield* fs.writeFileString(partial, fileLine({ mark: '✓', project: 'system', file: 'plugins/z/test/z.system.test.ts' }))

        const failing = yield* lander({ args: ['failing-ids', log] })
        assert.deepStrictEqual(failing, { stdout: `${LanderTestLog.failingIds(gateLog).join('\n')}\n`, stderr: '', code: 0 })
        const ran = yield* lander({ args: ['ran-files', log, path.join(root, 'missing.log'), partial] })
        assert.deepStrictEqual(ran.stdout.trim().split('\n'), [...LanderTestLog.ranFiles(gateLog), 'plugins/z/test/z.system.test.ts'].toSorted())
        assert.deepStrictEqual(yield* lander({ args: ['failing-ids', path.join(root, 'missing.log')] }), { stdout: '', stderr: '', code: 0 })
        assert.deepStrictEqual(yield* lander({ args: ['complete', log] }), { stdout: '', stderr: '', code: 0 })
        assert.deepStrictEqual(yield* lander({ args: ['complete', partial] }), { stdout: '', stderr: '', code: 1 })
        assert.deepStrictEqual(yield* lander({ args: ['complete', path.join(root, 'missing.log')] }), { stdout: '', stderr: '', code: 1 })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
