import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { autoRestartOnFor, followLand, type HeldSince, LandPolicy, type LandingReading, UpdateHold, watchLands, restartWhenIdle } from '../src/auto-restart.ts'
import type { UpdateApplied } from '../src/contracts.ts'

const applied = (input: Partial<UpdateApplied>): UpdateApplied => ({
  from: 'a1b2c3d4',
  to: 'yxvllqnt',
  count: 2,
  files: ['packages/kernel/src/kernel.ts'],
  ran: ['node apps/cli/build.ts --no-binaries'],
  problem: null,
  next: [],
  status: {
    checkout: null,
    behind: 0,
    ahead: 0,
    restart: 0,
    notRunning: [],
    restartPlan: null,
    incoming: [],
    files: 0,
    installs: false,
    fetchedAt: null,
    canApply: false,
    blocked: null,
    changed: [],
    commands: [],
    unavailable: null,
  },
  ...input,
})

describe('auto-restart after an update', () => {
  const covered = (value: boolean) => () => Effect.succeed(value)

  it.effect('restarts only after an update that moved the checkout and built', () =>
    Effect.gen(function* () {
      assert.isTrue(yield* LandPolicy.restartsAfter({ applied: applied({}), hot: false, covers: covered(false) }))
      assert.isFalse(
        yield* LandPolicy.restartsAfter({
          applied: applied({ problem: 'node apps/cli/build.ts --no-binaries exited with 1' }),
          hot: false,
          covers: covered(false),
        }),
      )
      assert.isFalse(yield* LandPolicy.restartsAfter({ applied: applied({ to: 'a1b2c3d4' }), hot: false, covers: covered(false) }))
    }),
  )

  it.effect('never restarts for a land that changed no code the server runs', () =>
    Effect.gen(function* () {
      const docs = applied({ files: ['plans/31-deferred.md', 'plugins/runs/README.md', 'plugins/runs/test/runs.test.ts', 'verification/bench/x.ts'] })
      assert.isFalse(yield* LandPolicy.restartsAfter({ applied: docs, hot: false, covers: covered(false) }))
      assert.isFalse(yield* LandPolicy.restartsAfter({ applied: docs, hot: true, covers: covered(false) }))
      assert.isTrue(
        yield* LandPolicy.restartsAfter({
          applied: applied({ files: null }),
          hot: true,
          covers: covered(true),
        }),
        'unlisted files count as touching everything',
      )
    }),
  )

  it.effect('never restarts for a land of repository tools, checks and recordings, and still does for what the build reads', () =>
    Effect.gen(function* () {
      const reach = (file: string) => LandPolicy.reachOf({ files: ['plans/x.md', file], hot: false, covers: () => Effect.die('a bundle asks no watcher') })
      for (const tool of [
        'tooling/land-queue/gates-main.ts',
        'tooling/cache/README.md',
        '.github/workflows/ci.yml',
        'knip.jsonc',
        'vitest.config.ts',
        'plugins/runs/features.json',
        'apps/cli/bench/binary-size.ts',
        'apps/web/artifacts/threads/desktop.png',
      ])
        assert.equal(yield* reach(tool), 'nothing', tool)
      for (const built of [
        'tooling/build-externals.ts',
        'tooling/composition/plugin-index-build.ts',
        'tooling/tree-rules/rules/imports.ts',
        'apps/cli/build.ts',
        'package.json',
        'pnpm-lock.yaml',
        'patches/effect.patch',
        'plugins/runs/src/bench/features.json.ts',
        'plugins/runs/src/artifacts/store.ts',
        'packages/kernel/src/tooling/x.ts',
      ])
        assert.equal(yield* reach(built), 'restart', built)
    }),
  )

  it.effect('leaves a plugin or web land to a --hot server, and restarts a bundle or a core land', () =>
    Effect.gen(function* () {
      const plugins = applied({ files: ['plugins/runs/src/runs-plugin.ts', 'apps/web/src/web/shell/root.ts', 'plans/x.md'] })
      assert.equal(yield* LandPolicy.reachOf({ files: plugins.files, hot: true, covers: covered(true) }), 'in-place')
      assert.isFalse(yield* LandPolicy.restartsAfter({ applied: plugins, hot: true, covers: covered(true) }))
      assert.isTrue(yield* LandPolicy.restartsAfter({ applied: plugins, hot: false, covers: covered(true) }))
      for (const core of ['packages/kernel/src/kernel.ts', 'apps/cli/src/main.ts', 'pnpm-lock.yaml', 'plugins/runs/package.json'])
        assert.equal(yield* LandPolicy.reachOf({ files: ['plugins/runs/src/runs-plugin.ts', core], hot: true, covers: covered(true) }), 'restart', core)
    }),
  )

  it.effect('restarts for a plugin or web land a --hot server does not watch every file of', () =>
    Effect.gen(function* () {
      const plugins = applied({ files: ['plugins/runs/src/runs-plugin.ts', 'apps/web/src/web/shell/root.ts'] })
      assert.equal(yield* LandPolicy.reachOf({ files: plugins.files, hot: true, covers: covered(false) }), 'restart')
      assert.isTrue(yield* LandPolicy.restartsAfter({ applied: plugins, hot: true, covers: covered(false) }), 'a bundle with hot still restarts')
      assert.isFalse(yield* LandPolicy.restartsAfter({ applied: plugins, hot: true, covers: covered(true) }), 'a watcher that covers them serves in place')
    }),
  )

  it.effect('asks the hot watchers only about the served files: a test, a doc and a UI scene stay inert, an unwatched package restarts', () =>
    Effect.gen(function* () {
      const watched = ['plugins/runs/src']
      let asked: ReadonlyArray<string> = []
      const covers = (served: ReadonlyArray<string>) => {
        asked = served
        return Effect.succeed(served.every(file => watched.some(directory => file.startsWith(`${directory}/`))))
      }
      const files = ['plugins/runs/src/runs-plugin.ts', 'plugins/runs/test/runs.test.ts', 'plugins/runs/README.md', 'plans/x.md']
      assert.equal(yield* LandPolicy.reachOf({ files, hot: true, covers }), 'in-place')
      assert.deepStrictEqual(asked, ['plugins/runs/src/runs-plugin.ts'], 'the watcher sees only the served source')
      assert.equal(
        yield* LandPolicy.reachOf({
          files: ['plugins/runs/ui/scenes.ts'],
          hot: true,
          covers: () => Effect.die('the watcher is not asked about a dev-only scene'),
        }),
        'nothing',
      )
      assert.equal(yield* LandPolicy.reachOf({ files: [...files, 'plugins/other/src/other-plugin.ts'], hot: true, covers }), 'restart')
      assert.deepStrictEqual(asked, ['plugins/runs/src/runs-plugin.ts', 'plugins/other/src/other-plugin.ts'])
    }),
  )

  it.effect('even immediate and overdue restarts wait for the checkout and command', () =>
    Effect.gen(function* () {
      for (const mode of ['immediately', 'coalesce', 'idle'] as const) {
        const ready = yield* Ref.make(false)
        const restarts = yield* Ref.make(0)
        const fiber = yield* Effect.forkChild(
          restartWhenIdle({
            mode,
            ready: Ref.get(ready),
            driving: Effect.succeed([]),
            restart: Ref.update(restarts, n => n + 1),
            checkEvery: '5 seconds',
            latestAt: 0,
          }),
        )
        yield* TestClock.adjust('10 seconds')
        assert.strictEqual(yield* Ref.get(restarts), 0)
        yield* Ref.set(ready, true)
        yield* TestClock.adjust('5 seconds')
        yield* Fiber.join(fiber)
        assert.strictEqual(yield* Ref.get(restarts), 1)
      }
    }),
  )

  it.effect('idle waits until no run is driving, then restarts once', () =>
    Effect.gen(function* () {
      const driving = yield* Ref.make<ReadonlyArray<string>>(['run-1'])
      const restarts = yield* Ref.make(0)
      const fiber = yield* Effect.forkChild(
        restartWhenIdle({ mode: 'idle', driving: Ref.get(driving), restart: Ref.update(restarts, n => n + 1), checkEvery: '5 seconds' }),
      )
      yield* TestClock.adjust('1 minute')
      assert.strictEqual(yield* Ref.get(restarts), 0)
      yield* Ref.set(driving, [])
      yield* TestClock.adjust('5 seconds')
      yield* Fiber.join(fiber)
      assert.strictEqual(yield* Ref.get(restarts), 1)
    }),
  )

  it.effect('idle treats an unreadable runs list as busy', () =>
    Effect.gen(function* () {
      const restarts = yield* Ref.make(0)
      yield* Effect.forkChild(
        restartWhenIdle({ mode: 'idle', driving: Effect.fail('down'), restart: Ref.update(restarts, n => n + 1), checkEvery: '5 seconds' }),
      )
      yield* TestClock.adjust('1 minute')
      assert.strictEqual(yield* Ref.get(restarts), 0)
    }),
  )

  // Owner 2026-12-19: "restart only when agents aren't working or at most once an hour".
  it.effect('coalesce restarts at once when nothing drives, otherwise waits for quiet or the deadline', () =>
    Effect.gen(function* () {
      const restarts = yield* Ref.make(0)
      const restart = Ref.update(restarts, n => n + 1)
      yield* restartWhenIdle({ mode: 'coalesce', driving: Effect.succeed([]), restart, checkEvery: '5 seconds', latestAt: 3_600_000 })
      assert.strictEqual(yield* Ref.get(restarts), 1, 'idle server: no wait')

      const busy = yield* Effect.forkChild(
        restartWhenIdle({ mode: 'coalesce', driving: Effect.succeed(['run-1']), restart, checkEvery: '5 seconds', latestAt: 3_600_000 }),
      )
      yield* TestClock.adjust('59 minutes')
      assert.strictEqual(yield* Ref.get(restarts), 1, 'runs drive and the hour is not over')
      yield* TestClock.adjust('1 minute')
      yield* Fiber.join(busy)
      assert.strictEqual(yield* Ref.get(restarts), 2, 'the hour since the last restart is over')

      const unreadable = yield* Effect.forkChild(
        restartWhenIdle({ mode: 'coalesce', driving: Effect.fail('down'), restart, checkEvery: '5 seconds', latestAt: 7_200_000 }),
      )
      yield* TestClock.adjust('30 minutes')
      assert.strictEqual(yield* Ref.get(restarts), 2, 'an unreadable runs list is busy')
      yield* TestClock.adjust('30 minutes')
      yield* Fiber.join(unreadable)
      assert.strictEqual(yield* Ref.get(restarts), 3)
    }),
  )

  it.effect('never restarts before earliestAt, even when nothing drives or the coalesce deadline passed', () =>
    Effect.gen(function* () {
      const restarts = yield* Ref.make(0)
      const restart = Ref.update(restarts, n => n + 1)
      const idle = yield* Effect.forkChild(
        restartWhenIdle({ mode: 'coalesce', driving: Effect.succeed([]), restart, checkEvery: '5 seconds', earliestAt: 90_000, latestAt: 0 }),
      )
      yield* TestClock.adjust('89 seconds')
      assert.strictEqual(yield* Ref.get(restarts), 0, 'the batch window is still open')
      yield* TestClock.adjust('1 second')
      yield* Fiber.join(idle)
      assert.strictEqual(yield* Ref.get(restarts), 1)
    }),
  )

  it('opens the restart window after the batch and the minimum uptime, and closes it the longest wait after the oldest pending land', () => {
    const minute = 60_000
    const policy = { batchSeconds: 90, minimumUptimeMinutes: 10, longestWaitMinutes: 20 }
    assert.deepStrictEqual(LandPolicy.restartWindow({ ...policy, startedAt: 0, oldestLandAt: minute, newestLandAt: minute }), {
      earliestAt: 10 * minute,
      latestAt: 21 * minute,
    })
    assert.deepStrictEqual(LandPolicy.restartWindow({ ...policy, startedAt: 0, oldestLandAt: 60 * minute, newestLandAt: 75 * minute }), {
      earliestAt: 76.5 * minute,
      latestAt: 80 * minute,
    })
    assert.deepStrictEqual(
      LandPolicy.restartWindow({ ...policy, startedAt: 0, oldestLandAt: 60 * minute, newestLandAt: 79.5 * minute }),
      { earliestAt: 80 * minute, latestAt: 80 * minute },
      'a train of lands never pushes the restart past the longest wait',
    )
    assert.deepStrictEqual(
      LandPolicy.restartWindow({
        batchSeconds: 0,
        minimumUptimeMinutes: 0,
        longestWaitMinutes: 60,
        startedAt: 0,
        oldestLandAt: 5 * minute,
        newestLandAt: 5 * minute,
      }),
      { earliestAt: 5 * minute, latestAt: 65 * minute },
      'unset, a land restarts as before',
    )
  })

  it('paces an unconfigured installation at a 5 minute batch, 30 minutes of uptime and a 60 minute longest wait', () => {
    assert.deepStrictEqual(LandPolicy.pacing({}), { batchSeconds: 300, minimumUptimeMinutes: 30, longestWaitMinutes: 60 })
    assert.deepStrictEqual(
      LandPolicy.pacing({ batchSeconds: 90, minimumUptimeMinutes: 10, coalesceMinutes: 20 }),
      { batchSeconds: 90, minimumUptimeMinutes: 10, longestWaitMinutes: 20 },
      'a configured profile wins',
    )
    assert.deepStrictEqual(
      LandPolicy.pacing({ batchSeconds: 0, minimumUptimeMinutes: 0 }),
      { batchSeconds: 0, minimumUptimeMinutes: 0, longestWaitMinutes: 60 },
      'zero turns a wait off',
    )
  })

  it('says when the server restarts by itself: by the window, or when idle', () => {
    const minute = 60_000
    const updates = { batchSeconds: 90, minimumUptimeMinutes: 10, coalesceMinutes: 20 }
    const pending = { oldestLandAt: 60 * minute, newestLandAt: 60 * minute }
    assert.isNull(LandPolicy.restartPlan({ mode: 'off', updates, startedAt: 0, pending }))
    assert.isNull(LandPolicy.restartPlan({ mode: 'coalesce', updates, startedAt: 0, pending: null }))
    assert.deepStrictEqual(LandPolicy.restartPlan({ mode: 'idle', updates, startedAt: 0, pending }), { by: null, whenIdle: true })
    assert.deepStrictEqual(LandPolicy.restartPlan({ mode: 'coalesce', updates, startedAt: 0, pending }), { by: 80 * minute, whenIdle: false })
    assert.deepStrictEqual(LandPolicy.restartPlan({ mode: 'immediately', updates, startedAt: 0, pending }), {
      by: 61.5 * minute,
      whenIdle: false,
    })
  })

  it.effect('immediately restarts with runs still driving', () =>
    Effect.gen(function* () {
      const restarts = yield* Ref.make(0)
      yield* restartWhenIdle({ mode: 'immediately', driving: Effect.succeed(['run-1']), restart: Ref.update(restarts, n => n + 1), checkEvery: '5 seconds' })
      assert.strictEqual(yield* Ref.get(restarts), 1)
    }),
  )
})

