import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { messagesSend, threadsLink, threadsModel } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { alice, createThread, database } from './harness.ts'

describe('threads.model', () => {
  it.live('finds a delegated child’s parent in one step, without walking its siblings', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const root = yield* createThread(kernel, { title: 'Coordinator' })
      const children = yield* Effect.forEach(
        Array.from({ length: 24 }, (_, index) => index),
        index =>
          createThread(kernel, { title: `Subtask ${index}` }).pipe(
            Effect.tap(child => kernel.invoke(threadsLink, { threadId: child.id, parentId: root.id, kind: 'delegation' })),
          ),
      )
      const child = children[0]
      if (child === undefined) return yield* Effect.die('a child')

      const spans: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          spans.push(options.name)
          return new Tracer.NativeSpan(options)
        },
      })
      const model = yield* kernel.invoke(threadsModel, { thread: child.id }).pipe(withInvocation(alice), Effect.provideService(Tracer.Tracer, recording))

      assert.deepStrictEqual(model.parent, { threadId: root.id, kind: 'delegation', model: null })
      // Owner 2026-12-17: the delegation panel asked this for every child of a coordinator, and each walked the whole tree.
      assert.notInclude(spans, 'threads tree')
      assert.isAtMost(spans.filter(name => name === 'threads lineage parent within').length, 1)
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-19: threads.model read ae2be877's 30k messages 500 at a time for its two model changes (14 s p95), and gave
  // up after the oldest 10k, so a change after those never showed. It reads the thread's model changes alone.
  it.live('reads only the model changes of a long thread, the newest one included', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'Long coordinator' })
      const sql = yield* SqlClient.SqlClient
      yield* sql`WITH RECURSIVE n(seq) AS (SELECT 1 UNION ALL SELECT seq + 1 FROM n WHERE seq < 12000)
        INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
        SELECT 'filler-' || seq, ${thread.id}, seq, '[{"_tag":"Text","text":"filler"}]', '{"id":"alice","kind":"human","installation":null}', NULL, NULL, 'filler', seq FROM n`
      const to = { model: 'scripted/fast', provider: 'scripted', effort: null }
      yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [{ _tag: 'Extension', kind: 'agent.model', data: { from: null, to, reason: 'initial', by: null, detail: null, runId: null } }],
        })
        .pipe(withInvocation(alice))

      const statements: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text' && typeof value === 'string' && value.includes('json_each(parts)')) statements.push(value)
            attribute(key, value)
          }
          return span
        },
      })
      const model = yield* kernel.invoke(threadsModel, { thread: thread.id }).pipe(withInvocation(alice), Effect.provideService(Tracer.Tracer, recording))
      assert.deepStrictEqual(model.current, to)
      // 2026-12-19: on a 30k-message thread (44 MB of parts) the filter alone scanned every part: 1.5 s p50 under load.
      const [statement] = statements
      assert.isString(statement)
      const parameters = Array.from({ length: (statement ?? '').split('?').length - 1 }, (_, index) => (index === 0 ? thread.id : 'agent.model'))
      const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, parameters)
      assert.isTrue(
        plan.some(step => step.detail.includes('USING INDEX messages_model_changes')),
        plan.map(step => step.detail).join('\n'),
      )
    }).pipe(Effect.provide(database)),
  )
})
