import { assert, describe, it } from '@effect/vitest'
import { SystemOwn } from '../system-own.ts'
import { SystemPlan } from '../system-plan.ts'

/**
 * The gate's system step (system-plan.ts) on the selection that ran l-hot-default past its budget twice on 2026-12-17:
 * 31 reached system files, 1621 s of file time as main-system recorded it, run on two workers with no timings (816 s
 * of wall).
 */
const recorded = new Map<string, ReadonlyArray<number>>(
  (
    [
      ['apps/cli/test/agent-mail-peer.system.test.ts', 26107],
      ['apps/cli/test/attach.system.test.ts', 18735],
      ['apps/cli/test/build-targets.system.test.ts', 98415],
      ['apps/cli/test/bundle-pty.system.test.ts', 8621],
      ['apps/cli/test/bundle-smoke.system.test.ts', 53157],
      ['apps/cli/test/config-live.system.test.ts', 19309],
      ['apps/cli/test/confirm-pty.system.test.ts', 14533],
      ['apps/cli/test/events-cross-process.system.test.ts', 9835],
      ['apps/cli/test/fleet-coordinator-restart.system.test.ts', 51795],
      ['apps/cli/test/manifest-refresh.system.test.ts', 7459],
      ['apps/cli/test/relay-serve-peer.system.test.ts', 98643],
      ['apps/cli/test/serve-hot-default.system.test.ts', 11096],
      ['apps/cli/test/serve-hot-manifest.system.test.ts', 7907],
      ['apps/cli/test/serve-manifest-reload.system.test.ts', 7660],
      ['apps/cli/test/serve-once.system.test.ts', 26738],
      ['apps/cli/test/serve.system.test.ts', 5024],
      ['apps/cli/test/test-owner-loss.system.test.ts', 35364],
      ['apps/cli/test/watch-cross-process.system.test.ts', 10717],
      ['apps/cli/test/web-requests.system.test.ts', 33882],
      ['apps/web/test/fleet-hosts-manage.system.test.ts', 61025],
      ['apps/web/test/secret-share-picker.system.test.ts', 55886],
      ['apps/web/test/served-contract-drift.system.test.ts', 98870],
      ['apps/web/test/served-hot-reload-plugins.system.test.ts', 159114],
      ['apps/web/test/served-view-swap.system.test.ts', 255227],
      ['packages/transport/test/foreign-http-caller.system.test.ts', 4606],
      ['plugins/agent-browser/test/channels.system.test.ts', 20082],
      ['plugins/agent-mail/test/send-via-peer.system.test.ts', 26529],
      ['plugins/compute/test/compute-serve.system.test.ts', 23112],
      ['plugins/server-clients/test/server-clients.system.test.ts', 164175],
      ['tooling/fleet-lead/test/order-handoff.system.test.ts', 67468],
      ['verification/test/scratch-remote.system.test.ts', 139806],
    ] as const
  ).map(([file, millis]) => [file, [millis]]),
)
const always = ['apps/cli/test/bundle-pty.system.test.ts', 'apps/cli/test/bundle-smoke.system.test.ts']
const settings = { always, own: [], durations: recorded, wallSeconds: 300, lanes: 4, maxFileSeconds: 120, unknownSeconds: 60, contention: 1 }