// 2026-12-19 05:44: an edit set coalesce and built a new generation, while runs pinned the old one (immediately) open:
// the old generation's loop still updated onto a land and restarted the server under the driving runs.
describe('auto-restart from a retired generation', () => {
  it.effect('neither follows a land nor restarts, also when it retires while waiting', () =>
    Effect.gen(function* () {
      const fetches = yield* Ref.make(0)
      const restarts = yield* Ref.make(0)
      const restart = Ref.update(restarts, n => n + 1)
      const retired = Effect.succeed(false)
      yield* followLand({
        current: retired,
        fetch: Ref.update(fetches, n => n + 1).pipe(Effect.as(applied({}).status)),
        apply: Effect.as(restart, applied({})),
      })
      yield* restartWhenIdle({ mode: 'immediately', current: retired, driving: Effect.succeed([]), restart, checkEvery: '5 seconds' })

      const live = yield* Ref.make(true)
      const fiber = yield* Effect.forkChild(
        restartWhenIdle({ mode: 'idle', current: Ref.get(live), driving: Effect.succeed(['run-1']), restart, checkEvery: '5 seconds' }),
      )
      yield* TestClock.adjust('1 minute')
      yield* Ref.set(live, false)
      yield* TestClock.adjust('5 seconds')
      yield* Fiber.join(fiber)
      assert.strictEqual(yield* Ref.get(fetches), 0)
      assert.strictEqual(yield* Ref.get(restarts), 0)
    }),
  )
})

