import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Ref } from 'effect'
import { SqlClient } from 'effect/sql'
import { ExternalThreadHistory } from '../src/history.ts'

const agent = 'claude-code'
const alice: Invocation = { participant: { id: 'human:alice', kind: 'human' }, scope: {}, correlationId: 'corr-alice' }
const claude: Invocation = { participant: { id: `agent:${agent}`, kind: 'agent' }, scope: {}, correlationId: 'corr-claude' }

/** 1,500 requests, each with its answer (rows copied: that many sends take most of a minute), then one request nobody answered. */
const longThread = <A, E>(
  posts: 'answers' | 'direct',
  use: (input: { readonly thread: string; readonly last: Message; readonly rows: Ref.Ref<number> }) => Effect.Effect<A, E, Kernel>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'last-input.db')

    return yield* Effect.gen(function* () {
      const rows = yield* Ref.make(0)
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        definePlugin({
          id: 'fixture-row-counter',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(messagesList).around({
              name: 'row-counter',
              band: 'innermost',
              wrap: next => input => Effect.tap(next(input), page => Ref.update(rows, count => count + page.messages.length)),
            }),
          ]),
        }),
      ])
      const sql = yield* SqlClient.SqlClient
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'a long history' })).id
      const say = (who: Invocation, text: string) => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(who))
      yield* say(alice, 'a request')
      yield* say(claude, 'an answer')
      yield* sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at, chain)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1499)
        SELECT m.id || '-' || n.i, m.thread_id, m.seq + 2 * n.i, m.parts, m.author, m.on_behalf_of, m.correlation_id, m.at, m.chain
        FROM messages m, n WHERE m.thread_id = ${thread}`
      if (posts === 'answers') {
        // Each turn read the request immediately before its answer. Direct posts carry no such guarantee.
        yield* sql`UPDATE messages SET parts = json_insert(parts, '$[#]', json_object(
          '_tag', 'Extension', 'kind', 'agent.step', 'data', json_object('runId', id, 'step', 1, 'promptThrough', seq - 1)
        )) WHERE thread_id = ${thread} AND seq % 2 = 0`
      }
      const last = yield* say(alice, 'the last request')

      return yield* use({ thread, last, rows }).pipe(Effect.provideService(Kernel, kernel))
    }).pipe(withInvocation(claude), Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('what a retry and a message asked for by id read of a long thread', () => {
  it.live('a retry reads its end, for the same input as the whole thread gives', () =>
    longThread('answers', ({ thread }) =>
      Effect.gen(function* () {
        const read = yield* ExternalThreadHistory.toLastInput({ threadId: thread, agent, live: Effect.succeed })
        const whole = yield* ExternalThreadHistory.since({ threadId: thread, why: 'a test reads the whole thread' })
        assert.strictEqual(whole.length, 3_001)
        assert.isAtMost(read.length, 25)
        assert.deepStrictEqual(ExternalThreadHistory.lastInput(read, agent), { after: 2_999, through: 3_001 })
        assert.deepStrictEqual(ExternalThreadHistory.lastInput(whole, agent), { after: 2_999, through: 3_001 })
      }),
    ),
  )

  it.live('a retry keeps all input when only direct posts followed it', () =>
    longThread('direct', ({ thread }) =>
      Effect.gen(function* () {
        const read = yield* ExternalThreadHistory.toLastInput({ threadId: thread, agent, live: Effect.succeed })
        assert.strictEqual(read.length, 3_001)
        assert.deepStrictEqual(ExternalThreadHistory.lastInput(read, agent), { after: 0, through: 3_001 })
      }),
    ),
  )

  it.live('a retry goes further back when the newest input no longer counts', () =>
    longThread('answers', ({ thread, last, rows }) =>
      Effect.gen(function* () {
        const live = (messages: ReadonlyArray<Message>) => Effect.succeed(messages.filter(message => message.id !== last.id && message.seq < 2_900))
        const read = yield* ExternalThreadHistory.toLastInput({ threadId: thread, agent, live })
        assert.isBelow(yield* Ref.get(rows), 1_000)
        assert.deepStrictEqual(ExternalThreadHistory.lastInput(read, agent), { after: 2_897, through: 2_899 })
      }),
    ),
  )

  it.live('a missing id reads no rows and a repeated id reads one', () =>
    longThread('answers', ({ thread, last, rows }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          (yield* ExternalThreadHistory.linesNamed({ threadId: thread, ids: [last.id, last.id] })).map(line => line.text),
          ['the last request'],
        )
        assert.strictEqual(yield* Ref.get(rows), 1)
        assert.deepStrictEqual(yield* ExternalThreadHistory.named({ threadId: thread, ids: ['no-such-message'] }), [])
        assert.strictEqual(yield* Ref.get(rows), 1)
      }),
    ),
  )
})
