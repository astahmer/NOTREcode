import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderTriage } from '../src/lander-triage.ts'

/**
 * The lander's triage of a red test gate (one-landing-path P16, `triage` in land-git.sh): a red already on main does not
 * count, a new red that passes when rerun alone is a flake, and the gate passes when nothing new is left (unless strict
 * reds are on and main's reds showed up).
 */

const known = 'apps/a.test.ts > a > red on main'
const flake = 'apps/b.test.ts > b > flakes'
const real = 'apps/c.test.ts > c > broken'

const lander = (args: ReadonlyArray<string>, options: { readonly cwd?: string } = {}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
    const child = yield* spawner.spawn(
      ChildProcess.make('node', [main, ...args], { stdin: 'ignore', ...(options.cwd === undefined ? {} : { cwd: options.cwd }) }),
    )
    const [stdout, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })

    return { stdout, code }
  })

describe('LanderTriage', () => {
  it('keeps the failing ids main does not already fail, in their order', () => {
    assert.deepStrictEqual(LanderTriage.newReds({ failing: [real, known, flake], mainReds: [known] }), [real, flake])
    assert.deepStrictEqual(LanderTriage.newReds({ failing: [real], mainReds: [] }), [real])
  })

  it('answers the files a stopped rerun finished and names the ones it did not', () => {
    assert.deepStrictEqual(LanderTriage.afterCut({ newIds: [real, known, flake], ranFiles: ['apps/b.test.ts', 'apps/c.test.ts'], redIds: [real] }), {
      newIds: [real, known],
      flaky: [flake],
      unanswered: ['apps/a.test.ts'],
    })
  })

  it('splits the rerun: still failing stays new, the rest is a flake; a rerun that named nothing and failed proves nothing', () => {
    assert.deepStrictEqual(LanderTriage.afterRerun({ newIds: [real, flake], rerunIds: [real, 'apps/z.test.ts > noise'], rerunCode: 1 }), {
      newIds: [real],
      flaky: [flake],
    })
    assert.deepStrictEqual(LanderTriage.afterRerun({ newIds: [real, flake], rerunIds: [], rerunCode: 1 }), { newIds: [real, flake], flaky: [] })
    assert.deepStrictEqual(LanderTriage.afterRerun({ newIds: [real, flake], rerunIds: [], rerunCode: 0 }), { newIds: [], flaky: [real, flake] })
  })

  it('passes a gate with no new red and names what it let through; strict reds refuse main’s own', () => {
    assert.deepStrictEqual(
      LanderTriage.verdict({ gate: 'tests', failing: [known, flake], mainReds: [known], newIds: [], flaky: [flake], strict: false, rerunWhere: 'cachyos' }),
      {
        pass: true,
        notes: ['tests: 1 already red on main', `tests: FLAKY 1 passed alone on cachyos (${flake}), recorded in flakes.txt`],
      },
    )
    assert.deepStrictEqual(
      LanderTriage.verdict({ gate: 'system', failing: [flake], mainReds: [], newIds: [], flaky: [flake], strict: false, rerunWhere: undefined }),
      {
        pass: true,
        notes: [`system: FLAKY 1 known in flakes.txt, not rerun (${flake}), recorded in flakes.txt`],
      },
    )
    assert.deepStrictEqual(
      LanderTriage.verdict({ gate: 'tests', failing: [known], mainReds: [known], newIds: [], flaky: [], strict: true, rerunWhere: undefined }),
      {
        pass: false,
        notes: [],
      },
    )
    assert.deepStrictEqual(LanderTriage.verdict({ gate: 'tests', failing: [real], mainReds: [], newIds: [real], flaky: [], strict: false, rerunWhere: 'm1' }), {
      pass: false,
      notes: [],
    })
  })

  it('writes one flakes.txt row per flake, naming the line', () => {
    assert.strictEqual(
      LanderTriage.flakeRows({ time: '2026-12-18 12:00:00', members: ['l-a', 'l-b'], flaky: [flake, ''] }),
      `2026-12-18 12:00:00 line=l-a,l-b ${flake}\n`,
    )
  })

  it('skips the rerun for the first red static step a repair cannot clear, and not for a step the host killed', () => {
    assert.strictEqual(
      LanderTriage.skipStep([
        { step: 'typecheck', rc: '0', killed: false },
        { step: 'lint', rc: '1', killed: false },
      ]),
      'lint',
    )
    assert.strictEqual(
      LanderTriage.skipStep([
        { step: 'typecheck', rc: '2', killed: false },
        { step: 'lint', rc: '1', killed: false },
      ]),
      'typecheck',
    )
    assert.strictEqual(
      LanderTriage.skipStep([
        { step: 'typecheck', rc: '2', killed: true },
        { step: 'lint', rc: '0', killed: false },
      ]),
      undefined,
    )
    assert.strictEqual(LanderTriage.skipStep([{ step: 'typecheck', rc: undefined, killed: false }]), 'typecheck')
  })

  it('reads a step log as killed by the host only when it shows a signal or memory exhaustion', () => {
    assert.isTrue(LanderTriage.hostDeath("PlatformError: Unknown (signal: 'SIGKILL')\n"))
    assert.isTrue(LanderTriage.hostDeath('building\nKilled\n'))
    assert.isTrue(LanderTriage.hostDeath('FATAL ERROR: Cannot allocate memory\n'))
    assert.isFalse(LanderTriage.hostDeath('src/a.ts(1,1): error TS2322\nKilled by a test\n'))
  })

  it('retries a red step once only when the host killed it, and names the host after a second death', () => {
    const killed = "PlatformError: Unknown (signal: 'SIGKILL')\n"
    assert.deepStrictEqual(
      LanderTriage.hostRetrySteps([
        { step: 'typecheck', rc: '1', killed: false, log: killed },
        { step: 'lint', rc: '1', killed: false, log: 'a.ts: no-unused-vars\n' },
        { step: 'fmt', rc: '0', killed: false, log: killed },
        { step: 'tests', rc: '137', killed: true, log: killed },
        { step: 'system', rc: undefined, killed: false, log: killed },
      ]),
      ['typecheck', 'system'],
    )
    assert.strictEqual(
      LanderTriage.hostNote({ step: 'typecheck', why: 'cachyos: 3 GiB available' }),
      'the host ran out of memory: typecheck was killed twice (cachyos: 3 GiB available), so the line was never gated; the queue requeues it\n',
    )
  })

  it.effect('answers land-git.sh from the command line: triage-new, triage-rerun and triage-verdict', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-triage-' })
      const file = (name: string) => path.join(root, name)
      yield* fs.writeFileString(file('tests.failing'), `${real}\n${known}\n${flake}\n`)
      yield* fs.writeFileString(file('reds.main'), `${known}\n`)

      assert.deepStrictEqual(yield* lander(['triage-new', root, 'tests']), { stdout: '', code: 0 })
      assert.strictEqual(yield* fs.readFileString(file('tests.new')), `${real}\n${flake}\n`)

      yield* fs.writeFileString(file('tests.flaky'), '')
      yield* fs.makeDirectory(file('apps'))
      yield* fs.writeFileString(file('apps/c.test.ts'), '')
      yield* fs.writeFileString(
        file('tests-rerun.log'),
        `⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n FAIL  unit  ${real}\n FAIL  unit  stub/b.test.ts > it works\n Test Files  1 failed (1)\n`,
      )
      assert.deepStrictEqual(yield* lander(['triage-rerun', root, 'tests', '1'], { cwd: root }), { stdout: '', code: 0 })
      assert.strictEqual(yield* fs.readFileString(file('tests.rerun')), `${real}\n`)
      assert.strictEqual(yield* fs.readFileString(file('tests.new')), `${real}\n`)
      assert.strictEqual(yield* fs.readFileString(file('tests.flaky')), `${flake}\n`)

      yield* fs.writeFileString(file('tests.rerunwhere'), 'trying m1\nRERAN m1\nRERAN cachyos\n')
      assert.deepStrictEqual(yield* lander(['triage-verdict', root, 'tests', '0']), { stdout: '', code: 1 })
      yield* fs.writeFileString(file('tests.new'), '')
      assert.deepStrictEqual(yield* lander(['triage-verdict', root, 'tests', '0']), {
        stdout: `tests: 1 already red on main\ntests: FLAKY 1 passed alone on cachyos (${flake}), recorded in flakes.txt\n`,
        code: 0,
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('answers land-git.sh from the command line: triage-skip and host-death', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-skip-' })
      const file = (name: string) => path.join(root, name)
      yield* fs.writeFileString(file('typecheck.rc'), '0\n')
      yield* fs.writeFileString(file('lint.rc'), '1\n')
      assert.deepStrictEqual(yield* lander(['triage-skip', root]), { stdout: 'lint\n', code: 0 })
      yield* fs.writeFileString(file('lint.killed'), '')
      assert.deepStrictEqual(yield* lander(['triage-skip', root]), { stdout: '', code: 0 })

      yield* fs.writeFileString(file('typecheck.log'), "PlatformError: Unknown (signal: 'SIGKILL')\n")
      assert.deepStrictEqual(yield* lander(['host-death', 'typecheck', root]), { stdout: '', code: 0 })
      assert.deepStrictEqual(yield* lander(['host-death', 'lint', root]), { stdout: '', code: 1 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("keeps a rerun's second red new, not flaky, when the first one's error text closes vitest's summary early", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-nested-' })
      const file = (name: string) => path.join(root, name)
      yield* fs.writeFileString(file('tests.new'), `${flake}\n${real}\n`)
      yield* fs.writeFileString(file('tests.flaky'), '')
      yield* fs.makeDirectory(file('apps'))
      yield* fs.writeFileString(file('apps/b.test.ts'), '')
      yield* fs.writeFileString(file('apps/c.test.ts'), '')
      yield* fs.writeFileString(
        file('tests-rerun.log'),
        `⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯\n FAIL  unit  ${flake}\n Test Files  1 failed\n FAIL  unit  ${real}\n Test Files  1 failed (1)\n`,
      )
      assert.deepStrictEqual(yield* lander(['triage-rerun', root, 'tests', '1'], { cwd: root }), { stdout: '', code: 0 })
      assert.strictEqual(yield* fs.readFileString(file('tests.rerun')), `${flake}\n${real}\n`)
      assert.strictEqual(yield* fs.readFileString(file('tests.new')), `${flake}\n${real}\n`)
      assert.strictEqual(yield* fs.readFileString(file('tests.flaky')), '')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('answers land-git.sh from the command line: host-retry-steps and host-verdict', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-host-' })
      const file = (name: string) => path.join(root, name)
      const killed = "PlatformError: Unknown (signal: 'SIGKILL')\n"
      yield* fs.writeFileString(file('typecheck.rc'), '1\n')
      yield* fs.writeFileString(file('typecheck.log'), killed)
      yield* fs.writeFileString(file('lint.rc'), '1\n')
      yield* fs.writeFileString(file('lint.log'), 'a.ts: no-unused-vars\n')
      yield* fs.writeFileString(file('tests.rc'), '137\n')
      yield* fs.writeFileString(file('tests.log'), killed)
      yield* fs.writeFileString(file('tests.killed'), '')
      assert.deepStrictEqual(yield* lander(['host-retry-steps', root]), { stdout: 'typecheck\n', code: 0 })

      assert.deepStrictEqual(yield* lander(['host-verdict', 'typecheck', 'cachyos', root]), { stdout: '', code: 1 })
      assert.strictEqual(
        yield* fs.readFileString(file('typecheck.host')),
        'the host ran out of memory: typecheck was killed twice (cachyos), so the line was never gated; the queue requeues it\n',
      )
      assert.deepStrictEqual(yield* lander(['host-verdict', 'lint', 'cachyos', root]), { stdout: '', code: 1 })
      assert.isFalse(yield* fs.exists(file('lint.host')))
      yield* fs.writeFileString(file('lint.rc'), '0\n')
      assert.deepStrictEqual(yield* lander(['host-verdict', 'lint', 'cachyos', root]), { stdout: '', code: 0 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
