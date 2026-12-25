import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { local } from '@notrecode/runtime'
import { type MessagePart, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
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
  // 2026-12-25: the card read the newest 300 messages, whole, at each tool call that started or ended.
  it.live(
    'reads only what came since the last time, and still tells a command that ran, was moved or ended across two reads',
    () =>
      withDelegation(read =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* plainThread(40)
          const post = (part: MessagePart) => kernel.invoke(messagesSend, { thread: threadId, parts: [part] })
          const call = (callId: string, input: Schema.Json) => post({ _tag: 'ToolCall', callId, tool: 'Bash', input })
          const result = (callId: string, output: Schema.Json) => post({ _tag: 'ToolResult', callId, output, isError: false })
          const jobs = Effect.gen(function* () {
            yield* Ref.set(read, 0)
            const { rows } = yield* kernel.invoke(delegationThreadBackgroundJobs, { threadId })

            return { rows: rows.map(row => [row.callId, row.name]), read: yield* Ref.get(read) }
          })
          const outcomes = Effect.map(kernel.invoke(delegationThreadBackgroundJobs, { threadId }), ({ rows }) => rows.map(row => [row.callId, row.mark]))

          yield* call('asked', { command: 'pnpm test', run_in_background: true })
          yield* call('held', { command: 'jj rebase', description: 'Merge the line' })
          assert.deepStrictEqual(yield* jobs, { rows: [['asked', 'pnpm test']], read: 42 })
          assert.deepStrictEqual(yield* jobs, { rows: [['asked', 'pnpm test']], read: 0 })

          // The call was seen by the first read, the result that says it was moved comes after it.
          yield* result('held', { text: 'Rebased\nCommand was moved to the background (ID: b1) after running for 30s.' })
          yield* call('plain', { command: 'ls' })
          yield* result('plain', { text: 'a.ts' })
          const moved = yield* jobs
          assert.sameDeepMembers(moved.rows, [
            ['asked', 'pnpm test'],
            ['held', 'Merge the line'],
          ])
          assert.strictEqual(moved.read, 3)

          yield* result('held', { status: 'completed', summary: 'done (exit code 0)' })
          yield* result('asked', { status: 'failed', summary: 'exit code 1' })
          assert.sameDeepMembers(yield* outcomes, [
            ['held', 'passed'],
            ['asked', 'failed'],
          ])
        }),
      ),
    // Boots the local runtime.
    15_000,
  )
})
