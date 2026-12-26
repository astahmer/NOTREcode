import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { attachmentReads } from '@notrecode/web-plugin/attachment-reads'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { checkImages, pathReadFailure, readFiles } from '@notrecode/threads/web/attachment-io'
import { pageMaxBytes } from '@notrecode/threads/web/attachment-limit'
import { maxBytes } from '@notrecode/threads/web/attachments'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'

/**
 * A dropped folder reaches the page as a `File` like any other (`DataTransfer.files`), with no bytes behind it: the
 * browser fails its read (Chrome: `NotFoundError`). This one fails the same way, so the read is proven per file.
 */
class DroppedFolder extends File {
  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    return new ReadableStream({ pull: controller => controller.error(new DOMException('A requested file or directory could not be found', 'NotFoundError')) })
  }
}

/** A page on an installation whose `artifacts.maxBytes` is `limit`, or on one that does not answer for it. */
const pageWith = (limit?: number) =>
  Effect.map(
    SceneKernel.make({
      scene: 'attachment-limit',
      fixtures:
        limit === undefined ? [] : [{ operation: 'config.get', reply: { ok: true, output: { settings: [{ key: 'artifacts.maxBytes', value: limit }] } } }],
    }),
    scene => scene.client,
  )

describe('reading dropped files', () => {
  it.effect('a folder dropped beside a file is named as unreadable, and the file is still attached', () =>
    Effect.gen(function* () {
      const read = yield* readFiles(yield* pageWith(), [
        new DroppedFolder([], 'src', { type: '' }),
        new File(['# Notes\n'], 'notes.md', { type: 'text/markdown' }),
      ])
      assert.deepStrictEqual(
        read.items.map(item => item.name),
        ['notes.md'],
      )
      assert.deepStrictEqual(read.unreadable, ['src'])
      assert.deepStrictEqual(read.tooLarge, [])
    }),
  )

  it.effect('a file at the limit is attached; one byte over is named as too large', () =>
    Effect.gen(function* () {
      const read = yield* readFiles(yield* pageWith(), [new File([new Uint8Array(maxBytes)], 'fits.pdf'), new File([new Uint8Array(maxBytes + 1)], 'over.pdf')])
      assert.deepStrictEqual(
        read.items.map(item => item.name),
        ['fits.pdf'],
      )
      assert.deepStrictEqual(read.tooLarge, ['over.pdf'])
    }),
  )

  it.effect('the limit is the one the installation sets, lower or higher than the default', () =>
    Effect.gen(function* () {
      const low = yield* readFiles(yield* pageWith(4), [new File(['1234'], 'fits.txt'), new File(['12345'], 'over.txt')])
      assert.deepStrictEqual(low.tooLarge, ['over.txt'])
      assert.strictEqual(low.limit, 4)
      const high = yield* readFiles(yield* pageWith(300 * 1024 * 1024), [new File(['1'], 'note.txt')])
      assert.strictEqual(high.limit, 300 * 1024 * 1024)
      const beyond = yield* readFiles(yield* pageWith(1024 * 1024 * 1024), [new File(['1'], 'note.txt')])
      assert.strictEqual(beyond.limit, pageMaxBytes, 'a page cannot hold more than one string can')
    }),
  )

  /** A server too busy to answer: the call for its limit stays open. */
  const busyPage = Effect.map(pageWith(), client => ({ ...client, invokeById: () => Effect.never }))

  it.effect('a pasted file is there at once while the server is too busy to answer', () =>
    Effect.gen(function* () {
      const reading = yield* Effect.forkChild(readFiles(yield* busyPage, [new File(['a long paste'], 'pasted.txt', { type: 'text/plain' })]))
      yield* TestClock.adjust('100 millis')
      const read = yield* Fiber.join(reading)
      assert.deepStrictEqual(
        read.items.map(item => item.name),
        ['pasted.txt'],
      )
    }),
  )

  it.effect('a file over the default waits for the limit the installation may have raised', () =>
    Effect.gen(function* () {
      const reading = yield* Effect.forkChild(readFiles(yield* busyPage, [new File([new Uint8Array(maxBytes + 1)], 'over.pdf')]))
      yield* TestClock.adjust('2 seconds')
      assert.isUndefined(reading.pollUnsafe(), 'still waiting for the answer')
      yield* TestClock.adjust('1 second')
      assert.deepStrictEqual((yield* Fiber.join(reading)).tooLarge, ['over.pdf'])
    }),
  )
})

/**
 * A picture a person's message names is read by the page through `fs.readImage`, which a server without its file tools
 * (no project folder) does not have; the transport words that like an unexposed operation, so the page said "ask the
 * owner to expose it" (owner, 2026-12-07). The page now says what it can and cannot do, and the two ways out.
 */
describe('a named picture the server will not read for the page', () => {
  it('names the cause and the next steps instead of asking to expose an operation', () => {
    const refused = new OperationDenied({ operationId: 'fs.readImage', by: 'transport', reason: 'fs.readImage is not exposed by this server', hint: 'x' })
    const text = describeError(pathReadFailure(refused, 'shots/a.png'))
    assert.include(text, 'shots/a.png')
    assert.include(text, 'does not read files for this page')
    assert.include(text, 'project folder')
    assert.notInclude(text, 'expose it')
    const other = new OperationDenied({ operationId: 'fs.readImage', by: 'policy', reason: 'outside the workspace', hint: 'y' })
    assert.strictEqual(pathReadFailure(other, 'a.png'), other)
  })

  it.effect('says what happened in one line, never the hint the server writes for an agent', () =>
    Effect.gen(function* () {
      const { client } = yield* SceneKernel.make({ scene: 'missing-picture', fixtures: [] })
      const before = attachmentReads.of()
      const hint = 'Nothing exists at a.png. Find the right path with fs.glob (pattern "a.png") and read it.'
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          attachmentReads.provide({ ...before, checkImages: () => Effect.succeed({ images: [{ path: 'a.png', problem: { _tag: 'FileNotFound', hint } }] }) }),
        ),
        () => Effect.sync(() => attachmentReads.provide(before)),
      )
      assert.deepStrictEqual(yield* checkImages(client, { paths: ['a.png'], threadId: 't1' }), [{ uri: 'a.png', reason: 'This file is gone.' }])
    }),
  )
})
