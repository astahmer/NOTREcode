import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { fsCheckImages, fsReadImage, workspaceRoot } from '../src/contracts.ts'
import { agentIn, alice, workspace } from './harness.ts'

/** The first bytes of a PNG: `iVBORw==` in base64. */
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

/**
 * `fs.readImage`: the web timeline's preview of an image a message names. It answers one image of the workspace as
 * base64 with its media type, refuses other files and anything outside the workspace, and a call that carries no thread
 * of its own (the page) reads in the thread it names — while an agent's call keeps its own thread whatever it names.
 */
describe('fs.readImage', () => {
  it.live('answers an image of the workspace as base64 with its media type', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'notes.txt': 'hello' } })
      yield* fs.makeDirectory(path.join(root, 'shots'))
      yield* fs.writeFile(path.join(root, 'shots/after.PNG'), png)
      const image = yield* kernel.invoke(fsReadImage, { path: 'shots/after.PNG' })
      assert.deepStrictEqual(image, { path: 'shots/after.PNG', mediaType: 'image/png', bytes: 4, base64: 'iVBORw==' })
      const text = yield* Effect.flip(kernel.invoke(fsReadImage, { path: 'notes.txt' }))
      assert.isTrue(text._tag === 'NotAnImage' && text.hint.includes('fs.read'))
      const outside = yield* Effect.flip(kernel.invoke(fsReadImage, { path: '../elsewhere.png' }))
      assert.strictEqual(outside._tag, 'PathOutsideWorkspace')
      const missing = yield* Effect.flip(kernel.invoke(fsReadImage, { path: 'shots/none.png' }))
      assert.strictEqual(missing._tag, 'FileNotFound')
    }),
  )

  it.live('reads in the named thread’s workspace for a call without a thread, never for an agent in another thread', () =>
    Effect.gen(function* () {
      const other = yield* workspace({})
      yield* other.fs.writeFile(other.path.join(other.root, 'b.png'), png)
      const main = yield* other.fs.makeTempDirectoryScoped({ prefix: 'tools-core-main-' })
      const perThread = definePlugin({
        id: 'per-thread-root',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(workspaceRoot).impl({
            name: 'per-thread',
            strength: 'normal',
            run: () => Effect.map(CurrentInvocation, invocation => ({ root: invocation.scope.thread === 'thread-b' ? other.root : main })),
          }),
        ]),
      })
      const { kernel } = yield* workspace({ plugins: [perThread], root: main })
      const read = yield* kernel.invoke(fsReadImage, { path: 'b.png', thread: 'thread-b' }).pipe(withInvocation(alice))
      assert.strictEqual(read.base64, 'iVBORw==')
      // An agent works in its own thread: naming another one reaches nothing there.
      const agent = yield* Effect.flip(kernel.invoke(fsReadImage, { path: 'b.png', thread: 'thread-b' }).pipe(withInvocation(agentIn('thread-a'))))
      assert.strictEqual(agent._tag, 'FileNotFound')
    }),
  )
})

describe('a picture of a thread without its folder', () => {
  it.live('is gone with a deleted folder, and a thread that has none is told so: neither is a server failure', () =>
    Effect.gen(function* () {
      const deleted = yield* workspace({})
      yield* deleted.fs.remove(deleted.root, { recursive: true })
      const gone = yield* Effect.flip(deleted.kernel.invoke(fsReadImage, { path: 'shots/a.png' }))
      assert.isTrue(gone._tag === 'FileNotFound' && gone.path === 'shots/a.png')
      const { kernel } = yield* workspace({})
      const none = yield* Effect.flip(kernel.invoke(fsReadImage, { path: 'shots/a.png', thread: 'thread-a' }).pipe(withInvocation(alice)))
      assert.isTrue(none._tag === 'FsFailure' && none.message.includes('no project folder'))
      const checked = yield* kernel.invoke(fsCheckImages, { paths: ['shots/a.png'], thread: 'thread-a' }).pipe(withInvocation(alice))
      assert.strictEqual(checked.images[0]?.problem?._tag, 'FsFailure')
    }),
  )
})

/** `fs.checkImages`: every image path a thread names, in one call, answered with the refusal `fs.readImage` would give. */
describe('fs.checkImages', () => {
  it.live('answers each path with the refusal a read would give, or null, reading none of them', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'notes.txt': 'hello' } })
      yield* fs.writeFile(path.join(root, 'after.png'), png)
      const checked = yield* kernel.invoke(fsCheckImages, { paths: ['after.png', 'none.png', '../elsewhere.png', 'notes.txt'] })
      assert.deepStrictEqual(
        checked.images.map(image => [image.path, image.problem?._tag ?? null]),
        [
          ['after.png', null],
          ['none.png', 'FileNotFound'],
          ['../elsewhere.png', 'PathOutsideWorkspace'],
          ['notes.txt', 'NotAnImage'],
        ],
      )
    }),
  )
})
