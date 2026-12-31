import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsList } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect } from 'effect'
import { agentRun } from '../src/index.ts'
import { scratch, session, settled } from './harness.ts'

it.live('agent.run recognises a completed turn after restart before the kernel could save its answer', () =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const options = { ...dirs, turns: [{ text: ['answered'] }], agentLoop: { defaultModel: 'scripted/default' } }
    const started = yield* Deferred.make<string>()
    const holdAnswer = definePlugin({
      id: 'fixture-hold-run-answer',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(agentRun).around({
          name: 'hold-answer',
          wrap: next => input =>
            Effect.flatMap(next(input), run => Effect.andThen(Deferred.succeed(started, run.runId), Effect.never)),
        }),
      ]),
    })
    const idempotencyKey = 'press-0001'
    const { threadId, runId } = yield* session(
      { ...options, plugins: [holdAnswer] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'retry' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'hello' }] })
        yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, idempotencyKey }), { startImmediately: true })
        const first = yield* Deferred.await(started)
        assert.strictEqual((yield* settled(first)).state, 'completed')

        // Closing this session interrupts the invocation while its answer is still held.
        return { threadId: thread.id, runId: first }
      }),
    )
    yield* session(
      options,
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const retry = yield* kernel.invoke(agentRun, { threadId, idempotencyKey })
        assert.strictEqual(retry.runId, runId)
        assert.lengthOf(yield* kernel.invoke(runsList, { kinds: ['agent.turn'], threadId }), 1)
      }),
    )
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
)
