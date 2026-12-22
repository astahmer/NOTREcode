import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { runsList } from '@notrecode/runs'
import { Deferred, Effect, Fiber, Option, Ref, Schema } from 'effect'
import { agentRun, turnRunKind } from '../src/index.ts'
import { scratch, session, settled } from './harness.ts'

/**
 * A process that dies while a tool runs leaves a call nobody knows the outcome of. The turn that resumes repeats it
 * only when a second run changes nothing (a query, an `idempotent` write); any other call may already have happened, so
 * the model reads that instead and decides.
 */

const model = 'scripted/default'
const Done = Schema.Struct({ done: Schema.Boolean })

const push = defineOperation({ id: 'cut.push', kind: 'mutation', description: 'Publishes once per call.', input: Schema.Struct({}), output: Done })
const look = defineOperation({ id: 'cut.look', kind: 'query', description: 'Reads.', input: Schema.Struct({}), output: Done })
const assign = defineOperation({
  id: 'cut.assign',
  kind: 'mutation',
  idempotent: true,
  description: 'Sets a whole value.',
  input: Schema.Struct({}),
  output: Done,
})

/** Each tool counts the call, then holds it when `hold` is set: the effect happened, its result never arrives. */
const cutTools = (options: { readonly ran: Ref.Ref<number>; readonly reached: Deferred.Deferred<void>; readonly hold: boolean }) => {
  const run = () =>
    Effect.gen(function* () {
      yield* Ref.update(options.ran, count => count + 1)
      yield* Deferred.succeed(options.reached, undefined)
      if (options.hold) return yield* Effect.never

      return { done: true }
    })
  return definePlugin({
    id: 'fixture-cut-tools',
    version: '1.0.0',
    operations: [push, look, assign],
    setup: Effect.succeed([
      contribute(push).impl({ name: 'push', run }),
      contribute(look).impl({ name: 'look', run }),
      contribute(assign).impl({ name: 'assign', run }),
    ]),
  })
}

/**
 * Cuts a turn off while `operation` runs, boots again on the same home and returns how often it ran and what the model
 * read. With `envelope`, the agent asks before every change and a person approved this one ahead of time.
 */
const cutOffDuring = (operation: { readonly id: string }, options: { readonly envelope: boolean } = { envelope: false }) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const ran = yield* Ref.make(0)
    const reached = yield* Deferred.make<void>()
    const common = {
      home: dirs.home,
      workspace: dirs.workspace,
      agentLoop: {
        defaultModel: model,
        agents: [{ id: 'default', model, tools: [operation.id], approvalMode: options.envelope ? ('ask' as const) : ('inherit' as const) }],
      },
    }
    const held = yield* session(
      { ...common, turns: [{ toolCalls: [{ name: operation.id.replace('.', '_'), params: {} }] }], plugins: [cutTools({ ran, reached, hold: true })] },
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'cut off' })
          if (options.envelope) yield* kernel.invokeEncoded('envelopes.create', { threadId: thread.id, scope: { operations: [operation.id] } })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Do it.' }] })
          const running = yield* kernel.invoke(agentRun, { threadId: thread.id }).pipe(Effect.forkScoped)
          yield* Deferred.await(reached)
          const [run] = yield* kernel.invoke(runsList, { kind: turnRunKind, threadId: thread.id, limit: 1 })
          yield* Fiber.interrupt(running)

          return { threadId: thread.id, runId: Option.getOrThrow(Option.fromUndefinedOr(run)).runId }
        }),
      ),
    )

    return yield* session(
      { ...common, turns: [{ text: ['Finished.'] }], plugins: [cutTools({ ran, reached, hold: false })] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const end = yield* settled(held.runId)
        const page = yield* kernel.invoke(messagesList, { thread: held.threadId, limit: 100 })
        const results = page.messages.flatMap(message => message.parts).flatMap(part => (part._tag === 'ToolResult' ? [part] : []))

        return { state: end.state, ran: yield* Ref.get(ran), results: results.map(part => ({ isError: part.isError, text: JSON.stringify(part.output) })) }
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

// Two boots of the whole profile per test (migrations, every built-in, a recovery pass).
const twoBoots = 30_000

describe('a tool call cut off by the end of its process', () => {
  it.live(
    'a write is not repeated: the model reads that it may have happened, and the turn goes on',
    () =>
      Effect.gen(function* () {
        const after = yield* cutOffDuring(push)
        assert.strictEqual(after.ran, 1, 'the write ran once, before the restart')
        assert.strictEqual(after.state, 'completed')
        assert.strictEqual(after.results.length, 1)
        assert.isTrue(after.results[0]?.isError)
        assert.include(after.results[0]?.text ?? '', 'may already have happened')
      }),
    twoBoots,
  )

  it.live(
    'a write an approval envelope let through is not repeated either',
    () =>
      Effect.gen(function* () {
        const after = yield* cutOffDuring(push, { envelope: true })
        assert.strictEqual(after.ran, 1, 'the approval covered one write, not a second after the restart')
        assert.strictEqual(after.state, 'completed')
        assert.include(after.results[0]?.text ?? '', 'may already have happened')
      }),
    twoBoots,
  )

  for (const operation of [look, assign])
    it.live(
      `${operation.id} is safe to repeat, so it runs again and the model reads its result`,
      () =>
        Effect.gen(function* () {
          const after = yield* cutOffDuring(operation)
          assert.strictEqual(after.ran, 2)
          assert.strictEqual(after.state, 'completed')
          assert.deepStrictEqual(after.results, [{ isError: false, text: '{"done":true}' }])
        }),
      twoBoots,
    )
})