describe('auto-restart on a land', () => {
  it('follows lands by default only from the installed checkout on main, and a configured trigger wins', () => {
    assert.strictEqual(autoRestartOnFor({ configured: undefined, branch: 'main', installed: true }), 'land')
    assert.strictEqual(autoRestartOnFor({ configured: undefined, branch: 'main', installed: false }), 'update')
    assert.strictEqual(autoRestartOnFor({ configured: undefined, branch: 'release', installed: true }), 'update')
    assert.strictEqual(autoRestartOnFor({ configured: 'update', branch: 'main', installed: true }), 'update')
    assert.strictEqual(autoRestartOnFor({ configured: 'land', branch: 'release', installed: false }), 'land')
  })

  const fetched = (input: Partial<UpdateApplied['status']>) => ({ ...applied({}).status, ...input })

  it.effect('updates onto a land only when the checkout can follow it', () =>
    Effect.gen(function* () {
      const updated = yield* Ref.make(0)
      const follow = (status: UpdateApplied['status']) =>
        followLand({
          fetch: Effect.succeed(status),
          apply: Effect.as(
            Ref.update(updated, n => n + 1),
            applied({}),
          ),
        })
      yield* follow(fetched({ behind: 0, canApply: false }))
      yield* follow(fetched({ behind: 2, canApply: false, blocked: 'local edits' }))
      assert.strictEqual(yield* Ref.get(updated), 0)
      yield* follow(fetched({ behind: 2, canApply: true }))
      assert.strictEqual(yield* Ref.get(updated), 1)
    }),
  )

  it.effect('a failed fetch is logged and leaves the next look to retry', () =>
    Effect.gen(function* () {
      const updated = yield* Ref.make(0)
      yield* followLand({
        fetch: Effect.fail('offline'),
        apply: Effect.as(
          Ref.update(updated, n => n + 1),
          applied({}),
        ),
      })
      assert.strictEqual(yield* Ref.get(updated), 0)
    }),
  )

  // Owner 2026-12-23: 147 changes waited six hours behind one file, and only the Update panel said so.
  const watched = Effect.gen(function* () {
    const since = yield* Ref.make<HeldSince>(undefined)
    const reports = yield* Ref.make<ReadonlyArray<string>>([])
    const held = UpdateHold.watch({
      since,
      after: '1 hour',
      report: event => Ref.update(reports, all => [...all, event.status === 'failed' ? `${event.hold.reason} ${event.hold.action}` : 'recovered']),
    })
    const look = (fetch: Effect.Effect<UpdateApplied['status'], unknown>) => followLand({ fetch, apply: Effect.succeed(applied({})), held })

    return { look, reports }
  })
  const edited = fetched({ behind: 147, canApply: false, blocked: 'local changes', changed: ['notes.txt', 'README.md'] })

  it.effect('an update held for an hour is reported with its reason and one action, and its end too', () =>
    Effect.gen(function* () {
      const { look, reports } = yield* watched
      yield* look(Effect.succeed(edited))
      yield* TestClock.adjust('59 minutes')
      yield* look(Effect.succeed(edited))
      assert.deepStrictEqual(yield* Ref.get(reports), [], 'a person at work in the checkout for less than an hour is not told')
      yield* TestClock.adjust('1 minute')
      yield* look(Effect.succeed(edited))
      assert.deepStrictEqual(yield* Ref.get(reports), [
        '147 changes wait. Someone edited notes.txt and 1 more in the installed checkout. Run `notre installation keep-local-changes`: it sets the edits aside without losing any, and the update goes on by itself.',
      ])
      yield* look(Effect.succeed(fetched({ behind: 147, canApply: true })))
      yield* look(Effect.succeed(fetched({})))
      assert.strictEqual((yield* Ref.get(reports)).length, 2)
      assert.strictEqual((yield* Ref.get(reports)).at(-1), 'recovered')
    }),
  )

  it.effect('an hour of failed looks is reported, and one look that works starts the hour again', () =>
    Effect.gen(function* () {
      const { look, reports } = yield* watched
      yield* look(Effect.fail(new Error('the repository is locked')))
      yield* TestClock.adjust('50 minutes')
      yield* look(Effect.succeed(fetched({})))
      yield* Ref.set(reports, [])
      yield* look(Effect.fail(new Error('the repository is locked')))
      yield* TestClock.adjust('50 minutes')
      yield* look(Effect.fail(new Error('the repository is locked')))
      assert.deepStrictEqual(yield* Ref.get(reports), [])
      yield* TestClock.adjust('10 minutes')
      yield* look(Effect.fail(new Error('the repository is locked')))
      assert.strictEqual((yield* Ref.get(reports)).length, 1)
      assert.include((yield* Ref.get(reports))[0] ?? '', 'the repository is locked')
      assert.include((yield* Ref.get(reports))[0] ?? '', 'notre installation fetch-updates')
    }),
  )

  // Owner 2026-12-17: a pushed verdict starts the update right away; the 3-minute fetch is only the fallback.
  it.effect('a new pushed verdict starts the update, verdicts from before the server started never do', () =>
    Effect.gen(function* () {
      const ledger = yield* Ref.make<LandingReading>({ total: 4, rows: [{ verdict: 'pushed' }] })
      const lands = yield* Ref.make(0)
      yield* Effect.forkChild(
        watchLands({ history: Ref.get(ledger), onLand: Ref.update(lands, n => n + 1), every: '30 seconds', handle: { retired: Effect.never } }),
      )
      yield* TestClock.adjust('30 seconds')
      assert.strictEqual(yield* Ref.get(lands), 0)
      yield* Ref.set(ledger, { total: 5, rows: [{ verdict: 'refused' }, { verdict: 'pushed' }] })
      yield* TestClock.adjust('30 seconds')
      assert.strictEqual(yield* Ref.get(lands), 0)
      yield* Ref.set(ledger, { total: 7, rows: [{ verdict: 'cancelled' }, { verdict: 'pushed' }, { verdict: 'refused' }] })
      yield* TestClock.adjust('30 seconds')
      assert.strictEqual(yield* Ref.get(lands), 1)
    }),
  )
})
