import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { EventBus, EventBuses } from '@notrecode/events-bus'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet, runsList, runsStart } from '@notrecode/runs'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { claudeCodeRuntime } from '../src/index.ts'
import { live, scratch, session, spawns, threadWith, withSession, withSpawner } from './harness.ts'

const refuseRuns = definePlugin({
  id: 'test-refuse-runs',
  version: '1.0.0',
  setup: Effect.succeed([contribute(runsStart).admit({ name: 'no-runs', guard: () => Effect.succeed(Verdict.deny('runs are paused for this test')) })]),
})

const headHoldsOnce = (reached: Deferred.Deferred<void>) =>
  Layer.effect(
    EventBus,
    Effect.map(EventBuses.inProcess(), bus => {
      let first = true
      return {
        ...bus,
        head: Effect.gen(function* () {
          if (!first) return yield* bus.head
          first = false
          yield* Deferred.succeed(reached, undefined)
          return yield* Effect.never
        }),
      }
    }),
  )

/**
 * A caller that does not wait (`agent.delegate`, a trigger) reads the run id `agent.run` answers as a started turn. The
 * run row must exist when the call answers: a refusal of `runs.start` is the caller's error, not a log line, and a
 * process that stops right after the answer still leaves a run that recovery drives.
 */
describe('an external turn started without waiting', () => {
  live(
    'a refused runs.start fails agent.run instead of answering started',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('start without waiting')
            const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId, agent: 'claude-code' }))
            assert.strictEqual(refused._tag, 'OperationDenied')
          }),
        { plugins: [refuseRuns] },
      ),
    spawns(0),
  )

  live(
    'the run row exists when agent.run answers',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('start without waiting')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
          const run = yield* kernel.invoke(runsGet, { runId: started.runId })
          assert.strictEqual(run.threadId, threadId)
        }),
      ),
    spawns(1),
  )

  // A fan-out (`swarm.run`, `agent.delegate`) journals each child under its own run: an external child that drops the
  // parent is missing from `runs.children`, so the run tree and the thread list never nest it under its coordinator.
  live(
    'the run row keeps the parent run the caller named',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('start as a child')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', parentRunId: 'fan-out-parent' })
          const run = yield* kernel.invoke(runsGet, { runId: started.runId })
          assert.strictEqual(run.parentRunId, 'fan-out-parent')
        }),
      ),
    spawns(1),
  )

  live(
    'an interrupted start at the bus head gives the thread to the next call',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        const claude = withSpawner(
          claudeCodeRuntime({ binary: process.execPath, args: [dirs.fakeCli] }),
          Layer.merge(NodeServices.layer, headHoldsOnce(reached)),
        )
        yield* session(
          { ...dirs, mode: 'protocols', plugins: [claude] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('interrupted at the bus head')
            const first = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId, agent: 'claude-code' }))
            yield* Deferred.await(reached)
            yield* Fiber.interrupt(first)

            const second = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.strictEqual(second.started, true)
            assert.strictEqual(second.state, 'completed')
            const runs = yield* kernel.invoke(runsList, { threadId, limit: 10 })
            assert.lengthOf(runs, 1)
          }),
        )
      }),
    spawns(1),
  )
})
