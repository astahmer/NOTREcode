import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { type MessagePart, messagesList, messagesSend } from '../src/contracts.ts'
import { agentRedactionPlugin, threadsPlugin } from '../src/index.ts'
import { MessageViews } from '../src/message-view.ts'
import { makeStore } from '../src/store.ts'
import { agent, createThread, database, text } from './harness.ts'

/**
 * The `brief` view: who wrote, the start of the words, the tools' names and the run. SQLite cuts it inside the statement,
 * other implementations of `messages.list` through `MessageViews.brief`: both must leave the same.
 */

const long = 'x'.repeat(5_000)
const bodies: ReadonlyArray<ReadonlyArray<MessagePart>> = [
  [text('Short')],
  [text(`\r\n\t  First line\n${long}`), text(''), text(' \n ')],
  [text(`\u{1F600}${'\u{1F600}'.repeat(3_000)}`)],
  [text(`"quoted" \\ back\u0001slash`), { _tag: 'Text', text: 'for the agent', audience: 'agent' }],
  [
    { _tag: 'Extension', kind: 'agent.step', data: { runId: 'run-"1"', step: 2, prefix: long } },
    { _tag: 'ToolCall', callId: 'c1', tool: 'fs.write', input: { body: long } },
    { _tag: 'ToolResult', callId: 'c1', output: long, isError: false },
    text('After the tool'),
  ],
  [
    { _tag: 'Extension', kind: 'other.text', data: 'plain' },
    { _tag: 'Extension', kind: 'other.none', data: null },
    { _tag: 'Extension', kind: 'other.number', data: { runId: 7 } },
  ],
  [{ _tag: 'ToolResult', callId: 'c2', output: null, isError: true }],
]

describe('messages.list in its brief view', () => {
  it.effect('the statement cuts each message exactly as the view does, and carries no body', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      yield* Effect.forEach(bodies, parts => kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(agent)))

      const store = makeStore({ sql: yield* SqlClient.SqlClient, fullTextSearch: false })
      const page = { thread: thread.id, cursor: undefined, order: 'asc', limit: 500 } as const
      const whole = yield* store.listMessages(page)
      const cut = yield* store.listMessages({ ...page, brief: true })
      assert.lengthOf(whole, bodies.length)
      assert.deepStrictEqual(cut, whole.map(MessageViews.brief))
      assert.deepStrictEqual(cut[4]?.parts, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'run-"1"' } },
        { _tag: 'ToolCall', callId: 'c1', tool: 'fs.write', input: null },
        text('After the tool'),
      ])

      const answered = yield* kernel.invoke(messagesList, { thread: thread.id, view: 'brief' })
      assert.deepStrictEqual(answered.messages, cut)
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent reads its words redacted', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, agentRedactionPlugin()])
      const thread = yield* createThread(kernel)
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text('key sk-live1234567890abcdef')] }).pipe(withInvocation(agent))
      const page = yield* kernel.invoke(messagesList, { thread: thread.id, view: 'brief' }).pipe(withInvocation(agent))
      assert.deepStrictEqual(page.messages[0]?.parts, [text('key [redacted]')])
    }).pipe(Effect.provide(database)),
  )
})
