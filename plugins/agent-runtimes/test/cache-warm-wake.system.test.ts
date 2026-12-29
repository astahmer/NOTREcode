import { assert, describe } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsRecord } from '@notrecode/runs/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Deferred, Effect, FileSystem, Option, Queue } from 'effect'
import type { ChildProcess } from 'effect/process'
import { readCacheWarm } from '../src/cache-warm-facts.ts'
import { cacheWarmStep } from '../src/external-receipt.ts'
import { McpGatewayServers } from '../src/index.ts'
import {
  argsOf,
  filesOf,
  isPing,
  leasedAs,
  live,
  movableClock,
  reapedAtEnd,
  routingFixture,
  scratch,
  session,
  sessionKeeper,
  shiftedClock,
  shim,
  turn,
  wakesUntil,
  watching,
  type Scratch,
  type SessionOptions,
} from './harness.ts'

/**
 * One boot of a warm Claude Code home. Every command the boot starts is recorded in `starts`; `pinged` completes when a
 * keep-warm call exits, so a case waits on that call rather than on a sleep.
 */
const warmBoot = (
  dirs: Scratch,
  claude: string,
  starts: Array<ChildProcess.Command>,
  pinged: Deferred.Deferred<void>,
  plugins: NonNullable<SessionOptions['plugins']>,
): SessionOptions => ({
  ...dirs,
  mode: 'claude',
  keepers: true,
  claudeBinary: claude,
  runtimeOptions: { claudeSessions: true, launchPriority: null },
  mcpGateway: McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined } }),
  plugins,
  spawner: real => watching(starts, real, pinged),
})

/** The prompt each answer of the fake CLI names, and the tokens each of its results says were written. */
const promptTokens = 60_000
const answerTokens = 5

/** The fake CLI: its background task ends when its task gate file is written, and the CLI then starts a turn of its own. */
const warmShim = (dirs: Scratch, files: Effect.Success<ReturnType<typeof filesOf>>) =>
  shim(dirs, 'warm', {
    FAKE_WARM_GATE: files.gate,
    FAKE_WARM_INPUTS: files.inputs,
    FAKE_WARM_INTERRUPTS: files.interrupts,
    FAKE_CLI_SPAWNS: files.spawns,
    FAKE_WARM_TASK_GATE: files.tasks,
    FAKE_WARM_PROMPT: String(promptTokens),
    FAKE_WARM_REPORT_USAGE: '1',
  })

/** The facts a run journaled under `external-cache-warm`, or none when it journaled none. */
const factsOf = (runId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const record = yield* kernel.invoke(runsRecord, { runId })

    return readCacheWarm(record.entries.findLast(entry => entry.name === cacheWarmStep)?.data ?? null)
  })

/** The launching turn of a thread, with a background task the CLI ends later on its own. Returns what the wakes need. */
const launchTurn = (files: Effect.Success<ReturnType<typeof filesOf>>, dirs: Scratch, message: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const fs = yield* FileSystem.FileSystem
    const thread = yield* kernel.invoke(threadsCreate, { title: 'a wake arms its call' })
    yield* fs.writeFileString(files.gate, '')
    const ended = yield* turn(thread.id, message)
    assert.strictEqual(ended.state, 'completed', ended.reason ?? '')
    // The gate stays: the warm CLI holds each result until it exists, and a keep-warm ping later needs its result to pass.
    yield* sessionKeeper(dirs.home)

    return { threadId: thread.id, ended }
  })

/** Waits until the CLI has started `count` wake turns of its own and each has ended; returns their run ids, oldest first. */
const wakesEnded = (threadId: string, count: number) =>
  wakesUntil(threadId, now => now.wakes.length >= count && now.open.length === 0).pipe(Effect.map(now => now.wakes.map(wake => wake.runId)))

