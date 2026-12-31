import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { LanderTestLog } from '../src/lander-test-log.ts'
import { LanderTriage } from '../src/lander-triage.ts'
import { callLander } from './call-program.ts'

/**
 * The lander's triage of a red test gate (one-landing-path P16, `triage` in land-git.sh): a red already on main does not
 * count, a new red that passes when rerun alone is a flake, and the gate passes when nothing new is left (unless strict
 * reds are on and main's reds showed up).
 */

const known = 'apps/a.test.ts > a > red on main'
const flake = 'apps/b.test.ts > b > flakes'
const real = 'apps/c.test.ts > c > broken'
const fileOf = (id: string) => id.split(' > ')[0] ?? id
const red = (id: string) => ({ redOn: 'm1', passesOn: 'cascade', id })

const answered = ({ stdout, code }: { readonly stdout: string; readonly code: number }) => ({ stdout, code })
const lander = (args: ReadonlyArray<string>) => Effect.map(callLander(args), answered)

describe('LanderTriage', () => {
  it('currently counts a later failure in the same test as already red on main', () => {
    const id = 'apps/queue.test.ts > queue > displays the next entry'
    const log = (error: string) => `⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n FAIL  system  ${id}\n${error}\n Test Files  1 failed (1)\n`
    const mainReds = LanderTestLog.failingIds(log('TimeoutError: waiting for the queue panel to appear'))
    const failing = LanderTestLog.failingIds(log('AssertionError: expected 1 queue entry, received 0'))

    assert.deepStrictEqual(mainReds, [id])
    assert.deepStrictEqual(failing, [id])
    assert.deepStrictEqual(LanderTriage.newReds({ failing, mainReds }), [])
  })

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

  it('keeps apart from the flakes what an earlier host saw fail alone, and what of it the line changed', () => {
    const split = LanderTriage.hostReds({
      flaky: [flake, real, known],
      runs: [
        { host: 'm1', files: ['apps/b.test.ts', fileOf(real), fileOf(known)], redIds: [real, known, 'apps/z.test.ts > gone'] },
        { host: 'cascade', files: [fileOf(real), fileOf(known)], redIds: [] },
      ],
      tests: [fileOf(real)],
    })
    assert.deepStrictEqual(split, { flaky: [flake], hostRed: [red(known)], own: [red(real)] })
    assert.deepStrictEqual(
      LanderTriage.verdict({
        gate: 'tests',
        failing: [known],
        mainReds: [],
        newIds: [],
        flaky: [],
        hostRed: [red(known)],
        strict: false,
        rerunWhere: 'm1,cascade (skip eve unreachable)',
      }),
      { pass: true, notes: [`tests: HOST RED 1 fails alone on m1, passes on cascade (${known}): no flake, fix it for that machine`] },
    )
  })

  it('answers per test: the last run with its file is the pass, whichever hosts other files needed', () => {
    const file = fileOf(real)
    const sort = (runs: Parameters<typeof LanderTriage.hostReds>[0]['runs']) => LanderTriage.hostReds({ flaky: [real], runs, tests: [] })
    const m1Red = { host: 'm1', files: [file], redIds: [real] }
    // Another file went on to a third host: this one passed on the second.
    assert.deepStrictEqual(sort([m1Red, { host: 'cascade', files: [file], redIds: [] }, { host: 'eve', files: ['apps/b.test.ts'], redIds: [] }]).hostRed, [
      red(real),
    ])
    // cascade skips the case, so m1 runs it again and it passes there: a flake, although the last run was elsewhere.
    const skipped = [m1Red, { host: 'cascade', files: [file], redIds: [] }, { host: 'm1', files: [file], redIds: [] }]
    assert.deepStrictEqual(sort([...skipped, { host: 'cascade', files: ['apps/b.test.ts'], redIds: [] }]), { flaky: [real], hostRed: [], own: [] })
    // No run shows a pass: nothing says which host is at fault.
    assert.deepStrictEqual(sort([m1Red]), { flaky: [real], hostRed: [], own: [] })
  })

  it('passes a gate with no new red and names what it let through; strict reds refuse main’s own', () => {
    assert.deepStrictEqual(
      LanderTriage.verdict({
        gate: 'tests',
        failing: [known, flake],
        mainReds: [known],
        newIds: [],
        flaky: [flake],
        hostRed: [],
        strict: false,
        rerunWhere: 'cascade',
      }),
      {
        pass: true,
        notes: ['tests: 1 already red on main', `tests: FLAKY 1 passed alone on cascade (${flake}), recorded in flakes.txt`],
      },
    )
    assert.deepStrictEqual(
      LanderTriage.verdict({ gate: 'system', failing: [flake], mainReds: [], newIds: [], flaky: [flake], hostRed: [], strict: false, rerunWhere: undefined }),
      {
        pass: true,
        notes: [`system: FLAKY 1 known in flakes.txt, not rerun (${flake}), recorded in flakes.txt`],
      },
    )
    assert.deepStrictEqual(
      LanderTriage.verdict({ gate: 'tests', failing: [known], mainReds: [known], newIds: [], flaky: [], hostRed: [], strict: true, rerunWhere: undefined }),
      {
        pass: false,
        notes: [],
      },
    )
    assert.deepStrictEqual(
      LanderTriage.verdict({ gate: 'tests', failing: [real], mainReds: [], newIds: [real], flaky: [], hostRed: [], strict: false, rerunWhere: 'm1' }),
      {
        pass: false,
        notes: [],
      },
    )
  })

  it('writes one flakes.txt row per flake, naming the line', () => {
    assert.strictEqual(
      LanderTriage.flakeRows({ time: '2026-12-18 12:00:00', members: ['l-a', 'l-b'], flaky: [flake, '', real], known: [real] }),
      `2026-12-18 12:00:00 line=l-a,l-b ${flake}\n2026-12-18 12:00:00 line=known:l-a,l-b ${real}\n`,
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

  it('knows a step the host ended by its exit code: a kill, a stop or a refused start', () => {
    for (const rc of ['71', '137', '143']) assert.isTrue(LanderTriage.hostDeath({ rc, killed: false }), rc)
    // 1 is a finding, 124 our own limit, 134 Node's own heap limit, no code a step that has not ended.
    for (const rc of ['0', '1', '124', '134', undefined]) assert.isFalse(LanderTriage.hostDeath({ rc, killed: false }), rc)
    assert.isFalse(LanderTriage.hostDeath({ rc: '137', killed: true }), 'the gate ended this one itself')
  })

  it('retries a red step once only when the host killed it, and names the host after a second death', () => {
    assert.deepStrictEqual(
      LanderTriage.hostRetrySteps([
        { step: 'typecheck', rc: '137', killed: false },
        { step: 'lint', rc: '1', killed: false },
        { step: 'fmt', rc: '0', killed: false },
        { step: 'tests', rc: '137', killed: true },
        { step: 'system', rc: undefined, killed: false },
      ]),
      ['typecheck'],
    )
    assert.strictEqual(
      LanderTriage.hostNote({ step: 'typecheck', why: 'cascade: 3 GiB available' }),
      'the machine ran out of memory: typecheck was killed twice (cascade: 3 GiB available), so the line was never gated; the queue requeues it\n',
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
      assert.deepStrictEqual(yield* callLander(['triage-rerun', root, 'tests', '1'], { cwd: root }).pipe(Effect.map(answered)), { stdout: '', code: 0 })
      assert.strictEqual(yield* fs.readFileString(file('tests.rerun')), `${real}\n`)
      assert.strictEqual(yield* fs.readFileString(file('tests.new')), `${real}\n`)
      assert.strictEqual(yield* fs.readFileString(file('tests.flaky')), `${flake}\n`)

      yield* fs.writeFileString(file('tests.rerunwhere'), 'trying m1\nRERAN m1\nRERAN cascade\n')
      assert.deepStrictEqual(yield* lander(['triage-verdict', root, 'tests', '0']), { stdout: '', code: 1 })
      yield* fs.writeFileString(file('tests.new'), '')
      assert.deepStrictEqual(yield* lander(['triage-verdict', root, 'tests', '0']), {
        stdout: `tests: 1 already red on main\ntests: FLAKY 1 passed alone on cascade (${flake}), recorded in flakes.txt\n`,
        code: 0,
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('triage-rerun reads each run in its order: red there is a host red, and a second try on the same host a flake', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-hostred-' })
      const file = (name: string) => path.join(root, name)
      const redLog = (id: string) => `⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n FAIL  unit  ${id}\n Test Files  1 failed (1)\n`
      yield* fs.makeDirectory(file('apps'))
      yield* fs.writeFileString(file('apps/b.test.ts'), '')
      yield* fs.writeFileString(file('apps/c.test.ts'), '')
      yield* fs.writeFileString(file('tests-rerun.log'), ' Test Files  1 passed (1)\n')
      yield* fs.writeFileString(file('tests-rerun.log.1-m1'), redLog(real))
      const second = (host: string) => file(`tests-rerun.log.2-${host}`)
      const rerun = Effect.fnUntraced(function* (host: string) {
        yield* fs.writeFileString(file('tests.new'), `${real}\n${flake}\n`)
        yield* fs.writeFileString(second(host), ' ✓ |unit| apps/c.test.ts (1 test) 5ms\n Test Files  1 passed (1)\n')
        assert.deepStrictEqual(yield* callLander(['triage-rerun', root, 'tests', '0'], { cwd: root }).pipe(Effect.map(answered)), { stdout: '', code: 0 })
        yield* fs.remove(second(host))

        return [yield* fs.readFileString(file('tests.hostred')), yield* fs.readFileString(file('tests.flaky'))]
      })
      assert.deepStrictEqual(yield* rerun('cascade'), [`${real}\n`, `${flake}\n`])
      assert.deepStrictEqual(yield* rerun('m1'), ['', `${real}\n${flake}\n`])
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

      // A test that stops a child on purpose prints its signal; the step's code says whether the host ended the step.
      yield* fs.writeFileString(file('lint.log'), "PlatformError: Unknown (signal: 'SIGKILL')\n")
      yield* fs.remove(file('lint.killed'))
      yield* fs.writeFileString(file('typecheck.rc'), '137\n')
      assert.deepStrictEqual(yield* lander(['host-death', 'typecheck', root]), { stdout: '', code: 0 })
      assert.deepStrictEqual(yield* lander(['host-death', 'lint', root]), { stdout: '', code: 4 })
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
      assert.deepStrictEqual(yield* callLander(['triage-rerun', root, 'tests', '1'], { cwd: root }).pipe(Effect.map(answered)), { stdout: '', code: 0 })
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
      yield* fs.writeFileString(file('typecheck.rc'), '137\n')
      yield* fs.writeFileString(file('lint.rc'), '1\n')
      yield* fs.writeFileString(file('lint.log'), "a test stopped its child: signal: 'SIGTERM'\n")
      yield* fs.writeFileString(file('tests.rc'), '137\n')
      yield* fs.writeFileString(file('tests.killed'), '')
      assert.deepStrictEqual(yield* lander(['host-retry-steps', root]), { stdout: 'typecheck\n', code: 0 })

      assert.deepStrictEqual(yield* lander(['host-verdict', 'typecheck', 'cascade', root]), { stdout: '', code: 1 })
      assert.strictEqual(
        yield* fs.readFileString(file('typecheck.host')),
        'the machine ran out of memory: typecheck was killed twice (cascade), so the line was never gated; the queue requeues it\n',
      )
      assert.deepStrictEqual(yield* lander(['host-verdict', 'lint', 'cascade', root]), { stdout: '', code: 1 })
      assert.isFalse(yield* fs.exists(file('lint.host')))
      yield* fs.writeFileString(file('lint.rc'), '0\n')
      assert.deepStrictEqual(yield* lander(['host-verdict', 'lint', 'cascade', root]), { stdout: '', code: 0 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
