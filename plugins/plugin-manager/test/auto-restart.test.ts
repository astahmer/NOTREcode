import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { autoRestartOnFor, followLand, type LandingReading, restartsAfter, watchLands, restartWhenIdle } from '../src/auto-restart.ts'
import type { UpdateApplied } from '../src/contracts.ts'

const applied = (input: Partial<UpdateApplied>): UpdateApplied => ({
  from: 'a1b2c3d4',
  to: 'yxvllqnt',
  count: 2,
  ran: ['node apps/cli/build.ts --no-binaries'],
  problem: null,
  next: [],
  status: {
    checkout: null,
    behind: 0,
    ahead: 0,
    restart: 0,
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
  it('restarts only after an update that moved the checkout and built', () => {
    assert.isTrue(restartsAfter(applied({})))
    assert.isFalse(restartsAfter(applied({ problem: 'node apps/cli/build.ts --no-binaries exited with 1' })))
    assert.isFalse(restartsAfter(applied({ to: 'a1b2c3d4' })))
  })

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
        apply: Effect.succeed(applied({})),
        restart: () => restart,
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

  it.effect('updates onto a land the checkout can follow and hands it to the restart', () =>
    Effect.gen(function* () {
      const restarted = yield* Ref.make<ReadonlyArray<string>>([])
      const follow = (status: UpdateApplied['status']) =>
        followLand({ fetch: Effect.succeed(status), apply: Effect.succeed(applied({})), restart: next => Ref.update(restarted, all => [...all, next.to]) })
      yield* follow(fetched({ behind: 0, canApply: false }))
      yield* follow(fetched({ behind: 2, canApply: false, blocked: 'local edits' }))
      assert.deepStrictEqual(yield* Ref.get(restarted), [])
      yield* follow(fetched({ behind: 2, canApply: true }))
      assert.deepStrictEqual(yield* Ref.get(restarted), ['yxvllqnt'])
    }),
  )

  it.effect('a failed fetch is logged and leaves the next look to retry', () =>
    Effect.gen(function* () {
      const restarts = yield* Ref.make(0)
      yield* followLand({ fetch: Effect.fail('offline'), apply: Effect.succeed(applied({})), restart: () => Ref.update(restarts, n => n + 1) })
      assert.strictEqual(yield* Ref.get(restarts), 0)
    }),
  )

  // Owner 2026-12-17: a pushed verdict starts the update right away; the 3-minute fetch is only the fallback.
  it.effect('a new pushed verdict starts the update, verdicts from before the server started never do', () =>
    Effect.gen(function* () {
      const ledger = yield* Ref.make<LandingReading>({ total: 4, rows: [{ verdict: 'pushed' }] })
      const lands = yield* Ref.make(0)
      yield* Effect.forkChild(watchLands({ history: Ref.get(ledger), onLand: Ref.update(lands, n => n + 1), every: '30 seconds' }))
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