describe('a wake turn arms its keep-warm call', () => {
  // 12: a wake turn that ends well journals its facts under its own run, carrying the launching run in `launchedBy`.
  live(
    'a wake turn journals its facts under its own run, with the launching run in launchedBy, and makes no call yet',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* reapedAtEnd(dirs.home)
        const files = yield* filesOf(dirs)
        const claude = yield* warmShim(dirs, files)
        const starts: Array<ChildProcess.Command> = []
        const pinged = yield* Deferred.make<void>()
        const fs = yield* FileSystem.FileSystem
        const out = yield* session(
          warmBoot(dirs, claude, starts, pinged, [leasedAs('acct-1'), routingFixture]),
          Effect.gen(function* () {
            const launch = yield* launchTurn(files, dirs, 'start BACKGROUND task')
            yield* fs.writeFileString(files.tasks, '')
            const [wake] = yield* wakesEnded(launch.threadId, 1)
            const wakeFacts = Option.getOrThrow(yield* factsOf(wake!))
            const launchFacts = Option.getOrThrow(yield* factsOf(launch.ended.runId))

            return { launch: launch.ended.runId, wake: wakeFacts, launchFacts }
          }),
        )
        assert.strictEqual(out.wake.runId.startsWith('wake-'), true, 'the facts are journaled under the wake run')
        assert.strictEqual(out.wake.launchedBy, out.launch, 'the launching run stays in launchedBy')
        // The next request sends the last answer too, so the size a call is judged by holds it.
        assert.deepStrictEqual([out.launchFacts.promptTokens, out.wake.promptTokens], [promptTokens + answerTokens, promptTokens + answerTokens])
        assert.strictEqual(starts.filter(isPing).length, 0, 'the wake makes no call in the boot: its wait is due an hour on')
      }),
    60_000,
  )

  // Two wakes in a row keep the first launch.
  live(
    'two wakes in a row keep the first launch in launchedBy',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* reapedAtEnd(dirs.home)
        const files = yield* filesOf(dirs)
        const claude = yield* warmShim(dirs, files)
        const starts: Array<ChildProcess.Command> = []
        const pinged = yield* Deferred.make<void>()
        const fs = yield* FileSystem.FileSystem
        const out = yield* session(
          warmBoot(dirs, claude, starts, pinged, [leasedAs('acct-1'), routingFixture]),
          Effect.gen(function* () {
            const launch = yield* launchTurn(files, dirs, 'start BACKGROUND2 tasks')
            yield* fs.writeFileString(files.tasks, '')
            yield* wakesEnded(launch.threadId, 1)
            yield* fs.writeFileString(`${files.tasks}-2`, '')
            const wakes = yield* wakesEnded(launch.threadId, 2)
            const second = Option.getOrThrow(yield* factsOf(wakes[1]!))

            return { launch: launch.ended.runId, second }
          }),
        )
        assert.strictEqual(out.second.launchedBy, out.launch, 'the second wake still names the first launch')
      }),
    60_000,
  )

  // Restart after a wake: the wake's wait is restored, and its one call goes out on the same session.
  live(
    'a restart after a wake restores its wait and makes one call on the wake session',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* reapedAtEnd(dirs.home)
        const files = yield* filesOf(dirs)
        const claude = yield* warmShim(dirs, files)
        const firstStarts: Array<ChildProcess.Command> = []
        const firstPinged = yield* Deferred.make<void>()
        const fs = yield* FileSystem.FileSystem
        const before = yield* session(
          warmBoot(dirs, claude, firstStarts, firstPinged, [leasedAs('acct-1'), routingFixture]),
          Effect.gen(function* () {
            const launch = yield* launchTurn(files, dirs, 'start BACKGROUND task')
            yield* fs.writeFileString(files.tasks, '')
            const [wake] = yield* wakesEnded(launch.threadId, 1)

            return Option.getOrThrow(yield* factsOf(wake!))
          }),
        )
        const restartStarts: Array<ChildProcess.Command> = []
        const restartPinged = yield* Deferred.make<void>()
        const shifted = yield* shiftedClock
        yield* session(
          warmBoot(dirs, claude, restartStarts, restartPinged, [leasedAs('acct-1'), routingFixture]),
          Effect.gen(function* () {
            const called = yield* Deferred.await(restartPinged).pipe(Effect.timeoutOption(20_000))
            assert.isTrue(Option.isSome(called), 'the restart made the wake wait call (none within 20 s of the second boot)')
          }),
        ).pipe(Effect.provideService(Clock.Clock, shifted))

        const pings = restartStarts.filter(isPing)
        assert.strictEqual(pings.length, 1, 'exactly one keep-warm call started on the restart')
        assert.include(argsOf(pings[0]!), before.sessionId, 'the call resumes the session the wake ran in')
      }),
    60_000,
  )

  // The arm proof, in one boot: the launch arms its wait, the real wake of the CLI arms its own, and once that wait is due
  // the wake's call goes out once, on the wake's session. The clock is moved inside the boot (harness.ts movableClock).
  live(
    'a wake turn arms its own keep-warm call: one call, on the wake session, once its wait is due',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* reapedAtEnd(dirs.home)
        const files = yield* filesOf(dirs)
        const claude = yield* warmShim(dirs, files)
        const starts: Array<ChildProcess.Command> = []
        const pinged = yield* Deferred.make<void>()
        const fs = yield* FileSystem.FileSystem
        const clock = yield* movableClock
        const out = yield* session(
          warmBoot(dirs, claude, starts, pinged, [leasedAs('acct-1'), routingFixture]),
          Effect.gen(function* () {
            const launch = yield* launchTurn(files, dirs, 'start BACKGROUND task')
            // The launch's own wait is published first; the wake's wait is the next one published.
            const launchWait = yield* Queue.take(clock.registrations).pipe(Effect.timeoutOption(20_000))
            assert.isTrue(Option.isSome(launchWait), 'the launch published its keep-warm wait (none within 20 s of the launch turn)')
            yield* fs.writeFileString(files.tasks, '')
            const [wake] = yield* wakesEnded(launch.threadId, 1)
            const wakeWait = yield* Queue.take(clock.registrations).pipe(Effect.timeoutOption(20_000))
            assert.isTrue(Option.isSome(wakeWait), 'the wake published its keep-warm wait (none within 20 s of the wake ending)')
            // Exactly one wait is held: the wake's. The wake's arm replaces the launch's wait under the same thread key (the
            // FiberMap in cli-cache-warm.ts), so the launch's sleep is interrupted and leaves the held set.
            const held = yield* clock.held
            assert.strictEqual(held, 1, 'exactly one keep-warm wait is held before the clock moves: the wake one')
            const wakeFacts = Option.getOrThrow(yield* factsOf(wake!))
            yield* clock.advance
            const called = yield* Deferred.await(pinged).pipe(Effect.timeoutOption(20_000))
            assert.isTrue(Option.isSome(called), 'the wake call went out (none within 20 s of moving the clock)')

            return { launch: launch.ended.runId, wake: wakeFacts }
          }),
        ).pipe(Effect.provideService(Clock.Clock, clock.clock))

        const pings = starts.filter(isPing)
        assert.strictEqual(out.wake.launchedBy, out.launch, 'the wake names the launching run')
        assert.strictEqual(pings.length, 1, 'exactly one keep-warm call started: the launch wait sends nothing, the wake wait sends once')
        assert.include(argsOf(pings[0]!), out.wake.sessionId, 'the call resumes the session of the wake facts')
      }),
    60_000,
  )
})
