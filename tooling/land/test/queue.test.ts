import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Deferred, Duration, Effect, Fiber, FileSystem, Option, Path, Ref, Stream } from 'effect'
import { withLock } from '../queue.ts'

/**
 * The land lock against a real filesystem and the live clock: a held lock keeps the next land out, the queue hands the
 * lock over in ticket order, a holder that stopped is reclaimed after its lease, and a lock nobody can read is never
 * deleted. Waits are bounded probes (a 150 ms `timeoutOption`) and every handover is awaited on a Deferred, never slept.
 * The waiter tickets are taken in order: each waits for its ticket before the next one is forked, and both exist before
 * the holder releases, because a waiter that has not written its ticket cannot be ahead of one that has.
 */
const lockOptions = (
  directory: string,
  token: string,
  extra?: { readonly heartbeat?: Duration.Input; readonly lease?: Duration.Input; readonly poll?: Duration.Input },
) => ({
  directory,
  label: `land ${token}`,
  token,
  poll: extra?.poll ?? '5 millis',
  heartbeat: extra?.heartbeat ?? '50 millis',
  lease: extra?.lease ?? '10 seconds',
})

const makeDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()

  return { fs, path, root, directory: path.join(root, '.jj') }
})

const blockedFor = <A, E, R>(effect: Effect.Effect<A, E, R>, millis: number) => Effect.map(effect.pipe(Effect.timeoutOption(`${millis} millis`)), Option.isNone)

/** Wait until `count` tickets sit in the queue: the signal that every waiter has started waiting. */
const waitForQueue = (input: { readonly fs: FileSystem.FileSystem; readonly directory: string; readonly count: number }) =>
  Effect.gen(function* () {
    const queue = `${input.directory}/land.queue`
    const arrived = Effect.map(
      // A queue directory nobody can read yet holds no ticket.
      input.fs.readDirectory(queue).pipe(Effect.catchTag('PlatformError', () => Effect.succeed<ReadonlyArray<string>>([]))),
      tickets => tickets.length >= input.count,
    )
    // The watcher is armed before the first look, so a ticket written between the install and the look is still seen.
    const armed = yield* Deferred.make<void>()
    const reached = yield* Deferred.make<void>()
    yield* Effect.forkScoped(
      input.fs.watch(queue, { onReady: () => Deferred.doneUnsafe(armed, Effect.void) }).pipe(
        Stream.runForEach(() => Effect.flatMap(arrived, enough => (enough ? Deferred.succeed(reached, undefined) : Effect.void))),
        Effect.orElseSucceed(() => undefined),
      ),
    )
    yield* Deferred.await(armed)
    const settled = yield* Effect.timeoutOption(
      Effect.flatMap(arrived, enough => (enough ? Effect.void : Deferred.await(reached))),
      '10 seconds',
    )
    if (Option.isNone(settled)) return yield* Effect.die(new Error(`the queue never reached ${input.count} waiter(s)`))
  })

