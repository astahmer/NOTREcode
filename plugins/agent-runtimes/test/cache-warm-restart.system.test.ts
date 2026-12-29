import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { agentExternalPlanCheck } from '@notrecode/agent-runtime-contracts/accounts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsRecord } from '@notrecode/runs/contracts'
import { usageRequests } from '@notrecode/usage/contracts'
import { Clock, Deferred, Effect, Option, Schedule, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { readCacheWarm } from '../src/cache-warm-facts.ts'
import { cacheWarmStep } from '../src/external-receipt.ts'
import { McpGatewayServers } from '../src/index.ts'
import { leasedAs, live, scratch, session, threadWith } from './harness.ts'

type Spawner = ChildProcessSpawner.ChildProcessSpawner['Service']

const argsOf = (command: ChildProcess.Command): ReadonlyArray<string> => (ChildProcess.isStandardCommand(command) ? command.args.map(String) : [])

/** The keep-warm ping is the one command that saves nothing: `--no-session-persistence`. */
const isPing = (command: ChildProcess.Command) => argsOf(command).includes('--no-session-persistence')

/**
 * A spawner that records each command a boot starts. A ping's exit completes `pinged`, so the case waits on the call
 * itself, not on a sleep. Every command runs through the real spawner.
 */
const watching = (into: Array<ChildProcess.Command>, real: Spawner, pinged: Deferred.Deferred<void>): Spawner =>
  ChildProcessSpawner.make(command =>
    Effect.gen(function* () {
      into.push(command)
      const handle = yield* real.spawn(command)
      if (isPing(command)) yield* Effect.forkDetach(Effect.andThen(handle.exitCode, Deferred.succeed(pinged, undefined)))

      return handle
    }),
  )

/**
 * The routing read a restored call makes first (`accounts.thread`): the thread stays on the one account the first boot
 * leased, on both boots. No plan limit.
 */
const routingOf = defineOperation({
  id: 'accounts.thread',
  kind: 'query',
  description: 'Fixture: the accounts a thread is routed to.',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({ accounts: Schema.Array(Schema.Struct({ kind: Schema.String, account: Schema.String, pinned: Schema.Boolean })) }),
})

const routingFixture = definePlugin({
  id: 'fixture-restart-routing',
  version: '1.0.0',
  operations: [routingOf, agentExternalPlanCheck],
  setup: Effect.succeed([
    contribute(routingOf).impl({
      name: 'fixture',
      strength: 'normal',
      run: () => Effect.succeed({ accounts: [{ kind: 'claude', account: 'acct-1', pinned: false }] }),
    }),
    contribute(agentExternalPlanCheck).impl({ name: 'fixture', strength: 'normal', run: () => Effect.succeed({ stop: null, nextCheckMs: 600_000 }) }),
  ]),
})

/** The keep-warm wait is due at 90% of its hour: 54 minutes after the cache's last read. 55 minutes ahead makes it overdue. */
const shiftMs = 55 * 60_000

/** The real clock moved `shiftMs` ahead, for the second boot only. */
const shiftedClock = Clock.clockWith(real =>
  Effect.succeed(
    // The real clock's methods stay as they are (sleep, monotonic time); only the wall-clock reads move.
    Object.assign(Object.create(real), {
      currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe() + shiftMs,
      currentTimeMillis: Effect.map(real.currentTimeMillis, time => time + shiftMs),
      currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe() + BigInt(shiftMs) * 1_000_000n,
      currentTimeNanos: Effect.map(real.currentTimeNanos, time => time + BigInt(shiftMs) * 1_000_000n),
    }),
  ),
)

describe('the keep-warm wait a restart re-arms', () => {
  live(
    'a restart re-arms the wait of a turn the last boot left, and makes its one call on the same session',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const gateway = McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined } })
        const boot = {
          ...dirs,
          mode: 'claude' as const,
          config: true,
          // No launch niceness: the restored call starts its CLI the way the turn did.
          runtimeOptions: { launchPriority: null },
          mcpGateway: gateway,
          plugins: [leasedAs('acct-1'), routingFixture],
        }

        // First boot: a turn on a leased account journals its facts; the boot closes with no call made.
        const firstStarts: Array<ChildProcess.Command> = []
        const firstPinged = yield* Deferred.make<void>()
        const first = yield* session(
          { ...boot, spawner: real => watching(firstStarts, real, firstPinged) },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('say hello cache-call:4/0/60000')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.strictEqual(started.state, 'completed', 'the first boot ran its turn')
            const record = yield* kernel.invoke(runsRecord, { runId: started.runId })
            const facts = Option.getOrThrow(readCacheWarm(record.entries.find(entry => entry.name === cacheWarmStep)?.data ?? null))

            return { threadId, sessionId: facts.sessionId }
          }),
        )
        assert.strictEqual(firstStarts.filter(isPing).length, 0, 'the first boot made no keep-warm call')

        // Second boot on the same home, 55 minutes later: the wait is overdue, so its call goes out at once.
        const restartStarts: Array<ChildProcess.Command> = []
        const restartPinged = yield* Deferred.make<void>()
        const shifted = yield* shiftedClock
        // The clock is set around the whole boot: the restore runs in the plugin's setup, which the boot builds.
        const rows = yield* session(
          { ...boot, spawner: real => watching(restartStarts, real, restartPinged) },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const called = yield* Deferred.await(restartPinged).pipe(Effect.timeoutOption(20_000))
            assert.isTrue(Option.isSome(called), 'the restart made its keep-warm call (none within 20 s of the second boot)')
            // The usage row is written once the call's process has returned: retry the read until it is there.

            return yield* kernel.invoke(usageRequests, { purpose: 'cache-warm', thread: first.threadId, from: 0, limit: 50 }).pipe(
              Effect.map(page => page.requests),
              Effect.flatMap(requests => (requests.length > 0 ? Effect.succeed(requests) : Effect.fail('no cache-warm row yet'))),
              // Spaced and bounded: 200 tries, 20 ms apart, at most about 4 s.
              Effect.retry({ schedule: Schedule.spaced('20 millis'), times: 200 }),
            )
          }),
        ).pipe(Effect.provideService(Clock.Clock, shifted))

        const pings = restartStarts.filter(isPing)
        assert.strictEqual(pings.length, 1, 'exactly one keep-warm call started on the restart')
        assert.strictEqual(restartStarts.length, 1, 'the restart started nothing but that call')
        assert.include(argsOf(pings[0]!), first.sessionId, 'the call resumes the session the turn left')
        assert.strictEqual(rows.length, 1, 'one cache-warm usage row on the thread')
      }),
    60_000,
  )
})
