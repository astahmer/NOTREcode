import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { live, messagesOf, spawns, threadWith, withSession } from './harness.ts'

type ListRead = {
  readonly thread: string
  readonly cursor: number | undefined
  readonly order: 'asc' | 'desc' | undefined
  readonly limit: number | undefined
  readonly extension: string | undefined
}

/** Every `messages.list` read the kernel serves, in order: the real store answers them, this only watches. */
const listReads = (reads: Array<ListRead>) =>
  definePlugin({
    id: 'test-messages-list-reads',
    version: '1.0.0',
    operations: [messagesList],
    setup: Effect.succeed([
      contribute(messagesList).observe({
        name: 'messages-list-reads',
        tap: event =>
          Effect.sync(() =>
            event._tag === 'Started'
              ? reads.push({
                  thread: event.input.thread,
                  cursor: event.input.cursor,
                  order: event.input.order,
                  limit: event.input.limit,
                  extension: event.input.extension,
                })
              : undefined,
          ),
      }),
    ]),
  })

describe.concurrent('a turn reads its prompt from where the agent left off', () => {
  const reads: Array<ListRead> = []
  live(
    'the second turn loads the messages past what the first one answered, not the thread from its start',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('first')
            const first = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.strictEqual(first.state, 'completed')
            const firstPrompt = (yield* messagesOf(threadId))[0]?.seq ?? 0
            const second = yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })

            reads.length = 0
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.strictEqual(run.state, 'completed')

            const ranged = reads.filter(read => read.thread === threadId && read.cursor !== undefined)
            assert.isTrue(
              ranged.some(read => (read.cursor ?? 0) >= firstPrompt && (read.cursor ?? 0) < second.seq),
              `a read starts past the answered prompt (seq ${String(firstPrompt)}) and below the new one (seq ${String(second.seq)}): ${JSON.stringify(reads)}`,
            )
          }),
        { plugins: [listReads(reads)] },
      ),
    spawns(2),
  )

  const startReads: Array<ListRead> = []
  live(
    'starting and following up a turn reads the thread from its end, back to what the agent answered',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('first')
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })

            startReads.length = 0
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')

            // A turn whose CLI launched no subagent never reads the thread from its start.
            const whole = startReads.filter(read => read.thread === threadId && read.cursor === undefined && read.order !== 'desc')
            assert.strictEqual(whole.length, 0, JSON.stringify(startReads))
            // A thread this short is read from its end in one small page, not a full one.
            const newest = startReads.filter(read => read.thread === threadId && read.order === 'desc')
            assert.isTrue(newest.length > 0 && newest.every(read => (read.limit ?? 500) < 500), JSON.stringify(startReads))
          }),
        { plugins: [listReads(startReads)] },
      ),
    spawns(2),
  )

  const longReads: Array<ListRead> = []
  live(
    'a turn on a long thread whose session recorded no spend reads its messages only back to what the agent answered',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('first')
            for (let index = 0; index < 60; index++)
              yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: `earlier ${String(index)}` }] })
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })

            longReads.length = 0
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')

            // The session and its spend are looked up by their marker kind: no read of the thread pages past its newest page.
            const deeper = longReads.filter(
              read => read.thread === threadId && read.order === 'desc' && read.extension === undefined && read.cursor !== undefined,
            )
            assert.deepStrictEqual(deeper, [], JSON.stringify(longReads))
          }),
        { plugins: [listReads(longReads)] },
      ),
    spawns(2),
  )
})
