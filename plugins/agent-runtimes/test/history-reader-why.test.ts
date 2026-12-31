import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Tracer } from 'effect'
import { ExternalThreadHistory } from '../src/history.ts'

const alice = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'corr-alice' } as const

/** The `why` of every whole-thread read the effect makes, in order. */
const whys = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const seen: Array<unknown> = []
    const recording = Tracer.make({
      span: options => {
        const span = new Tracer.NativeSpan(options)
        if (options.name !== 'messages read whole') return span
        const attribute = span.attribute.bind(span)
        span.attribute = (key, value) => {
          if (key === 'why') seen.push(value)
          attribute(key, value)
        }
        return span
      },
    })
    yield* effect.pipe(Effect.provideService(Tracer.Tracer, recording))

    return seen
  })

describe('a whole-thread read of the external runtimes', () => {
  // 2026-12-25: one such read took 2.6 s at a server start, and its trace said only what one of its five readers needs.
  it.effect('names in its trace the reader that asked, not one reason for all', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'reader-why.db')

      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin])
        const thread = (yield* kernel.invoke(threadsCreate, { title: 'traced' })).id
        yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'hello' }] })
        const read = (why: string) => ExternalThreadHistory.since({ threadId: thread, why }).pipe(Effect.provideService(Kernel, kernel))

        assert.deepStrictEqual(yield* whys(Effect.all([read('the first reader'), read('the second reader')])), ['the first reader', 'the second reader'])
      }).pipe(withInvocation(alice), Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
