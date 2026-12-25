import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Duration, Effect, Fiber, FileSystem, Option, type PlatformError, Ref } from 'effect'
import { captureProcess, type OutputCut } from '../src/bounded-output.ts'
import { type Slots, ToCompletion } from '../src/command-to-completion.ts'

/**
 * Owner 2026-12-22: a background fetch was cut mid-write twice in one night and left a stale `packed-refs.lock` behind,
 * which blocks every jj write in the shared repository and the landing queue. A command that writes refs must not be
 * killed because the caller that asked for it went away (a newer landing event, a client that left, a scope closing), and
 * two callers on one repository must share one run instead of starting a second that fights the first for its lock.
 *
 * The command here stands in for `git fetch`: it writes the first half of a ref, waits, then the second half — the same
 * window in which a killed `git` leaves `packed-refs.lock`. Waits are readiness signals (the file the command wrote, the
 * key a caller claimed) or a bounded wait for one, never a fixed sleep.
 */

/** What `captureProcess` takes, so a fixture's literal `timeout` stays a duration and not a widened string. */
interface Command {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly timeout: Duration.Input
  readonly maxBytes: number
}

/** Writes `half` at once, then `-done` 400 ms later: a process killed in between leaves the first half behind. */
const writeInTwoHalves = (file: string): Command => ({
  command: 'sh',
  args: ['-c', 'printf half > "$1"; sleep 0.4; printf %s -done >> "$1"', 'sh', file],
  timeout: '10 seconds',
  maxBytes: 1024,
})

/** Appends `x` at once and `y` after 400 ms: a file that ends up `xy` was written by one run, `xyxy` by two. */
const countedRun = (file: string): Command => ({
  command: 'sh',
  args: ['-c', 'printf x >> "$1"; sleep 0.4; printf y >> "$1"', 'sh', file],
  timeout: '10 seconds',
  maxBytes: 1024,
})

/**
 * Checks again, spaced out, until it holds or the tries run out: the signal ends it, and the tries only bound a case that
 * proves an absence (a command a caller did cut never finishes).
 */
const untilTrue = (check: Effect.Effect<boolean>, tries = 150): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (yield* check) return true
    if (tries <= 0) return false
    return yield* untilTrue(check, tries - 1).pipe(Effect.delay('20 millis'))
  })

/** Waits for a file to hold `expected`, as a signal: the command said it got there by writing it. */
const untilContent = (file: string, expected: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* untilTrue(
      fs.readFileString(file).pipe(
        Effect.orElseSucceed(() => ''),
        Effect.map(text => text === expected),
      ),
    )
  })

/** Waits for a key to be claimed: from then on a second caller joins that run. */
const untilClaimed = <A, E>(slots: Slots<A, E>, key: string): Effect.Effect<boolean> => untilTrue(Ref.get(slots).pipe(Effect.map(map => map.has(key))))

