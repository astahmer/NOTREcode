import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, Ref, Schema, Tracer } from 'effect'
import { TestClock } from 'effect/testing'
import { type DescriptorGuard, type DescriptorGuardOptions, Descriptors, DescriptorsExhausted } from '../src/descriptor-guard.ts'

/**
 * What `effect/process` reports when the host has no descriptor left: the platform error wraps a `SystemError`, whose own
 * cause is the OS failure carrying `code: 'EMFILE'`. The code therefore sits three levels down, which is where the guard
 * has to look.
 */
class SpawnFailed extends Schema.TaggedError<SpawnFailed>()('SpawnFailed', {
  message: Schema.String,
  reason: Schema.Struct({ cause: Schema.Struct({ code: Schema.String }) }),
}) {}

const exhaustedSpawn = () => new SpawnFailed({ message: 'spawn /usr/bin/fish failed', reason: { cause: { code: 'EMFILE' } } })

/**
 * A host that hands descriptors out of two `Ref`s — the ones it really has open, and the count it reports to the guard —
 * and fails a spawn with `EMFILE` while none are open, the way the Linux box did on 2026-11-28. `attempts` counts the
 * spawn calls that reached the host.
 */
const fakeHost = (descriptors: number) =>
  Effect.gen(function* () {
    const open = yield* Ref.make(descriptors)
    const reported = yield* Ref.make(descriptors)
    const attempts = yield* Ref.make(0)

    const spawn = Ref.updateAndGet(attempts, count => count + 1).pipe(
      Effect.andThen(Ref.get(open)),
      Effect.flatMap(available =>
        available < 1
          ? // The OS refuses the spawn and the reported count catches up with it, as a real probe would next round.
            Ref.set(reported, 0).pipe(Effect.andThen(Effect.fail(exhaustedSpawn())))
          : Ref.update(open, count => count - 1).pipe(Effect.as('child')),
      ),
    )
    return { open, reported, attempts, spawn }
  })

/** The guard reads what the host reports, not what the host would really do: a report lags the OS by a tick. */
const guardOf = (host: { readonly reported: Ref.Ref<number> }, options: Omit<DescriptorGuardOptions, 'free'>): Effect.Effect<DescriptorGuard> =>
  Descriptors.guard({ free: Ref.get(host.reported).pipe(Effect.map(Option.some)), ...options })

