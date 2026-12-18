import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Tracer } from 'effect'
import { threadsLink, threadsModel } from '../src/contracts.ts'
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
})
