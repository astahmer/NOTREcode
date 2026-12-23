import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema, Stream } from 'effect'
import { threadsGet, threadsMany } from '../src/contracts.ts'
import { ThreadListMessage, readActiveSubagents } from '../src/ui/thread-list.ts'

/**
 * 2026-12-21: the thread list's Active section sent 14 `threads.get` calls at boot on :7340, one per missing subagent
 * or parent thread. It reads them in `threads.many` calls instead.
 */

const Asked = Schema.Struct({ thread: Schema.optionalKey(Schema.String), threads: Schema.optionalKey(Schema.Array(Schema.String)) })

const threadRow = (id: string) => ({
  id,
  title: `Title of ${id}`,
  project: null,
  createdBy: { id: 'local', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

/** Answers the list's thread reads, one thread or many, and records each read's operation and input. */
const recording = (asked: Array<{ readonly operation: string; readonly input: typeof Asked.Type }>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) =>
    Effect.suspend(() => {
      const request = Schema.decodeUnknownSync(Asked)(input)
      asked.push({ operation: operation.id, input: request })
      if (operation.id === threadsMany.id)
        return Schema.decodeUnknownEffect(operation.output)({ threads: [], missing: request.threads ?? [] }).pipe(Effect.orDie)
      if (operation.id === threadsGet.id) return Schema.decodeUnknownEffect(operation.output)(threadRow(request.thread ?? '')).pipe(Effect.orDie)
      return Effect.die(`no ${operation.id} in this test`)
    }),
  invokeById: operation => Effect.die(`no ${operation} in this test`),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe("the list's Active section", () => {
  it.effect('reads 3 missing ids in one threads.many call and zero threads.get calls', () =>
    Effect.gen(function* () {
      const asked: Array<{ readonly operation: string; readonly input: typeof Asked.Type }> = []
      const ids = ['gone-1', 'gone-2', 'gone-3']
      const messages = Array.from(yield* Stream.runCollect(readActiveSubagents(ids.join(','))).pipe(Effect.provideService(KernelClient, recording(asked))))

      assert.strictEqual(asked.length, 1, `one threads.many call for the ids, not ${asked.length}`)
      assert.strictEqual(asked[0]?.operation, threadsMany.id)
      assert.deepStrictEqual(asked[0]?.input.threads, ids)
      assert.notInclude(
        asked.map(entry => entry.operation),
        threadsGet.id,
      )
      assert.strictEqual(messages[0]?._tag, 'ReadingActiveSubagents')
      const loaded = messages[1]
      assert.strictEqual(loaded?._tag, 'LoadedActiveSubagents')
      if (loaded?._tag === 'LoadedActiveSubagents') {
        assert.deepStrictEqual(loaded.gone, ids)
        assert.lengthOf(loaded.threads, 0)
      }
      assert.deepInclude(messages[0] ?? {}, ThreadListMessage.ReadingActiveSubagents({ ids: ids.join(',') }))
    }),
  )

  // Fault: an answer that does not say when it was asked: the list then drops a thread shared again since.
  it.effect('says in its answer how many threads had been taken away when it asked', () =>
    Effect.gen(function* () {
      const messages = yield* Stream.runCollect(readActiveSubagents('gone-1', 2)).pipe(Effect.provideService(KernelClient, recording([])))
      assert.deepStrictEqual(messages[1], ThreadListMessage.LoadedActiveSubagents({ threads: [], gone: ['gone-1'], asked: 2 }))
    }),
  )
})