describe('descriptorGuard', () => {
  it.effect('a spawn under an exhausted descriptor budget waits for a release, then runs once one frees', () =>
    Effect.gen(function* () {
      const host = yield* fakeHost(0)
      const guard = yield* guardOf(host, { margin: 4, perSpawn: 1 })
      const running = yield* Effect.forkChild(guard.hold(host.spawn))

      // It waits instead of attempting a spawn the host cannot serve, and keeps waiting while nothing frees.
      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* Ref.get(host.attempts), 0, 'no spawn is attempted while the host is out of descriptors')

      yield* Ref.set(host.reported, 8)
      yield* Ref.set(host.open, 8)
      yield* guard.released()
      assert.strictEqual(yield* Fiber.join(running), 'child')
      assert.strictEqual(yield* Ref.get(host.attempts), 1)
    }),
  )

  it.effect('a spawn that fails with EMFILE waits for a descriptor and retries instead of failing the thread', () =>
    Effect.gen(function* () {
      const host = yield* fakeHost(8)
      const guard = yield* guardOf(host, { margin: 4, perSpawn: 1, retries: 2 })
      // The report says there is room, the host has none: the spawn fails EMFILE, as it did in the crash.
      yield* Ref.set(host.open, 0)
      const running = yield* Effect.forkChild(guard.hold(host.spawn))

      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* Ref.get(host.attempts), 1, 'the first attempt reached the host and was refused')

      yield* Ref.set(host.open, 8)
      yield* Ref.set(host.reported, 8)
      yield* guard.released()
      assert.strictEqual(yield* Fiber.join(running), 'child', 'the guard retried instead of surfacing EMFILE')
      assert.strictEqual(yield* Ref.get(host.attempts), 2)
    }),
  )

  it.effect('the wait shows as a "descriptors wait" span carrying the free count and the margin', () => {
    const spans: Array<Tracer.NativeSpan> = []
    const tracer = Tracer.make({
      span: options => {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    return Effect.gen(function* () {
      const host = yield* fakeHost(2)
      const guard = yield* guardOf(host, { margin: 64, perSpawn: 8 })
      const running = yield* Effect.forkChild(guard.hold(host.spawn))
      yield* TestClock.adjust('1 second')
      yield* Ref.set(host.reported, 256)
      yield* guard.released()
      yield* Fiber.join(running)

      const wait = spans.find(span => span.name === 'descriptors wait')
      assert.isDefined(wait, `the wait is a span a run inspector can read: ${spans.map(span => span.name).join(', ')}`)
      assert.deepStrictEqual(Object.fromEntries(wait?.attributes ?? []), { 'descriptors.free': 2, 'descriptors.margin': 64 })
    }).pipe(Effect.provideService(Tracer.Tracer, tracer))
  })

  it.effect('a guard counts the descriptors its own holds reserved, so two spawns cannot both take the last of them', () =>
    Effect.gen(function* () {
      const host = yield* fakeHost(10)
      const guard = yield* guardOf(host, { margin: 6, perSpawn: 6 })
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const order = yield* Ref.make<ReadonlyArray<string>>([])
      const first = yield* Effect.forkChild(guard.hold(Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate)))))
      yield* Deferred.await(started)

      const second = yield* Effect.forkChild(guard.hold(Ref.update(order, seen => [...seen, 'second'])))
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(yield* Ref.get(order), [], 'the second spawn waits while the first holds the descriptors it reserved')

      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      assert.deepStrictEqual(yield* Ref.get(order), ['second'])
    }),
  )

  it.effect('a host that reports no descriptor count passes the spawn through, so a platform without procfs never waits', () =>
    Effect.gen(function* () {
      const guard = yield* Descriptors.guard({ free: Effect.succeed(Option.none()) })
      assert.strictEqual(yield* guard.hold(Effect.succeed('child')), 'child')
    }),
  )

  it.effect('a wait past the limit fails with a hint instead of hanging or crashing on EMFILE', () =>
    Effect.gen(function* () {
      const guard = yield* Descriptors.guard({ free: Effect.succeed(Option.some(0)), margin: 4, pollMillis: 100, waitMillis: 1_000 })
      const running = yield* Effect.forkChild(Effect.flip(guard.hold(Effect.succeed('child'))))
      yield* TestClock.adjust('2 seconds')
      const error = yield* Fiber.join(running)
      assert.instanceOf(error, DescriptorsExhausted)
      assert.match(error.hint, /descriptor/u)
      assert.strictEqual(error.free, 0)
      assert.strictEqual(error.margin, 4)
    }),
  )

  it.effect('a failure that is not EMFILE is not retried and does not wait', () =>
    Effect.gen(function* () {
      const host = yield* fakeHost(64)
      const guard = yield* guardOf(host, { margin: 4, perSpawn: 1, retries: 2 })
      const failure = new SpawnFailed({ message: 'ENOENT: no such file', reason: { cause: { code: 'ENOENT' } } })
      const error = yield* Effect.flip(guard.hold(Effect.fail(failure)))
      assert.strictEqual(error, failure, "the spawn's own failure, not a descriptor error the guard invented")
      assert.isFalse(Descriptors.exhausted(error), 'ENOENT is a broken command, not a scarce descriptor')
    }),
  )
})

describe('Descriptors.free', () => {
  it.effect('reads the soft limit minus the descriptors the process already holds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-procfs-' })
      yield* fs.makeDirectory(path.join(root, 'fd'))
      yield* fs.writeFileString(
        path.join(root, 'limits'),
        'Limit                     Soft Limit           Hard Limit           Units\nMax open files            1024                 1048576              files\n',
      )
      yield* Effect.forEach([0, 1, 2, 3, 4], descriptor => fs.writeFileString(path.join(root, 'fd', String(descriptor)), ''), {
        discard: true,
      })

      assert.deepStrictEqual(yield* Descriptors.free({ root }), Option.some(1019))
      // The Linux wiring end to end: the guard reads that procfs and lets a spawn through while there is room.
      const guard = yield* Descriptors.procGuard({ root })
      assert.strictEqual(yield* guard.hold(Effect.succeed('child')), 'child')
      // No procfs (macOS, the browser): no count, so a guard built on it never waits.
      assert.deepStrictEqual(yield* Descriptors.free({ root: path.join(root, 'absent') }), Option.none())
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
