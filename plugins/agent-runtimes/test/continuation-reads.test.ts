import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { ExternalThreadHistory } from '../src/history.ts'

const alice: Invocation = { participant: { id: 'human:alice', kind: 'human' }, scope: {}, correlationId: 'corr-alice' }
const claude: Invocation = { participant: { id: 'agent:claude-code', kind: 'agent' }, scope: {}, correlationId: 'corr-claude' }

/**
 * A thread of a request of `size` characters and its answer, then `copies` more pairs of them, copied as rows: 3,000 sends
 * take most of a minute. Both briefs of its end: from what `forContinuation` reads and from the whole thread.
 */
const briefs = (input: { readonly copies: number; readonly size: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'brief.db')
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'a long history' })).id
      for (const who of [alice, claude])
        yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'x'.repeat(input.size) }] }).pipe(withInvocation(who))
      yield* sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at, chain)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${input.copies})
        SELECT m.id || '-' || n.i, m.thread_id, m.seq + 2 * n.i, m.parts, m.author, m.on_behalf_of, m.correlation_id, m.at, m.chain
        FROM messages m, n WHERE m.thread_id = ${thread}`
      const ask = { threadId: thread, after: 2 * (input.copies + 1), agent: 'claude-code' }
      const read = yield* ExternalThreadHistory.forContinuation(ask).pipe(Effect.provideService(Kernel, kernel))
      const whole = yield* ExternalThreadHistory.since({ threadId: thread, why: 'a test reads the whole thread' }).pipe(Effect.provideService(Kernel, kernel))
      const brief = (messages: typeof whole) => ExternalThreadHistory.continuationOf(messages, { ...ask, cause: 'a test', reach: 'tools' })

      return { read: read.length, whole: whole.length, near: brief(read), full: brief(whole) }
    }).pipe(withInvocation(claude), Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('what a fresh session reads to be told what it continues', () => {
  it.live('is the end of a long thread, for the same brief as the whole of it', () =>
    Effect.gen(function* () {
      const { read, whole, near, full } = yield* briefs({ copies: 1_500, size: 400 })
      assert.strictEqual(whole, 3_002)
      assert.isAtMost(read, 525, 'one look back, not the thread')
      assert.isNotNull(near)
      assert.strictEqual(near, full)
    }),
  )

  it.live('goes back as far as it takes to fill the brief', () =>
    Effect.gen(function* () {
      const { read, whole, near, full } = yield* briefs({ copies: 300, size: 2 })
      assert.strictEqual(read, whole, 'messages this short never fill it, so the thread is read to its start')
      assert.strictEqual(near, full)
    }),
  )
})
