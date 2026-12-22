import { assert, describe } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Deferred, Effect, Fiber, Schedule } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { claudeCodeProtocol } from '../src/index.ts'
import { KeeperTurns } from '../src/keeper/turns.ts'
import { runExternalProcess } from '../src/process.ts'
import { keeperOf, live, scratch, spawns } from './harness.ts'

/**
 * #58 part 2: a serve handover marked while a turn's keeper was still starting missed that turn (it was only held once
 * the keeper listened), so the old drive's exit stopped the CLI and the next drive found it killed by a signal.
 */
describe('a hand-over while the keeper starts', () => {
  live(
    'leaves the CLI running when the drive goes away',
    () =>
      Effect.gen(function* () {
        const host = yield* Host
        const real = yield* ChildProcessSpawner.ChildProcessSpawner
        // The server hands its turns over while the keeper process is being spawned: inside `KeeperClient.start`.
        const spawner = ChildProcessSpawner.make(command => Effect.andThen(Effect.sync(KeeperTurns.handOver), real.spawn(command)))
        const dirs = yield* scratch
        const runId = 'handover-during-start'
        const attached = yield* Deferred.make<number>()
        const drive = yield* Effect.forkChild(
          runExternalProcess(spawner, {
            binary: process.execPath,
            extraArgs: [dirs.fakeCli, '--fake-hang'],
            cwd: dirs.workspace,
            environment: {},
            protocol: claudeCodeProtocol,
            prompt: 'work',
            sessionId: null,
            model: null,
            exportDir: null,
            approvalMode: 'ask',
            register: started => void Deferred.doneUnsafe(attached, Effect.succeed(started.pid ?? 0)),
            unregister: () => undefined,
            onEvents: () => Effect.void,
            keeper: { home: dirs.workspace, runId, account: null, cleanup: [], attachTimeoutMs: 10_000, authorize: Effect.void },
          }),
        )
        const record = yield* keeperOf(dirs.workspace, runId)
        yield* Effect.addFinalizer(() =>
          Effect.andThen(
            host.signalGroup({ pid: record.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore),
            host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore),
          ),
        )
        yield* Deferred.await(attached)
        // The old server's drive leaves the turn, as a draining serve does.
        yield* Fiber.interrupt(drive)
        // A kill would land within the keeper's escalation: give it that long to show up.
        const stillAlive = yield* host
          .isAlive(record.childPid ?? 0)
          .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: alive => alive }), Effect.timeoutOption('4 seconds'))
        assert.isTrue(stillAlive._tag === 'None', 'the drive stopped the CLI of a turn this server handed over')
      }),
    spawns(2),
  )
})