describe('a command that writes the repository runs to completion', () => {
  it.live('a caller that goes away does not kill the write it started', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'to-completion-' })
      const file = `${dir}/refs`
      const caller = yield* ToCompletion.run(captureProcess(writeInTwoHalves(file))).pipe(Effect.forkChild)
      // The write has started and half the ref is on disk: this is the window a killed `git` locks the repository in.
      assert.isTrue(yield* untilContent(file, 'half'), 'the command started')
      yield* Fiber.interrupt(caller)
      // The caller is gone; the command still reaches its own end, which is the whole point.
      assert.isTrue(yield* untilContent(file, 'half-done'), 'the write ran to its end although its caller left')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('the same command cut by its caller directly is killed mid-write, which is what leaves the lock', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'to-completion-cut-' })
      const file = `${dir}/refs`
      const caller = yield* captureProcess(writeInTwoHalves(file)).pipe(Effect.forkChild)
      assert.isTrue(yield* untilContent(file, 'half'), 'the command started')
      yield* Fiber.interrupt(caller)
      // The interrupt ends the child (the spawner kills it and waits for its exit): what it wrote before is all there is.
      assert.strictEqual(yield* fs.readFileString(file), 'half', 'a caller cutting the command kills it between the two halves')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('callers that arrive together on one key run the command once, and both get its result', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'to-completion-shared-' })
      const file = `${dir}/refs`
      const slots = yield* ToCompletion.slots<void, PlatformError.PlatformError | OutputCut>()
      const run = captureProcess(countedRun(file)).pipe(Effect.asVoid)
      const first = yield* ToCompletion.shared(slots, 'repo', run).pipe(Effect.forkChild)
      assert.isTrue(yield* untilClaimed(slots, 'repo'), 'the first caller claimed the key')
      const second = yield* ToCompletion.shared(slots, 'repo', run).pipe(Effect.forkChild)
      const [mine] = yield* Fiber.join(first)
      const [theirs, joined] = yield* Fiber.join(second)
      assert.isTrue(joined, 'the second caller joined the run instead of starting one')
      assert.isUndefined(mine)
      assert.isUndefined(theirs)
      assert.strictEqual(yield* fs.readFileString(file), 'xy', 'one run wrote the file, not two')
      // The key frees when the run ends, so the next caller starts a fresh command and does not join a finished one.
      const [, joinedAfter] = yield* ToCompletion.shared(slots, 'repo', run)
      assert.isFalse(joinedAfter, 'a caller after the end starts a fresh run')
      assert.strictEqual(yield* fs.readFileString(file), 'xyxy')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('a caller interrupted as it claims the key leaves no claim nobody runs', () =>
    Effect.gen(function* () {
      const slots = yield* ToCompletion.slots<void, PlatformError.PlatformError>()
      // Thirty callers, each cut at a slightly different point of taking the key: the claim and the run's start are one
      // step, so none of them can leave the key filled with a run nobody started.
      for (let round = 0; round < 30; round += 1) {
        const caller = yield* ToCompletion.shared(slots, 'repo', Effect.void).pipe(Effect.forkChild)
        yield* Fiber.interrupt(caller)
      }
      // If any round left a claim behind, this caller waits on a Deferred nobody completes and the test's budget fails it.
      const [, joined] = yield* ToCompletion.shared(slots, 'repo', Effect.void)
      const left = yield* Ref.get(slots)
      assert.isFalse(joined || left.size > 0, 'the key is answerable again after thirty interrupted claims')
      assert.isTrue(yield* untilTrue(Ref.get(slots).pipe(Effect.map(map => map.size === 0))), 'nothing is claimed at the end')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('one key per repository: a write to one never waits on another', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'to-completion-keys-' })
      const slots = yield* ToCompletion.slots<void, PlatformError.PlatformError | OutputCut>()
      const first = yield* ToCompletion.shared(slots, '/one', captureProcess(countedRun(`${dir}/one`)).pipe(Effect.asVoid)).pipe(Effect.forkChild)
      assert.isTrue(yield* untilClaimed(slots, '/one'))
      // A second repository's write starts at once and finishes while the first is still writing.
      const [, joinedOther] = yield* ToCompletion.shared(slots, '/two', captureProcess(countedRun(`${dir}/two`)).pipe(Effect.asVoid))
      assert.isFalse(joinedOther, 'another repository is its own key')
      assert.strictEqual(yield* fs.readFileString(`${dir}/two`), 'xy')
      yield* Fiber.join(first)
      assert.strictEqual(yield* fs.readFileString(`${dir}/one`), 'xy')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('a failure reaches every caller waiting on the shared run', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const slots = yield* ToCompletion.slots<void, string>()
      const failing = Effect.andThen(Deferred.await(gate), Effect.fail('the remote refused'))
      const first = yield* ToCompletion.shared(slots, 'repo', failing).pipe(Effect.forkChild)
      assert.isTrue(yield* untilClaimed(slots, 'repo'), 'the failing run claimed the key')
      const second = yield* ToCompletion.shared(slots, 'repo', failing).pipe(Effect.forkChild)
      yield* Deferred.succeed(gate, undefined)
      assert.deepStrictEqual(
        [
          yield* Effect.flip(Fiber.join(first).pipe(Effect.map(([value]) => value))),
          yield* Effect.flip(Fiber.join(second).pipe(Effect.map(([value]) => value))),
        ],
        ['the remote refused', 'the remote refused'],
      )
    }).pipe(Effect.scoped),
  )

  it.live('a deadline ends the wait and leaves the write to finish', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'to-completion-within-' })
      const gate = yield* Deferred.make<void>()
      const file = `${dir}/refs`
      const write = Effect.andThen(Deferred.await(gate), fs.writeFileString(file, 'done'))
      assert.isTrue(Option.isNone(yield* ToCompletion.within(write, '20 millis')), 'the caller stopped waiting')
      yield* Deferred.succeed(gate, undefined)
      assert.isTrue(yield* untilContent(file, 'done'), 'the write went on')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )
})
