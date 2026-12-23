import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { crashPoints, linesPlugin, platform, scratch, type Services } from './fixtures.ts'
import { recoverRuns, runsGet, runsPlugin, runsStart } from '../src/index.ts'
import { runsRelease } from '../src/contracts.ts'

/**
 * One process lifetime for `db`: its own kernel and SQLite connection on the shared journal, like a runtime after a
 * restart. Its crash point pauses the run before line `B`, so the drive can be interrupted there and leave it `running`.
 */
const lifetime = (options: { readonly db: string; readonly maxRedrives?: number; readonly pauseBefore?: string; readonly extra?: Plugin<Services> }) =>
  Effect.gen(function* () {
    const paused = yield* Deferred.make<void>()
    const crash = crashPoints({
      emit: event => (event.type === 'paused' ? Effect.asVoid(Deferred.succeed(paused, undefined)) : Effect.void),
      pauseBefore: options.pauseBefore ?? 'B',
    })
    const context = yield* Layer.build(SqlitePlatform.node({ filename: options.db }))
    const runs = options.maxRedrives === undefined ? runsPlugin() : runsPlugin({ maxRedrives: options.maxRedrives })
    const plugins: ReadonlyArray<Plugin<Services>> = [runs, linesPlugin(), crash, ...(options.extra === undefined ? [] : [options.extra])]
    const kernel = yield* makeKernel(plugins).pipe(Effect.provideContext(context))

    return { kernel, paused: Deferred.await(paused) }
  })

/** Runs `effect` until its crash point pauses it, then interrupts it there: a crash, with the run left `running`. */
const untilCrash = (effect: Effect.Effect<unknown, unknown>, paused: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.result(effect))
    const reached = yield* Effect.raceFirst(
      Effect.as(paused, 'paused' as const),
      Effect.map(Fiber.join(fiber), outcome => ({ _tag: 'settled' as const, outcome })),
    )
    if (reached !== 'paused') yield* Effect.die(new Error(`the effect settled before the crash point: ${JSON.stringify(reached)}`))
    yield* Fiber.interrupt(fiber)
  })

/** The runtime's boot recovery for this kernel, as the daemon calls it: the invocation runs in the run's process. */
const recover = (kernel: KernelShape) => recoverRuns().pipe(Effect.provideService(Kernel, kernel))

const start = (kernel: KernelShape, file: string, lines: ReadonlyArray<string> = ['A', 'B']) =>
  kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines }, runId: 'run-1' })