describe('system plan', () => {
  it('leaves a quarantined file out with its name and sends an acceptance one to the run after the push', () => {
    const acceptance = 'verification/acceptance/test/machine-handoff.system.test.ts'
    const files = ['a.system.test.ts', 'q.system.test.ts', acceptance]
    const result = SystemPlan.plan({ ...settings, always: [], own: files, files, quarantined: new Set(['q.system.test.ts']) })
    assert.deepStrictEqual([result.run, result.floor], [['a.system.test.ts'], ['a.system.test.ts']])
    assert.strictEqual(SystemPlan.deferredList(result), `own\t${acceptance}\n`)
    assert.include(SystemPlan.note(result), `acceptance project: ${acceptance} (60 s); quarantined, not run: q.system.test.ts`)
    assert.include(SystemPlan.untested(result), acceptance)
    const alone = SystemPlan.plan({ ...settings, always: [], files: ['q.system.test.ts'], quarantined: new Set(['q.system.test.ts']) })
    assert.deepStrictEqual([alone.run, alone.deferred, SystemPlan.note(alone)], [[], [], '; quarantined, not run: q.system.test.ts'])
  })

  it('fits the l-hot-default selection inside the wall on four lanes and leaves the slow files to the deferred run', () => {
    const files = [...recorded.keys()]
    const total = files.reduce((sum, file) => sum + (recorded.get(file)?.[0] ?? 0), 0) / 1000
    assert.isAbove(total, 1600, 'the selection that timed out: over 1600 s of file time')
    const result = SystemPlan.plan({ ...settings, files })
    assert.isAtMost(result.wallSeconds, 300)
    for (const file of always) assert.include(result.run, file)
    const slow = result.deferred.filter(file => file.why === 'slow').map(file => file.file)
    assert.sameMembers(slow, [
      'apps/web/test/served-view-swap.system.test.ts',
      'plugins/server-clients/test/server-clients.system.test.ts',
      'apps/web/test/served-hot-reload-plugins.system.test.ts',
      'verification/test/scratch-remote.system.test.ts',
    ])
    assert.sameMembers([...result.run, ...result.deferred.map(file => file.file)], files, 'every file runs here or in the deferred run')
    assert.include(SystemPlan.note(result), 'left for the deferred run after the push, slow: ')
  })

  it("runs the always files whatever the wall, then packs the line's own files before any reached one and names the rest", () => {
    const durations = new Map([
      ['own-long.system.test.ts', [200_000]],
      ['own-mid.system.test.ts', [150_000]],
      ['own-short.system.test.ts', [40_000]],
      ['reached.system.test.ts', [50_000]],
    ])
    const own = ['own-short.system.test.ts', 'own-mid.system.test.ts', 'own-long.system.test.ts']
    const plan = (wallSeconds: number) =>
      SystemPlan.plan({
        ...settings,
        always: ['always.system.test.ts'],
        durations,
        unknownSeconds: 10,
        own,
        files: ['reached.system.test.ts', ...own],
        wallSeconds,
        lanes: 1,
      })
    const fitting = plan(500)
    assert.deepStrictEqual(fitting.run, ['always.system.test.ts', 'reached.system.test.ts', ...own], 'an own file is never too slow for a place')
    assert.deepStrictEqual(fitting.floor, ['always.system.test.ts', ...own], 'the floor is the always files and the own files that run')
    const tight = plan(260)
    assert.deepStrictEqual(
      tight.floor,
      ['always.system.test.ts', 'own-short.system.test.ts', 'own-long.system.test.ts'],
      'longest first, and no reached file before an own one',
    )
    assert.deepStrictEqual(tight.deferred, [
      { file: 'own-mid.system.test.ts', seconds: 150, why: 'over-wall', own: true },
      { file: 'reached.system.test.ts', seconds: 50, why: 'over-wall', own: false },
    ])
    assert.strictEqual(SystemPlan.deferredList(tight), 'own\town-mid.system.test.ts\nreached\treached.system.test.ts\n')
    assert.match(SystemPlan.untested(tight), /^untested 1 system file\(s\) .*: own-mid\.system\.test\.ts$/)
    assert.strictEqual(SystemPlan.untested(fitting), '')
    const none = plan(0)
    assert.deepStrictEqual(none.run, ['always.system.test.ts'])
    assert.include(SystemPlan.untested(none), 'untested 3 system file(s)')
    assert.strictEqual(SystemPlan.note({ run: [], floor: [], deferred: [], quarantined: [], wallSeconds: 0 }), '')
  })

  it('prices a file at its slowest kept run times the contention, and an untimed one at the book p75 (PR #36)', () => {
    const durations = new Map([
      ['quiet-then-slow.system.test.ts', [200_000, 20_000]],
      ['a.system.test.ts', [10_000]],
      ['b.system.test.ts', [30_000]],
      ['c.system.test.ts', [50_000]],
    ])
    const plan = (files: ReadonlyArray<string>) =>
      SystemPlan.plan({ always: [], own: [], files, durations, wallSeconds: 100, lanes: 1, maxFileSeconds: 300, contention: 1.5 })
    assert.deepStrictEqual(plan(['quiet-then-slow.system.test.ts']).deferred, [
      { file: 'quiet-then-slow.system.test.ts', seconds: 300, why: 'over-wall', own: false },
    ])
    assert.strictEqual(SystemPlan.unknownPrice(durations), 200)
    assert.strictEqual(SystemPlan.unknownPrice(new Map()), 60)
    assert.deepStrictEqual(plan(['b.system.test.ts', 'c.system.test.ts']), {
      run: ['c.system.test.ts'],
      floor: [],
      deferred: [{ file: 'b.system.test.ts', seconds: 45, why: 'over-wall', own: false }],
      quarantined: [],
      wallSeconds: 75,
    })
  })

  it('orders a rerun shortest first, an untimed file at the book p75 (line 3154)', () => {
    const durations = new Map([
      ['phone-lock.system.test.ts', [97_000]],
      ['picker-efforts.system.test.ts', [20_000, 26_000]],
      ['thread-model.system.test.ts', [10_000, 6_000]],
    ])
    const files = ['phone-lock.system.test.ts', 'picker-efforts.system.test.ts', 'thread-model.system.test.ts']
    assert.deepStrictEqual(SystemPlan.shortestFirst({ files, durations }), files.toReversed())
    assert.deepStrictEqual(SystemPlan.shortestFirst({ files: ['new.system.test.ts', files[2] ?? ''], durations }), [files[2], 'new.system.test.ts'])
  })

  it('folds a gate report into the book, relative to the checkout, keeping the last three runs and the files it did not run', () => {
    const results = JSON.stringify({
      testResults: [{ name: '/w/apps/cli/test/serve.system.test.ts', startTime: 1000, endTime: 4500 }],
    })
    const book = 'a.system.test.ts\t2000\napps/cli/test/serve.system.test.ts\t1,2,3\nbroken\n'
    const next = SystemPlan.record({ durations: SystemPlan.readDurations(book), results, roots: ['/w'] })
    assert.strictEqual(SystemPlan.writeDurations(next), 'a.system.test.ts\t2000\napps/cli/test/serve.system.test.ts\t2,3,3500\n')
    assert.strictEqual(SystemPlan.record({ durations: next, results: 'not json', roots: ['/w'] }).size, 2)
  })
  it('reads the absolute names a symlinked checkout left in the book, and carries a moved file’s price to its new path', () => {
    const named = SystemPlan.named({
      durations: new Map([
        ['/home/wt/x/a.system.test.ts', [1, 2]],
        ['a.system.test.ts', [3, 4]],
        ['old.system.test.ts', [9]],
        ['old-timed.system.test.ts', [8]],
        ['timed.system.test.ts', [5]],
      ]),
      roots: ['/fleet/wt/x', '/home/wt/x'],
      moved: new Map([
        ['new.system.test.ts', 'old.system.test.ts'],
        ['timed.system.test.ts', 'old-timed.system.test.ts'],
      ]),
    })
    assert.deepStrictEqual(named.get('a.system.test.ts'), [2, 3, 4])
    assert.isFalse(named.has('/home/wt/x/a.system.test.ts'))
    assert.deepStrictEqual(named.get('new.system.test.ts'), [9])
    assert.deepStrictEqual(named.get('timed.system.test.ts'), [5], 'its own runs win over the old path')
  })
})

