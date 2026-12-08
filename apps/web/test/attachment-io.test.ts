import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@maocode/kernel'
import { describeError } from '@maocode/web-plugin/errors'
import { Effect } from 'effect'
import { pathReadFailure, readFiles } from '../src/web/shell/thread/attachment-io.ts'

/**
 * A dropped folder reaches the page as a `File` like any other (`DataTransfer.files`), with no bytes behind it: the
 * browser fails its read (Chrome: `NotFoundError`). This one fails the same way, so the read is proven per file.
 */
class DroppedFolder extends File {
  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    return new ReadableStream({ pull: controller => controller.error(new DOMException('A requested file or directory could not be found', 'NotFoundError')) })
  }
}

describe('reading dropped files', () => {
  it.effect('a folder dropped beside a file is named as unreadable, and the file is still attached', () =>
    Effect.gen(function* () {
      const read = yield* readFiles([new DroppedFolder([], 'src', { type: '' }), new File(['# Notes\n'], 'notes.md', { type: 'text/markdown' })])
      assert.deepStrictEqual(
        read.items.map(item => item.name),
        ['notes.md'],
      )
      assert.deepStrictEqual(read.unreadable, ['src'])
      assert.deepStrictEqual(read.tooLarge, [])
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
})