describe('bounded redrive of a stranded run', () => {
  it.live(
    'a run that fails at every restart stops being redriven at the cap and says how to resume it by hand',
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch

        // The start: the run reaches `B` and its process is lost there.
        const first = yield* lifetime({ db, maxRedrives: 1 })
        yield* untilCrash(start(first.kernel, file), first.paused)
        assert.strictEqual((yield* first.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'running')

        // Restart 1: the runtime redrives it, the journal replays `A`, and it is lost at `B` again.
        const second = yield* lifetime({ db, maxRedrives: 1 })
        yield* untilCrash(recover(second.kernel), second.paused)
        const redriven = yield* second.kernel.invoke(runsGet, { runId: 'run-1' })
        assert.strictEqual(redriven.state, 'running')

        // Restart 2: one redrive too many. Recovery refuses it and the run is failed, not driven again.
        const third = yield* lifetime({ db, maxRedrives: 1 })
        const report = yield* recover(third.kernel)
        assert.deepStrictEqual(report.resumed, [])
        assert.strictEqual(report.failed.length, 1)
        assert.include(report.failed[0]?.error ?? '', 'notre runs retry')
        const exhausted = yield* third.kernel.invoke(runsGet, { runId: 'run-1' })
        assert.strictEqual(exhausted.state, 'failed')
        assert.include(exhausted.reason ?? '', 'notre runs retry')
        assert.include(exhausted.reason ?? '', 'maxRedrives')
        // The count is the record: one restart redrove it, the second one found it past the cap and failed it.
        assert.strictEqual(redriven.redrives, 1)
        assert.strictEqual(exhausted.redrives, 2)

        // A further restart leaves it failed: the cap is durable, not a per-process counter.
        const fourth = yield* lifetime({ db, maxRedrives: 1 })
        assert.deepStrictEqual((yield* recover(fourth.kernel)).resumed, [])
        assert.strictEqual((yield* fourth.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'failed')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Boots four kernels on one journal.
    20_000,
  )

  it.live(
    'what a run past the cap left running is released before the run fails, and its failure says so',
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const first = yield* lifetime({ db })
        yield* untilCrash(start(first.kernel, file), first.paused)
        const seen: Array<string> = []
        const releasing = definePlugin({
          id: 'releasing',
          version: '0.0.0',
          setup: Effect.succeed([
            contribute(runsRelease).finalize({
              name: 'releasing',
              map: (output, input) =>
                Effect.gen(function* () {
                  const kernel = yield* Kernel
                  const run = yield* kernel.invoke(runsGet, { runId: input.runId }).pipe(Effect.orDie)
                  seen.push(`${input.kind} ${run.state}`)

                  return { notes: [...output.notes, 'its helper was stopped'] }
                }),
            }),
          ]),
        })
        const second = yield* lifetime({ db, maxRedrives: 0, extra: releasing })
        yield* recover(second.kernel)
        assert.deepStrictEqual(seen, ['fixture.lines running'])
        const capped = yield* second.kernel.invoke(runsGet, { runId: 'run-1' })
        assert.strictEqual(capped.state, 'failed')
        assert.include(capped.reason ?? '', '(maxRedrives 0); its helper was stopped; read it with')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    20_000,
  )

  it.live(
    'a release that breaks does not keep the run from failing at the cap',
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const first = yield* lifetime({ db })
        yield* untilCrash(start(first.kernel, file), first.paused)
        const broken = definePlugin({
          id: 'broken-release',
          version: '0.0.0',
          setup: Effect.succeed([contribute(runsRelease).finalize({ name: 'broken-release', map: () => Effect.die(new Error('no release')) })]),
        })
        const second = yield* lifetime({ db, maxRedrives: 0, extra: broken })
        yield* recover(second.kernel)
        assert.strictEqual((yield* second.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'failed')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    20_000,
  )

  it.effect(
    'a release that never answers holds the run for 30 seconds, then it fails at the cap',
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const first = yield* lifetime({ db })
        yield* untilCrash(start(first.kernel, file), first.paused)
        const entered = yield* Deferred.make<void>()
        const stuck = definePlugin({
          id: 'stuck-release',
          version: '0.0.0',
          setup: Effect.succeed([
            contribute(runsRelease).finalize({ name: 'stuck-release', map: () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never) }),
          ]),
        })
        const second = yield* lifetime({ db, maxRedrives: 0, extra: stuck })
        const recovery = yield* Effect.forkChild(recover(second.kernel))
        yield* Deferred.await(entered)
        yield* TestClock.adjust('29 seconds')
        assert.strictEqual((yield* second.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'running', 'the release still has its time')
        yield* TestClock.adjust('1 second')
        yield* Fiber.join(recovery)
        assert.strictEqual((yield* second.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'failed')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    20_000,
  )

  it.live(
    'the cap is three redrives unless the installation configures more',
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const first = yield* lifetime({ db })
        yield* untilCrash(start(first.kernel, file), first.paused)
        for (let restart = 1; restart <= 4; restart++) {
          const next = yield* lifetime({ db })
          if (restart <= 3) {
            yield* untilCrash(recover(next.kernel), next.paused)
            assert.strictEqual((yield* next.kernel.invoke(runsGet, { runId: 'run-1' })).redrives, restart)
            continue
          }
          assert.deepStrictEqual((yield* recover(next.kernel)).resumed, [])
          const exhausted = yield* next.kernel.invoke(runsGet, { runId: 'run-1' })
          assert.strictEqual(exhausted.state, 'failed')
          assert.strictEqual(exhausted.redrives, 4)
        }
      }).pipe(Effect.scoped, Effect.provide(platform)),
    20_000,
  )

  it.live(
    'a redrive that made progress past the step it died at resets the streak instead of reaching the cap',
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const lines = ['A', 'B', 'C', 'D']
        const first = yield* lifetime({ db, maxRedrives: 1 })
        yield* untilCrash(start(first.kernel, file, lines), first.paused)
        const second = yield* lifetime({ db, maxRedrives: 1, pauseBefore: 'C' })
        yield* untilCrash(recover(second.kernel), second.paused)
        assert.strictEqual((yield* second.kernel.invoke(runsGet, { runId: 'run-1' })).redrives, 1)
        // B committed on this drive, so the third restart is not the same point as the second.
        const third = yield* lifetime({ db, maxRedrives: 1, pauseBefore: 'D' })
        const thirdRecovery = yield* Effect.forkChild(Effect.result(recover(third.kernel)))
        const reached = yield* Effect.raceFirst(
          Effect.as(third.paused, 'paused' as const),
          Effect.map(Fiber.join(thirdRecovery), () => 'done' as const),
        )
        assert.strictEqual(reached, 'paused', 'the third recovery failed at the cap instead of driving the run')
        yield* Fiber.interrupt(thirdRecovery)
        assert.strictEqual((yield* third.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'running')
        const fourth = yield* lifetime({ db, maxRedrives: 1, pauseBefore: 'none' })
        const report = yield* recover(fourth.kernel)
        assert.deepStrictEqual(report.failed, [])
        const completed = yield* fourth.kernel.invoke(runsGet, { runId: 'run-1' })
        assert.strictEqual(completed.state, 'completed')
        assert.strictEqual(completed.redrives, 1)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    20_000,
  )
})