describe('system own', () => {
  const before = `import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { one, two as second, type Three } from './harness.ts'
import './setup.ts'

export { four } from './four.ts'

it('adds', () => assert.strictEqual(one + second, 3))
it('loads', async () => assert.isDefined(await import('./late.ts')))
type Late = import('./late.ts').Late
`
  const same = (edit: (text: string) => string) => SystemOwn.onlySpecifiers(before, edit(before))

  it('takes a file whose module specifiers alone changed as the same test', () => {
    assert.isTrue(
      same(text => text),
      'moved, not edited',
    )
    assert.isTrue(
      same(text => text.replaceAll('./', '../kit/')),
      'static, re-export, dynamic, type and side-effect specifiers',
    )
    assert.isTrue(
      same(text =>
        text.replace(
          "import { one, two as second, type Three } from './harness.ts'",
          "import type { Three } from './types.ts'\nimport { two as second } from './two.ts'\nimport { one } from './one.ts'",
        ),
      ),
      'one import split over three modules',
    )
  })

  it('takes every other change, and whatever it cannot judge, as the line’s own', () => {
    const edits: ReadonlyArray<readonly [string, (text: string) => string]> = [
      ['an assertion', text => text.replace('3))', '4))')],
      ['an assertion next to an import edit', text => text.replaceAll('./', '../').replace('3))', '4))')],
      ['a test skipped', text => text.replace("it('adds'", "it.skip('adds'")],
      ['a test removed', text => text.replace(/^it\('loads'.*\n/m, '')],
      ['another export under the same local name', text => text.replace('two as second', 'three as second')],
      ['an import dropped', text => text.replace("import './setup.ts'\n", '')],
      ['a value import made a type', text => text.replace('{ Effect }', '{ type Effect }')],
      ['an import attribute', text => text.replace("'./setup.ts'", "'./setup.ts' with { type: 'json' }")],
      ['a computed dynamic import', text => text.replace("import('./late.ts'))", 'import(`./late.ts`))')],
      ['a path in a plain string', text => `${text}const at = './x.ts'\n`],
      ['a comment', text => `// why\n${text}`],
      ['a file that does not parse', text => `${text}it('broken', () => {`],
    ]
    for (const [name, edit] of edits) {
      assert.notStrictEqual(edit(before), before, `${name}: the edit changed the text`)
      assert.isFalse(same(edit), name)
    }
    assert.isFalse(SystemOwn.onlySpecifiers('it(', "it('x', () => {})"), 'an old text that does not parse')
  })
})
