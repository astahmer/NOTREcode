import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Host } from '@notrecode/host'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet, runsResume } from '@notrecode/runs'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schedule } from 'effect'
import { KeeperTurns } from '../src/keeper/turns.ts'
import { gone, keeperOf, scratch, session } from './harness.ts'

/**
 * Incident 2026-12-20 22:29: a code handover of :7340 moved no Vibe turn to the successor. Vibe writes its report file
 * into a directory the attempt owned, so its CLI never ran under a keeper; the draining server waited 15 min for four Vibe
 * turns, its cap interrupted them (killing their CLIs), and the successor settled each as "delivery uncertain".
 */
describe('a Vibe turn across a serve handover', () => {
  it.live(
    'runs under a keeper, outlives the drive that handed it over, and the next server reads its report',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const host = yield* Host
        const runId = WallClock.randomId()
        // The old server hands its turns over and stops while the CLI still works: its scope closes, as `serve` does.
        const cli = yield* session(
          { ...dirs, mode: 'vibe-hang', keepers: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'vibe across a handover' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'work' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'vibe', runId })
            const record = yield* keeperOf(dirs.home, runId)
            KeeperTurns.handOver()

            return record.childPid ?? 0
          }).pipe(Effect.scoped),
        )
        yield* Effect.addFinalizer(() => host.signalGroup({ pid: cli, signal: 'SIGKILL' }).pipe(Effect.ignore))
        const stopped = yield* host
          .isAlive(cli)
          .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: alive => alive }), Effect.timeoutOption('3 seconds'))
        assert.isTrue(stopped._tag === 'None', 'the handed-over drive stopped the Vibe CLI')
        // The CLI ends between the two servers: on SIGTERM it writes its report and exits, as Vibe does.
        yield* host.signal({ pid: cli, signal: 'SIGTERM' })
        yield* gone(cli)
        const settled = yield* session(
          { ...dirs, mode: 'vibe-hang', keepers: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(runsResume, { runId })
            return yield* kernel.invoke(runsGet, { runId })
          }),
        )
        assert.strictEqual(settled.state, 'completed', settled.reason ?? '')
        assert.include(JSON.stringify(settled.output), 'vibe-sess-1')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )
})