describe('land lock', () => {
  it.live(
    'serializes two lands: the second starts only after the first released',
    () =>
      Effect.gen(function* () {
        const { fs, path, directory, root } = yield* makeDirectory
        const events = yield* Ref.make<ReadonlyArray<string>>([])
        const record = (event: string) => Ref.update(events, all => [...all, event])
        const started = yield* Deferred.make<void>()
        const released = yield* Deferred.make<void>()
        const first = yield* Effect.forkChild(
          Effect.scoped(
            withLock(lockOptions(directory, 'first'), () =>
              Effect.gen(function* () {
                yield* record('first:start')
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(released)
                yield* record('first:end')
              }),
            ),
          ),
          { startImmediately: true },
        )
        yield* Deferred.await(started)
        assert.isTrue(
          yield* blockedFor(Effect.scoped(withLock(lockOptions(directory, 'second'), () => record('second:start'))), 150),
          'a second land cannot start while the first holds the lock',
        )
        assert.deepStrictEqual(yield* Ref.get(events), ['first:start'])
        yield* Deferred.succeed(released, undefined)
        yield* Fiber.join(first)
        yield* Effect.scoped(withLock(lockOptions(directory, 'second'), () => record('second:start')))
        assert.deepStrictEqual(yield* Ref.get(events), ['first:start', 'first:end', 'second:start'])
        assert.isFalse(yield* fs.exists(path.join(directory, 'land.lock')), 'the lock was released')
        assert.deepStrictEqual(yield* fs.readDirectory(path.join(directory, 'land.queue')), [], 'no ticket is left behind')
        yield* fs.remove(root, { recursive: true, force: true })
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'honours the queue: two waiters land one after the other, in ticket order',
    () =>
      Effect.gen(function* () {
        const { fs, directory, root } = yield* makeDirectory
        const events = yield* Ref.make<ReadonlyArray<string>>([])
        const record = (event: string) => Ref.update(events, all => [...all, event])
        const started = yield* Deferred.make<void>()
        const released = yield* Deferred.make<void>()
        const holder = yield* Effect.forkChild(
          Effect.scoped(
            withLock(lockOptions(directory, 'holder'), () =>
              Effect.gen(function* () {
                yield* record('holder')
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(released)
              }),
            ),
          ),
          { startImmediately: true },
        )
        yield* Deferred.await(started)
        const bbb = yield* Effect.forkChild(Effect.scoped(withLock(lockOptions(directory, 'bbb'), () => record('bbb'))), { startImmediately: true })
        // The holder's own ticket is still in the queue, so two tickets are the holder and bbb. Start ccc only once bbb's
        // ticket exists, so bbb's ticket is ordered before ccc's and ccc cannot claim the lock while bbb has no ticket.
        yield* waitForQueue({ fs, directory, count: 2 })
        const ccc = yield* Effect.forkChild(Effect.scoped(withLock(lockOptions(directory, 'ccc'), () => record('ccc'))), { startImmediately: true })
        // Both waiters hold a ticket before the holder releases: their order is decided from here on.
        yield* waitForQueue({ fs, directory, count: 3 })
        yield* Deferred.succeed(released, undefined)
        yield* Fiber.join(holder)
        yield* Fiber.join(bbb)
        yield* Fiber.join(ccc)
        assert.deepStrictEqual(yield* Ref.get(events), ['holder', 'bbb', 'ccc'])
        yield* fs.remove(root, { recursive: true, force: true })
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'reclaims a lock whose heartbeat stopped for longer than the lease',
    () =>
      Effect.gen(function* () {
        const { fs, path, directory, root } = yield* makeDirectory
        const lock = path.join(directory, 'land.lock')
        yield* fs.makeDirectory(lock, { recursive: true })
        // A holder that died 100 s ago: its lease (10 s) is long gone, read off the clock the lock itself reads.
        const diedAt = (yield* Clock.currentTimeMillis) - 100_000
        yield* fs.writeFileString(path.join(lock, 'owner.json'), JSON.stringify({ token: 'ghost', label: 'land ghost', startedAt: 0, heartbeatAt: diedAt }))
        const ran = yield* Ref.make(false)
        yield* Effect.scoped(withLock(lockOptions(directory, 'next'), () => Ref.set(ran, true)))
        assert.isTrue(yield* Ref.get(ran), 'the stale lock was reclaimed and the land ran')
        assert.isFalse(yield* fs.exists(lock))
        yield* fs.remove(root, { recursive: true, force: true })
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'never deletes a lock it cannot read while its heartbeat could still be alive',
    () =>
      Effect.gen(function* () {
        const { fs, path, directory, root } = yield* makeDirectory
        const lock = path.join(directory, 'land.lock')
        yield* fs.makeDirectory(lock, { recursive: true })
        yield* fs.writeFileString(path.join(lock, 'owner.json'), 'not json at all')
        const ran = yield* Ref.make(false)
        assert.isTrue(
          yield* blockedFor(Effect.scoped(withLock(lockOptions(directory, 'waiter'), () => Ref.set(ran, true))), 200),
          'a fresh lock with an unreadable owner blocks the land',
        )
        assert.isFalse(yield* Ref.get(ran))
        assert.isTrue(yield* fs.exists(lock), 'the lock is left for a human, never deleted on doubt')
        yield* fs.remove(lock, { recursive: true, force: true })
        yield* Effect.scoped(withLock(lockOptions(directory, 'waiter'), () => Ref.set(ran, true)))
        assert.isTrue(yield* Ref.get(ran), 'once the lock is gone, the waiter lands')
        yield* fs.remove(root, { recursive: true, force: true })
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
