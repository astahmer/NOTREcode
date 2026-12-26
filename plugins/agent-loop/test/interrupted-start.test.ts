import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { configSet } from '@notrecode/config/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsList, runsStart } from '@notrecode/runs'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber } from 'effect'
import { agentRun, turnRunKind } from '../src/index.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'
const route = { model, account: null, effort: 'high' as const }
const say = (text: string) => ({ parts: [{ _tag: 'Text' as const, text }] })

const holdFirstModelRouteSet = (reached: Deferred.Deferred<void>) => {
  let held = false
  return definePlugin({
    id: 'fixture-hold-config-set',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(configSet).around({
        name: 'hold',
        wrap: next => input =>
          input.key === 'agent-loop.modelRoute' && !held
            ? Effect.gen(function* () {
                held = true
                yield* Deferred.succeed(reached, undefined)
                return yield* Effect.never
              })
            : next(input),
      }),
    ]),
  })
}

const holdFirstTurnStart = (entered: Deferred.Deferred<void>) => {
  let held = false
  return definePlugin({
    id: 'fixture-hold-runs-start',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsStart).around({
        name: 'hold',
        wrap: next => input =>
          input.kind === turnRunKind && !held
            ? Effect.gen(function* () {
                held = true
                yield* Deferred.succeed(entered, undefined)
                return yield* Effect.never
              })
            : next(input),
      }),
    ]),
  })
}

describe('a turn interrupted before its run is recorded', () => {
  it.live(
    'gives the thread back: the next message starts its own turn and completes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            agentLoop: { defaultModel: model },
            plugins: [holdFirstModelRouteSet(reached)],
            turns: [() => ({ text: ['answered'] })],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'interrupted start' })
            const first = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, route, message: say('first'), wait: true }))
            yield* Deferred.await(reached)
            yield* Fiber.interrupt(first)

            const second = yield* kernel.invoke(agentRun, { threadId: thread.id, route, message: say('second'), wait: true })
            const runs = yield* kernel.invoke(runsList, { threadId: thread.id })

            assert.strictEqual(second.started, true)
            assert.strictEqual(second.state, 'completed')
            assert.lengthOf(runs, 1)
            assert.deepInclude(runs[0], { runId: second.runId, state: 'completed' })
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a call that joins does not free the claim another call holds',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const entered = yield* Deferred.make<void>()
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            agentLoop: { defaultModel: model },
            plugins: [holdFirstTurnStart(entered)],
            turns: [() => ({ text: ['answered'] })],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'joining does not release' })
            const runId = 'run-held-by-first-call'
            const first = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, route, message: say('first'), runId, wait: false }))
            yield* Deferred.await(entered)

            const joined = yield* kernel.invoke(agentRun, { threadId: thread.id, route, message: say('second'), runId, wait: false })
            assert.strictEqual(joined.started, false)
            assert.strictEqual(joined.state, 'queued')
            assert.strictEqual(joined.runId, runId)

            const third = yield* kernel.invoke(agentRun, { threadId: thread.id, route, message: say('third'), wait: false })
            assert.strictEqual(third.started, false)
            assert.strictEqual(third.state, 'queued')
            assert.strictEqual(third.runId, runId)
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId: thread.id }), 0)

            yield* Fiber.interrupt(first)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
