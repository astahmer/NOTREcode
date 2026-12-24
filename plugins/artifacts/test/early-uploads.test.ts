import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { readFiles, uploadAttachments } from '@notrecode/threads/web/attachment-io'
import { earlyDrops } from '@notrecode/threads/web/attachments'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { attachmentReads } from '@notrecode/web-plugin/attachment-reads'
import { Effect, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { artifactsGet, artifactsList, artifactsPut, artifactsPutPart } from '../src/contracts.ts'
import { alice, artifactsKernel, scratch } from './harness.ts'

/**
 * The composer's own upload code against the real store, called in process: what the page asks for while a message is
 * written, and what the server keeps of it. `calls` holds each request as `operation what-it-carried`, once answered.
 */
const page = Effect.fnUntraced(function* (input: { readonly uploadEarly?: boolean } = {}) {
  const kernel = yield* artifactsKernel({ scratch: yield* scratch })
  const { client } = yield* SceneKernel.make({
    scene: 'early-uploads',
    fixtures: [{ operation: 'config.get', reply: { ok: true, output: { settings: input.uploadEarly === undefined ? [] : [{ value: input.uploadEarly }] } } }],
  })
  const calls = yield* Queue.unbounded<string>()
  const before = attachmentReads.of()
  yield* Effect.addFinalizer(() => Effect.sync(() => attachmentReads.provide(before)))
  attachmentReads.provide({
    ...before,
    put: (_client, put) =>
      kernel.invoke(artifactsPut, put).pipe(withInvocation(alice), Effect.ensuring(Queue.offer(calls, 'upload' in put ? 'put upload' : 'put file'))),
    putPart: (_client, part) =>
      kernel
        .invoke(artifactsPutPart, part)
        .pipe(withInvocation(alice), Effect.ensuring(Queue.offer(calls, part.base64 !== '' ? 'part' : part.offset === 0 ? 'drop' : 'renew'))),
  })
  const attach = Effect.fnUntraced(function* (text: string) {
    const read = yield* readFiles(client, [new File([text], 'note.txt', { type: 'text/plain' })])
    const file = read.items[0]
    assert.isDefined(file)

    return file
  })
  const send = (files: Parameters<typeof uploadAttachments>[1]['files']) => uploadAttachments(client, { threadId: 't1', files, correlationId: '' })
  const stored = kernel.invoke(artifactsList, {}).pipe(
    withInvocation(alice),
    Effect.map(list => list.artifacts.length),
  )
  const textOf = (uri: string) =>
    kernel.invoke(artifactsGet, { id: uri.slice('artifact:'.length), include: 'text' }).pipe(
      withInvocation(alice),
      Effect.map(read => read.text),
    )

  return { calls, attach, send, stored, textOf }
})

describe('a file attached while the message is still being written', () => {
  it.effect('goes to the server at once, is stored nowhere, and the send only names it', () =>
    Effect.gen(function* () {
      const { calls, attach, send, stored, textOf } = yield* page()
      const file = yield* attach('a pasted note')
      assert.strictEqual(yield* Queue.take(calls), 'part')
      assert.strictEqual(yield* stored, 0, 'nothing is stored before the send')
      const [part] = yield* send([file])
      assert.deepStrictEqual(yield* Queue.takeAll(calls), ['put upload'])
      assert.strictEqual(part?.name, 'note.txt')
      assert.strictEqual(yield* textOf(part?.uri ?? ''), 'a pasted note')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a send right after the paste waits for the bytes on their way and brings them once', () =>
    Effect.gen(function* () {
      const { calls, attach, send, textOf } = yield* page()
      const [part] = yield* send([yield* attach('sent at once')])
      assert.deepStrictEqual(yield* Queue.takeAll(calls), ['part', 'put upload'])
      assert.strictEqual(yield* textOf(part?.uri ?? ''), 'sent at once')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('taken out of the draft, it leaves nothing on the server', () =>
    Effect.gen(function* () {
      const { calls, attach, send, stored } = yield* page()
      const file = yield* attach('never mind')
      assert.strictEqual(yield* Queue.take(calls), 'part')
      assert('upload' in file, 'its bytes went ahead')
      earlyDrops.get(file.upload)?.()
      assert.strictEqual(yield* Queue.take(calls), 'drop')
      assert.strictEqual(yield* stored, 0)
      // Put back after all (an undo, a retry), the file itself goes with the message.
      yield* send([file])
      assert.deepStrictEqual(yield* Queue.takeAll(calls), ['put file'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('stays held while a long message is written, and is let go when the draft is left alone', () =>
    Effect.gen(function* () {
      const { calls, attach, send } = yield* page()
      const long = yield* attach('ten minutes of writing')
      assert.strictEqual(yield* Queue.take(calls), 'part')
      for (let minute = 0; minute < 10; minute++) {
        yield* TestClock.adjust('1 minute')
        assert.strictEqual(yield* Queue.take(calls), 'renew')
      }
      yield* send([long])
      assert.deepStrictEqual(yield* Queue.takeAll(calls), ['put upload'])

      const left = yield* attach('left overnight')
      assert.strictEqual(yield* Queue.take(calls), 'part')
      for (let minute = 0; minute < 15; minute++) {
        yield* TestClock.adjust('1 minute')
        assert.strictEqual(yield* Queue.take(calls), 'renew')
      }
      assert.strictEqual(yield* Queue.take(calls), 'drop')
      yield* TestClock.adjust('1 hour')
      yield* send([left])
      assert.deepStrictEqual(yield* Queue.takeAll(calls), ['put file'], 'no renewal after it was let go')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('goes with the message when `artifacts.uploadEarly` is off', () =>
    Effect.gen(function* () {
      const { calls, attach, send } = yield* page({ uploadEarly: false })
      yield* send([yield* attach('later')])
      const seen = yield* Queue.takeAll(calls)
      assert.deepStrictEqual(seen, ['put file'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
