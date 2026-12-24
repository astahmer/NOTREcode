import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { human } from '@notrecode/kernel-test/invocation'
import { Effect } from 'effect'
import { Base64 } from 'effect/encoding'
import { TestClock } from 'effect/testing'
import { artifactsGet, artifactsList, artifactsPut, artifactsPutPart } from '../src/contracts.ts'
import { alice, artifactsKernel, scratch } from './harness.ts'

const upload = 'upload-0001'
const encoded = (text: string) => Base64.encode(new TextEncoder().encode(text))

/** A kernel that keeps files of at most 20 bytes, and one part sent to it as `who`. */
const opened = Effect.gen(function* () {
  const kernel = yield* artifactsKernel({ scratch: yield* scratch, artifacts: { maxBytes: 20 } })
  const send = (input: { readonly offset: number; readonly text: string; readonly upload?: string; readonly who?: typeof alice }) =>
    kernel
      .invoke(artifactsPutPart, { upload: input.upload ?? upload, offset: input.offset, base64: encoded(input.text) })
      .pipe(withInvocation(input.who ?? alice))
  const store = (who = alice) => kernel.invoke(artifactsPut, { upload, name: 'big.txt', mediaType: 'text/plain' }).pipe(withInvocation(who))

  return { kernel, send, store }
})

describe('a file sent in parts', () => {
  it.effect('is stored whole, and the upload is forgotten once stored', () =>
    Effect.gen(function* () {
      const { kernel, send, store } = yield* opened
      assert.strictEqual((yield* send({ offset: 0, text: 'hello ' })).received, 6)
      assert.strictEqual((yield* send({ offset: 6, text: 'world' })).received, 11)
      const artifact = yield* store()
      assert.strictEqual(artifact.name, 'big.txt')
      const read = yield* kernel.invoke(artifactsGet, { id: artifact.id, include: 'text' }).pipe(withInvocation(alice))
      assert.strictEqual(read.text, 'hello world')
      assert.include((yield* Effect.flip(store())).message, 'no bytes are held')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('takes the last part again after a lost answer, and refuses a gap', () =>
    Effect.gen(function* () {
      const { send, store } = yield* opened
      yield* send({ offset: 0, text: 'hello ' })
      yield* send({ offset: 6, text: 'world' })
      assert.strictEqual((yield* send({ offset: 6, text: 'world' })).received, 11)
      assert.include((yield* Effect.flip(send({ offset: 14, text: '!' }))).message, '11 bytes of this upload are held')
      assert.strictEqual((yield* store()).size, 11)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('is out of reach of another caller who knows its id', () =>
    Effect.gen(function* () {
      const { send, store } = yield* opened
      const bob = human('bob')
      yield* send({ offset: 0, text: 'secret' })
      assert.include((yield* Effect.flip(store(bob))).message, 'no bytes are held')
      assert.include((yield* Effect.flip(send({ offset: 6, text: 'x', who: bob }))).message, '0 bytes of this upload are held')
      assert.strictEqual((yield* store()).size, 6)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('stops at the size limit, and all uploads together at twice that', () =>
    Effect.gen(function* () {
      const { send } = yield* opened
      yield* send({ offset: 0, text: 'x'.repeat(20) })
      const over = yield* Effect.flip(send({ offset: 20, text: 'x' }))
      assert.strictEqual('reason' in over ? over.reason : '', 'too-large')
      yield* send({ offset: 0, text: 'x'.repeat(20), upload: 'upload-0002' })
      yield* send({ offset: 0, text: 'x'.repeat(20), upload: 'upload-0003' })
      const full = yield* Effect.flip(send({ offset: 0, text: 'x', upload: 'upload-0004' }))
      assert.strictEqual('reason' in full ? full.reason : '', 'store-full')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('is dropped when no part follows for two minutes', () =>
    Effect.gen(function* () {
      const { send, store } = yield* opened
      yield* send({ offset: 0, text: 'hello ' })
      yield* TestClock.adjust('5 minutes')
      assert.include((yield* Effect.flip(store())).message, 'no bytes are held')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('an empty part keeps it waiting, and says when nothing is held any more', () =>
    Effect.gen(function* () {
      const { send, store } = yield* opened
      yield* send({ offset: 0, text: 'hello ' })
      for (let minute = 0; minute < 5; minute++) {
        yield* TestClock.adjust('1 minute')
        assert.strictEqual((yield* send({ offset: 6, text: '' })).received, 6)
      }
      assert.strictEqual((yield* store()).size, 6)
      assert.strictEqual((yield* send({ offset: 6, text: '' })).received, 0, 'nothing is held after the store took it')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('an empty part at byte 0 drops it, for its own sender only', () =>
    Effect.gen(function* () {
      const { kernel, send, store } = yield* opened
      yield* send({ offset: 0, text: 'hello ' })
      yield* send({ offset: 0, text: '', who: human('bob') })
      assert.strictEqual((yield* send({ offset: 6, text: '' })).received, 6, 'another caller cannot drop it')
      yield* send({ offset: 0, text: '' })
      assert.include((yield* Effect.flip(store())).message, 'no bytes are held')
      assert.deepStrictEqual((yield* kernel.invoke(artifactsList, {}).pipe(withInvocation(alice))).artifacts, [], 'nothing was ever stored')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
