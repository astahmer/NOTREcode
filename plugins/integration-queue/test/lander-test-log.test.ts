import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { LanderTestLog } from '../src/lander-test-log.ts'
import { callLander, startLander } from './call-program.ts'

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
  'stdout | tooling/land-shard/test/shard-unit.test.ts > the queue stub prints a fake run',
  ' FAIL  |unit| b.test.ts > it works',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 4 ⎯⎯⎯⎯⎯⎯⎯',
  failLine('tooling/composition/test/apps-no-plugin.test.ts > apps reach plugins only through the kernel (G1, G2) > G2: frozen count'),
  failLine('tooling/agents-md/test/agents-md.test.ts > AGENTS.md checks > every relative link in AGENTS.md resolve'),
  failLine('tooling/agents-md/test/agents-md.test.ts > AGENTS.md checks > every relative link in AGENTS.md resolve'),
  ` FAIL  |system| plugins/y/test/y.system.test.tsx [ plugins/y/test/y.system.test.tsx ]`,
  ' FAIL  unit  tooling/x/test/slow.test.ts > slow > times out 5003ms',
  ' FAIL  [22:11:06.350] ERROR (#1): the worker died',
  `${esc}[2m Test Files ${esc}[22m 3 failed | 1 passed (4)`,
  '',
].join('\n')

