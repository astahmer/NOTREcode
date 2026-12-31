import { assert, describe, it } from '@effect/vitest'
import { catchUpPlugin } from '@notrecode/catch-up'
import { catchUpRecap } from '@notrecode/catch-up/contracts'
import { RecapCount } from '@notrecode/catch-up/fold'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { threadsPlugin } from '@notrecode/threads'
import {
  type Message,
  type MessagePart,
  messagesList,
  messagesSend,
  threadsArchive,
  threadsCreate,
  threadsFork,
  threadsDelete,
} from '@notrecode/threads/contracts'
import { threadsSee } from '@notrecode/threads/seen'
import { Effect } from 'effect'

/**
 * `catchUp.recap` against the real threads plugin: a reader away for a long time still gets the newest turn's answer,
 * an archived thread still answers, a purged one says how to find the thread again, and a fork starts with no place.
 */

const database = temporaryDatabase('catch-up.db')
const alice = human('alice')
const agent: Invocation = {
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: {},
  correlationId: 'corr-run',
}
const asAlice = withInvocation(alice)

const step = (runId: string): MessagePart => ({ _tag: 'Extension', kind: 'agent.step', data: { runId, step: 1 } })

/** The messages each `messages.list` page answered, and the characters they hold. */
const reads = { rows: 0, characters: 0 }
const countReads = definePlugin({
  id: 'count-message-reads',
  version: '0.1.0',
  setup: Effect.succeed([
    contribute(messagesList).around({
      name: 'count',
      wrap: next => input =>
        Effect.tap(next(input), page =>
          Effect.sync(() => {
            reads.rows += page.messages.length
            reads.characters += JSON.stringify(page.messages).length
          }),
        ),
    }),
  ]),
})
const readBy = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    reads.rows = 0
    reads.characters = 0
    const answer = yield* effect

    return { answer, ...reads }
  })

const setup = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([threadsPlugin, catchUpPlugin(), countReads])
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Away' }).pipe(asAlice)
  const post = (parts: ReadonlyArray<MessagePart>, as: Invocation = agent) => kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(as))
  const first = yield* post([{ _tag: 'Text', text: 'Start' }], alice)
  yield* kernel.invoke(threadsSee, { thread: thread.id, seq: first.seq }).pipe(asAlice)

  const recap = kernel.invoke(catchUpRecap, { threadId: thread.id }).pipe(asAlice)
  return { kernel, thread, post, recap, place: first.seq }
})

