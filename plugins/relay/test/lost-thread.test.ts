import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { ProtocolError } from '@notrecode/transport/client'
import { Effect, Option, Ref, Schema } from 'effect'
import { Pairing } from '../src/web/pairing.ts'

/**
 * M71 (D168): one phone reaches several threads, and losing one (Share › Remove, its invitation expired) leaves the device
 * welcomed. Opening the lost thread used to mount the shell and print "has no read grant on thread …" in every panel;
 * the page asks first whether this device still reads the thread it opens on, and names a thread it still reaches.
 */

const reaching = (reached: ReadonlyArray<string>, asked: Ref.Ref<ReadonlyArray<string>>, otherwise?: ProtocolError) => ({
  invokeById: (operation: string, input: Schema.Json) =>
    Effect.gen(function* () {
      yield* Ref.update(asked, calls => [...calls, operation])
      // The members guard filters a guest's list after paging, so the page holds only what the phone reads.
      if (operation === 'threads.list') return { threads: reached.map(id => ({ id, title: id })), next: null, empty: [] }
      const thread = typeof input === 'object' && input !== null && 'thread' in input ? String(input.thread) : ''
      if (reached.includes(thread)) return { id: thread }
      if (otherwise !== undefined) return yield* Effect.fail(otherwise)
      return yield* new OperationDenied({ operationId: operation, reason: `guest guest:inv_1:1 has no read grant on thread ${thread}`, by: 'members' })
    }),
})

describe('a phone opening a thread it lost (M71)', () => {
  it.effect('a thread the phone still reads is not lost, and nothing else is asked', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const lost = yield* Pairing.lostOf(reaching(['th-kept'], asked), 'th-kept')
      assert.isTrue(Option.isNone(lost))
      assert.deepStrictEqual(yield* Ref.get(asked), ['threads.get'])
    }),
  )

  it.effect('a refused thread is lost, with the most recent thread the phone still reaches', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const lost = yield* Pairing.lostOf(reaching(['th-kept', 'th-older'], asked), 'th-gone')
      assert.deepStrictEqual(lost, Option.some({ reaches: 'th-kept' }))
      assert.deepStrictEqual(yield* Ref.get(asked), ['threads.get', 'threads.list'])
    }),
  )

  it.effect('a phone that reaches no other thread is lost with nowhere to go', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      assert.deepStrictEqual(yield* Pairing.lostOf(reaching([], asked), 'th-gone'), Option.some({ reaches: undefined }))
    }),
  )

  it.effect('a failure that is not a refusal is left to the shell', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const broken = new ProtocolError({ message: 'the answer could not be read' })
      assert.isTrue(Option.isNone(yield* Pairing.lostOf(reaching([], asked, broken), 'th-gone')))
    }),
  )
})