describe('the lander reads a vitest log', () => {
  it('times each file, and each test the report lists under it', () => {
    const log = [
      'stdout | tooling/x/test/a.test.ts > a prints 5ms',
      ` ${esc}[31m❯${esc}[39m ${badge('unit')} tooling/x/test/a.test.ts ${esc}[2m(${esc}[22m3 tests | 1 failed)${esc}[33m 23872${esc}[2mms${esc}[22m`,
      '   ❯ a (2)',
      '     ✓ is quick 1ms',
      '     × goes red 10045ms',
      '   ✓ stands alone 1.5s',
      '   ↓ is skipped',
      ` ✓ ${badge('unit')} plugins/y/test/b.test.ts (1 test) 12ms`,
    ].join('\n')
    assert.deepStrictEqual(LanderTestLog.testTimes(log), [
      { id: 'tooling/x/test/a.test.ts', ms: 23_872 },
      { id: 'tooling/x/test/a.test.ts > a > is quick', ms: 1 },
      { id: 'tooling/x/test/a.test.ts > a > goes red', ms: 10_045 },
      { id: 'tooling/x/test/a.test.ts > stands alone', ms: 1500 },
      { id: 'plugins/y/test/b.test.ts', ms: 12 },
    ])
    assert.deepStrictEqual(LanderTestLog.finishedRedIds(log), ['tooling/x/test/a.test.ts > a > goes red'])
  })

  it('names each failing test id once, sorted, and nothing that is not a test file', () => {
    assert.deepStrictEqual(LanderTestLog.failingIds(gateLog), [
      'plugins/y/test/y.system.test.tsx',
      'tooling/agents-md/test/agents-md.test.ts > AGENTS.md checks > every relative link in AGENTS.md resolve',
      'tooling/composition/test/apps-no-plugin.test.ts > apps reach plugins only through the kernel (G1, G2) > G2: frozen count',
      'tooling/x/test/slow.test.ts > slow > times out',
    ])
  })

  it("names no red from FAIL lines outside vitest's failure summary: the queue stub's fake run is not vitest", () => {
    const stubRun = [' FAIL  |unit| b.test.ts > it works', ' ✓ |unit| a.test.ts (1 test) 3ms', ' Test Files  1 failed | 1 passed (2)', ''].join('\n')
    assert.deepStrictEqual(LanderTestLog.failingIds(stubRun), [])
  })

  it("names every red when an error text prints ` Test Files ` inside vitest's summary and closes it early", () => {
    const nested = [
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯',
      failLine('apps/a.test.ts > red on main'),
      'AssertionError: expected the stub run to pass',
      ' Test Files  1 failed (1)',
      failLine('apps/b.test.ts > new red'),
      ' Test Files  2 failed (2)',
      '',
    ].join('\n')
    assert.deepStrictEqual(LanderTestLog.failingIds(nested), ['apps/a.test.ts > red on main', 'apps/b.test.ts > new red'])
  })

  it('names every red when an error text inside the summary prints a FAIL line and ` Test Files `: the count still matches', () => {
    const early = [
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯',
      failLine('apps/a.test.ts > first'),
      'AssertionError: the stub printed',
      ' FAIL  apps/stub.test.ts > what the old stub printed',
      ' Test Files  1 failed (1)',
      failLine('apps/b.test.ts > second'),
      ' Test Files  2 failed (2)',
      '',
    ].join('\n')
    assert.deepStrictEqual(LanderTestLog.failingIds(early), [
      'apps/a.test.ts > first',
      'apps/b.test.ts > second',
      'apps/stub.test.ts > what the old stub printed',
    ])
  })

  it('keeps the ids a summary cut off mid-block names: a killed run never reaches its Test Files line', () => {
    const cut = ['⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯', failLine('apps/a.test.ts > first'), failLine('apps/b.test.ts > second'), ''].join('\n')
    assert.deepStrictEqual(LanderTestLog.failingIds(cut), ['apps/a.test.ts > first', 'apps/b.test.ts > second'])
    assert.isFalse(LanderTestLog.complete(cut))
  })

  it('names the test files that ran, with or without pipes around the project, and no test case line', () => {
    assert.deepStrictEqual(LanderTestLog.ranFiles(gateLog), [
      'plugins/y/test/y.system.test.tsx',
      'tooling/agents-md/test/agents-md.test.ts',
      'tooling/x/test/a.test.ts',
    ])
  })

  it('names the reds of the files a deadline-cut run finished, from their per-file report, with no summary printed', () => {
    const cut = [
      fileLine({ mark: '✓', project: 'unit', file: 'tooling/x/test/a.test.ts' }),
      '   ✓ green suite (1)',
      '     ✓ passes 1ms',
      fileLine({ mark: '❯', project: 'unit', file: 'apps/screen-filter-command.test.ts' }),
      '   ❯ screen filter (3)',
      '     ✓ opens 4ms',
      '     ❯ the command (2)',
      '       × filters by name 2.33s',
      '       ✓ clears 1ms',
      '     × closes on escape 12ms',
      'stdout | apps/screen-scenes.test.ts > scenes > logs',
      ' ❯ apps/screen-filter-command.test.ts:70:56',
      ` ${esc}[31m×${esc}[39m |unit| apps/screen-scenes.test.ts 3ms`,
    ].join('\n')
    assert.deepStrictEqual(LanderTestLog.failingIds(cut), [])
    assert.deepStrictEqual(LanderTestLog.finishedRedIds(cut), [
      'apps/screen-filter-command.test.ts > screen filter > closes on escape',
      'apps/screen-filter-command.test.ts > screen filter > the command > filters by name',
      'apps/screen-scenes.test.ts',
    ])
  })

  it('names the reds a finished summary printed too: a shard chunk that ended before the cut', () => {
    assert.deepStrictEqual(LanderTestLog.finishedRedIds(gateLog), LanderTestLog.failingIds(gateLog))
  })

  it('names every file a cut run finished, a skipped and a red one too, and none it only started', () => {
    const log = [
      ' ✓ |unit| plugins/a/test/a.test.ts (3 tests) 40ms',
      ' ↓ |unit| plugins/b/test/b.test.ts (2 tests | 2 skipped)',
      ' ❯ |unit| plugins/c/test/c.test.ts (2 tests | 1 failed) 90ms',
      '   × adds 12ms',
      'stdout | plugins/d/test/d.test.ts > still runs',
      'gate-clock: total limit of 5400s reached',
      'gate-clock: ran 1300s, waited 4100s for gates',
    ].join('\n')
    assert.deepStrictEqual(LanderTestLog.endedFiles(log), ['plugins/a/test/a.test.ts', 'plugins/b/test/b.test.ts', 'plugins/c/test/c.test.ts'])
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

        const inTree = LanderTestLog.failingIds(gateLog).filter(id => !id.startsWith('tooling/x/test/slow.test.ts'))
        yield* Effect.forEach(inTree, id =>
          Effect.gen(function* () {
            const file = path.join(root, id.split(' > ')[0] ?? id)
            yield* fs.makeDirectory(path.dirname(file), { recursive: true })
            yield* fs.writeFileString(file, '')
          }),
        )
        const failing = yield* startLander(['failing-ids', log], { cwd: root })
        assert.deepStrictEqual({ stdout: failing.stdout, code: failing.code }, { stdout: `${inTree.join('\n')}\n`, code: 0 })
        assert.include(failing.stderr, 'not counted, no such file')
        assert.include(failing.stderr, 'tooling/x/test/slow.test.ts > slow > times out')
        const ran = yield* callLander(['ran-files', log, path.join(root, 'missing.log'), partial])
        assert.deepStrictEqual(ran.stdout.trim().split('\n'), [...LanderTestLog.ranFiles(gateLog), 'plugins/z/test/z.system.test.ts'].toSorted())
        // Its own folder: `deadline-cut` writes the step's `tests.log` anew.
        const gates = path.join(root, 'gates')
        yield* fs.makeDirectory(gates)
        const ended = path.join(gates, 'ended.log')
        const files = ['a.test.ts', 'skips-itself.test.ts', 'running.test.ts']
        yield* fs.writeFileString(ended, ' ✓ |unit| a.test.ts (1 test) 3ms\n ↓ |unit| skips-itself.test.ts (1 test | 1 skipped)\n')
        yield* Effect.forEach(['extra.files', 'direct.files'], name => fs.writeFileString(path.join(gates, name), `${files.join('\n')}\n`))
        yield* Effect.forEach(['rest-unfinished', 'direct-waiting'], command =>
          Effect.gen(function* () {
            assert.strictEqual((yield* callLander([command, gates, ended])).stdout, 'running.test.ts\n', command)
          }),
        )
        assert.strictEqual((yield* callLander(['deadline-cut', gates, 'tests', ended])).stdout, '0 1\n')
        assert.deepStrictEqual(yield* callLander(['failing-ids', path.join(root, 'missing.log')]), { stdout: '', stderr: '', code: 0 })
        assert.deepStrictEqual(yield* callLander(['complete', log]), { stdout: '', stderr: '', code: 0 })
        assert.deepStrictEqual(yield* callLander(['complete', partial]), { stdout: '', stderr: '', code: 1 })
        assert.deepStrictEqual(yield* callLander(['complete', path.join(root, 'missing.log')]), { stdout: '', stderr: '', code: 1 })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