describe('catchUp.recap', () => {
  it.effect('a reader away for 520 messages gets every turn counted and the newest answer, not the 500th', () =>
    Effect.gen(function* () {
      const { post, recap } = yield* setup
      for (let turn = 1; turn <= 260; turn += 1) {
        yield* post([step(`r${String(turn)}`), { _tag: 'ToolCall', callId: `c${String(turn)}`, tool: 'fs.read', input: {} }])
        yield* post([step(`r${String(turn)}`), { _tag: 'Text', text: `Answer ${String(turn)}` }])
      }
      const answer = yield* recap
      assert.strictEqual(answer.messages, 520)
      assert.strictEqual(answer.turns, 260)
      assert.strictEqual(answer.toolCalls, 260)
      assert.strictEqual(answer.lastAnswer, 'Answer 260')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an archived thread still answers with what happened', () =>
    Effect.gen(function* () {
      const { kernel, thread, post, recap } = yield* setup
      yield* post([step('r1'), { _tag: 'Text', text: 'Done while you were away.' }])
      yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(asAlice)
      const answer = yield* recap
      assert.strictEqual(answer.turns, 1)
      assert.strictEqual(answer.lastAnswer, 'Done while you were away.')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a purged thread fails with a way to find the thread again, so the row stays away', () =>
    Effect.gen(function* () {
      const { kernel, thread, post, recap } = yield* setup
      yield* post([step('r1'), { _tag: 'Text', text: 'Gone soon.' }])
      yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(asAlice)
      yield* kernel.invoke(threadsDelete, { threads: [thread.id], confirm: true }).pipe(asAlice)
      const failed = yield* recap.pipe(Effect.flip)
      assert.strictEqual(failed._tag, 'CatchUpUnavailable')
      assert.include(failed.hint, 'notre threads list')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a fork made after the reader left starts with no place, and the thread it came from keeps its recap', () =>
    Effect.gen(function* () {
      const { kernel, thread, post, recap } = yield* setup
      yield* post([step('r1'), { _tag: 'Text', text: 'Before the fork.' }])
      const fork = yield* kernel.invoke(threadsFork, { threadId: thread.id }).pipe(asAlice)
      const onFork = yield* kernel.invoke(catchUpRecap, { threadId: fork.id }).pipe(asAlice)
      assert.strictEqual(onFork.after, 0, 'no place in the fork: the timeline draws no line and the row stays away')
      assert.strictEqual((yield* recap).lastAnswer, 'Before the fork.')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a message in a long thread costs the open page that message, not everything since the reader left', () =>
    Effect.gen(function* () {
      const { kernel, thread, post, recap, place } = yield* setup
      const long = 'a long tool result, line after line. '.repeat(500)
      for (let turn = 1; turn <= 300; turn += 1) {
        const run = `r${String(Math.ceil(turn / 3))}`
        yield* post([step(run), { _tag: 'ToolCall', callId: `c${String(turn)}`, tool: 'fs.write', input: { body: long } }])
        yield* post([step(run), { _tag: 'ToolResult', callId: `c${String(turn)}`, output: long, isError: false }])
        if (turn % 3 === 0) yield* post([step(run), { _tag: 'Text', text: `\n  Answer ${String(turn)}\n${long}` }])
        if (turn % 50 === 0) yield* post([{ _tag: 'Text', text: 'Go on' }], alice)
      }

      /** What the recap says when it is counted from every whole message, as it was before it read the short ones. */
      const fromWholeMessages = Effect.gen(function* () {
        const messages: Array<Message> = []
        let cursor: number | null = place
        while (cursor !== null) {
          const page: typeof messagesList.output.Type = yield* kernel.invoke(messagesList, { thread: thread.id, cursor, limit: 500 }).pipe(asAlice)
          messages.push(...page.messages)
          cursor = page.next
        }
        const counted = RecapCount.add(RecapCount.none(place), { me: 'alice', messages })

        return [counted.messages, counted.runs.size, counted.toolCalls, counted.lastAnswer, counted.since]
      })
      const said = (answer: Effect.Success<typeof recap>) => [answer.messages, answer.turns, answer.toolCalls, answer.lastAnswer, answer.since]

      const first = yield* readBy(recap)
      const whole = yield* readBy(fromWholeMessages)
      assert.deepStrictEqual(said(first.answer), whole.answer)
      assert.deepStrictEqual(said(first.answer).slice(0, 4), [700, 100, 300, 'Answer 300'])
      assert.strictEqual(first.rows, 706, 'the first recap reads each message since the place once')
      assert.isBelow(first.characters, whole.characters / 10, 'and none of them whole')

      yield* post([step('r101'), { _tag: 'ToolCall', callId: 'c301', tool: 'fs.read', input: {} }])
      yield* post([step('r101'), { _tag: 'Text', text: 'One more answer' }])
      const grown = yield* readBy(recap)
      assert.strictEqual(grown.rows, 2, 'the next recap reads only the two messages that came since')
      assert.deepStrictEqual(said(grown.answer), yield* fromWholeMessages)
      assert.strictEqual(grown.answer.lastAnswer, 'One more answer')

      const same = yield* readBy(recap)
      assert.strictEqual(same.rows, 0, 'nothing new, nothing read')
      assert.deepStrictEqual(same.answer, grown.answer)
    }).pipe(Effect.provide(database)),
  )
})
