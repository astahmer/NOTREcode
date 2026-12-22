import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderRefusal } from '../src/lander-refusal.ts'

/**
 * What a lander refusal carries so a helper fixes it without an ssh roundtrip (one-landing-path P16, `red_steps`,
 * `step_command`, `repro_command` and `log_tail` in land-git.sh): the staged sha with the exact command that reruns each
 * red step after an install, and the last 40 lines of the red logs.
 */

const esc = '\u001b'
const testsLog = [
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯',
  ` FAIL  ${esc}[42m unit ${esc}[49m apps/web/test/b.test.ts > b > fails`,
  ' FAIL  unit  apps/web/test/a.test.ts > a > fails',
  ' FAIL  unit  apps/web/test/a.test.ts > a > fails again',
  ' Test Files  2 failed (2)',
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

describe('a lander refusal', () => {
  it('reports every red step when the reds name the refused gate, else the gate alone', () => {
    assert.deepStrictEqual(LanderRefusal.redSteps({ gate: 'lint', reds: 'typecheck,lint' }), ['typecheck', 'lint'])
    assert.deepStrictEqual(LanderRefusal.redSteps({ gate: 'tests', reds: 'typecheck,lint' }), ['tests'])
    assert.deepStrictEqual(LanderRefusal.redSteps({ gate: 'tests', reds: '' }), ['tests'])
  })

  it('reruns the failing test files of a test step, else the line’s own tests, and each static step’s own command', () => {
    assert.strictEqual(
      LanderRefusal.stepCommand({ step: 'tests', log: testsLog, tests: [], maxWorkers: 4 }),
      'pnpm exec vitest run --project unit --maxWorkers=4 apps/web/test/a.test.ts apps/web/test/b.test.ts',
    )
    assert.strictEqual(
      LanderRefusal.stepCommand({ step: 'system', log: '', tests: ['apps/x/test/x.system.test.ts'], maxWorkers: 4 }),
      'pnpm exec vitest run --project system --maxWorkers=2 apps/x/test/x.system.test.ts',
    )
    assert.strictEqual(LanderRefusal.stepCommand({ step: 'lint', log: '', tests: [], maxWorkers: 4 }), 'node --run lint')
    assert.strictEqual(LanderRefusal.stepCommand({ step: 'map', log: '', tests: [], maxWorkers: 4 }), 'node verification/src/scratch/main.ts map --check')
    assert.isUndefined(LanderRefusal.stepCommand({ step: 'conflict', log: '', tests: [], maxWorkers: 4 }))
  })

  it('names at most ten failing files', () => {
    const log = [
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 12 ⎯⎯⎯⎯⎯⎯⎯',
      ...Array.from({ length: 12 }, (_, index) => ` FAIL  unit  t/f${String(index).padStart(2, '0')}.test.ts > x`),
    ].join('\n')
    const command = LanderRefusal.stepCommand({ step: 'tests', log, tests: [], maxWorkers: 2 }) ?? ''

    assert.strictEqual(command.split(' ').filter(word => word.endsWith('.test.ts')).length, 10)
  })

  it('installs first, then reruns one step, or every red step to its end in braces', () => {
    assert.strictEqual(LanderRefusal.repro({ sha: 'abc', commands: ['node --run lint'] }), 'abc pnpm install --frozen-lockfile && node --run lint')
    assert.strictEqual(
      LanderRefusal.repro({ sha: 'abc', commands: ['node --run typecheck', 'node --run lint'] }),
      'abc pnpm install --frozen-lockfile && { node --run typecheck; node --run lint; }',
    )
    assert.isUndefined(LanderRefusal.repro({ sha: 'abc', commands: [] }))
  })

  it('keeps the last 40 lines of one red log, or a share of each under its header, colors stripped and 200 columns wide', () => {
    const long = Array.from({ length: 100 }, (_, index) => `log line ${index + 1}`).join('\n')
    const one = LanderRefusal.logTail({ logs: [{ step: 'tests', log: `${long}\n` }] })
    assert.strictEqual(one.split('\n').length, 40)
    assert.strictEqual(one.split('\n')[0], 'log line 61')
    assert.strictEqual(one.split('\n')[39], 'log line 100')
    assert.strictEqual(LanderRefusal.logTail({ logs: [{ step: 'lint', log: `${esc}[31m${'x'.repeat(300)}${esc}[39m\n` }] }), 'x'.repeat(200))

    const two = LanderRefusal.logTail({
      logs: [
        { step: 'typecheck', log: `${long}\n\n` },
        { step: 'lint', log: 'lint red\n' },
      ],
    }).split('\n')
    assert.strictEqual(two[0], '== typecheck')
    assert.strictEqual(two[1], 'log line 82')
    assert.strictEqual(two[19], 'log line 100')
    assert.deepStrictEqual(two.slice(20), ['== lint', 'lint red'])
  })

  it.effect(
    'answers land-git.sh from the command line from the gate folder',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-refusal-' })
        yield* fs.writeFileString(path.join(gates, 'tests.log'), testsLog)
        yield* fs.writeFileString(path.join(gates, 'lint.log'), 'lint red\n')

        assert.deepStrictEqual(yield* lander({ args: ['repro', 'tests', gates, '', '3', 'abc', 'apps/own.test.ts'] }), {
          stdout: 'abc pnpm install --frozen-lockfile && pnpm exec vitest run --project unit --maxWorkers=3 apps/web/test/a.test.ts apps/web/test/b.test.ts\n',
          stderr: '',
          code: 0,
        })
        assert.deepStrictEqual(yield* lander({ args: ['repro', 'conflict', gates, '', '3', 'abc'] }), { stdout: '', stderr: '', code: 0 })
        assert.deepStrictEqual(yield* lander({ args: ['log-tail', 'lint', gates, 'typecheck,lint'] }), {
          stdout: '== lint\nlint red\n',
          stderr: '',
          code: 0,
        })
        assert.deepStrictEqual(yield* lander({ args: ['log-tail', 'system', gates, ''] }), { stdout: '', stderr: '', code: 0 })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
