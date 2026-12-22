import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { threadsMany } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { createThread, database } from './harness.ts'

describe('threads.many', () => {
  it.effect('reads the threads it finds and names the ids no thread answers', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const existing = yield* createThread(kernel, { title: 'Existing' })
      const answer = yield* kernel.invoke(threadsMany, { threads: [existing.id, 'unknown'] })

      assert.deepStrictEqual(
        answer.threads.map(thread => thread.id),
        [existing.id],
      )
      assert.deepStrictEqual(answer.missing, ['unknown'])
    }).pipe(Effect.provide(database)),
  )
})
