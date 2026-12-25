import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { local } from '@notrecode/runtime'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Ref, type Schema } from 'effect'
import { delegationPageTurnChildren, delegationThreadBackgroundJobs, delegationThreadSubagents } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

/** Counts the messages every `messages.list` hands out. */
const counting = (read: Ref.Ref<number>) =>
  definePlugin({
    id: 'fixture-message-count',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesList).around({
        name: 'count-messages',
        wrap: next => input => Effect.tap(next(input), page => Ref.update(read, count => count + page.messages.length)),
      }),
    ]),
  })

/** The delegation plugin on a scratch home, with the messages its reads were handed. */
const withDelegation = <A, E>(use: (read: Ref.Ref<number>) => Effect.Effect<A, E, Kernel>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-subagent-reads-' })
    const read = yield* Ref.make(0)
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: distribution => distribution.filter(entry => ['threads', 'runs', 'usage', 'catch-up', 'triggers'].includes(entry.id)),
      plugins: [delegationPlugin(), counting(read)],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))

    return yield* use(read).pipe(
      Effect.provideService(CurrentInvocation, human('alice', { correlationId: 'test' })),
      Effect.provide(runtime.pipe(Layer.provide(environment))),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** A thread holding this many plain messages. */
const plainThread = (length: number) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'plain' })
    yield* Effect.forEach(
      Array.from({ length }, (_, index) => `message ${index}`),
      value => kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: value }] }),
      { discard: true },
    )

    return thread.id
  })

describe("a thread's subagent list", () => {
  // 2026-12-24: every change of a thread read its newest 1,000 messages again to learn it had started no CLI subagent.
  it.live(
    'reads no more than the newest message of a thread that started no CLI subagent',
    () =>
      withDelegation(read =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* plainThread(20)
          yield* Ref.set(read, 0)
          const listed = yield* kernel.invoke(delegationThreadSubagents, { threadId })
          assert.strictEqual(listed.count, 0)
          assert.isAtMost(yield* Ref.get(read), 1)
        }),
      ),
    // Boots the local runtime.
    15_000,
  )
})

describe("a page of turns' subagents", () => {
  // 2026-12-24: every facts poll read a thread back to the oldest turn drawn, though it had started no CLI subagent.
  it.live(
    'reads only the newest message while the thread started no CLI subagent, and lists one that starts later',
    () =>
      withDelegation(read =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* plainThread(60)
          const page = Effect.gen(function* () {
            yield* Ref.set(read, 0)
            const rows = yield* kernel.invoke(delegationPageTurnChildren, { threadId, runIds: ['r-1'] })

            return { names: rows.map(row => row.name), read: yield* Ref.get(read) }
          })
          assert.deepStrictEqual(yield* page, { names: [], read: 1 })
          assert.deepStrictEqual(yield* page, { names: [], read: 1 }, 'the second read looks at nothing it looked at before')

          yield* kernel.invokeEncoded(messagesSend.id, {
            thread: threadId,
            parts: [
              { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r-1', step: 0 } },
              { _tag: 'ToolCall', callId: 'call-1', tool: 'Agent', input: { description: 'Count the apples' } },
              {
                _tag: 'Extension',
                kind: 'agent.subagent',
                data: { parent: 'call-1', activity: { _tag: 'Started', background: false, name: 'Count the apples', task: null, model: null } },
              },
            ],
          })
          // The marker sits behind the newest message by the time the page asks again.
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'after' }] })
          assert.deepStrictEqual((yield* page).names, ['Count the apples'])
          assert.deepStrictEqual((yield* page).names, ['Count the apples'], 'and keeps listing it')
        }),
      ),
    // Boots the local runtime.
    15_000,
  )
})

describe("a thread's background jobs", () => {
  // 2026-12-23: an open page asks after every tool call, and each time the newest 300 messages were read whole.
  it.live(
    'reads what came since the last look, and still sees a job start and end',
    () =>
      withDelegation(read =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* plainThread(40)
          const jobs = Effect.gen(function* () {
            yield* Ref.set(read, 0)
            const { rows } = yield* kernel.invoke(delegationThreadBackgroundJobs, { threadId })

            return { marks: rows.map(row => `${row.name} ${row.mark}`), read: yield* Ref.get(read) }
          })
          const send = (...parts: ReadonlyArray<Schema.Json>) => kernel.invokeEncoded(messagesSend.id, { thread: threadId, parts })
          assert.deepStrictEqual(yield* jobs, { marks: [], read: 40 })
          assert.deepStrictEqual(yield* jobs, { marks: [], read: 1 }, 'nothing new: only the last message known')

          yield* send({ _tag: 'ToolCall', callId: 'c1', tool: 'Bash', input: { command: 'build', run_in_background: true } })
          // No run is active here, so nobody can report its end.
          assert.deepStrictEqual(yield* jobs, { marks: ['build unknown'], read: 2 })

          yield* send({ _tag: 'ToolResult', callId: 'c1', output: { status: 'completed', summary: 'done' }, isError: false })
          assert.deepStrictEqual(yield* jobs, { marks: ['build passed'], read: 2 })
        }),
      ),
    // Boots the local runtime.
    15_000,
  )
})
