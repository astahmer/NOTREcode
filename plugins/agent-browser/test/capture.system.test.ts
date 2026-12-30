import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { chromium } from 'playwright-core'
import { isNear, openCapture } from '../src/capture.ts'

/**
 * The claim: the pictures of a page come as it changes and one pixel for one, whatever its size; `stop` ends them; and a
 * browser on this machine counts as near. Against the real Chromium.
 */

const moving = `<!doctype html><style>html,body{margin:0}</style><h1>0</h1>
<script>let n=0;const next=()=>{document.querySelector('h1').textContent=n+=1;requestAnimationFrame(next)};next()</script>`

/** The size a JPEG says it has: its frame header follows the tables. */
const sizeOf = (bytes: Buffer) => {
  let at = 2
  while (at < bytes.length && bytes[at + 1] !== 0xc0) at += 2 + bytes.readUInt16BE(at + 2)

  return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) }
}

const browser = Effect.acquireRelease(
  Effect.promise(() => chromium.launch()),
  each => Effect.promise(() => each.close()),
)

describe('capture', () => {
  it.live(
    'sends more pictures than may be on their way at once, each at the odd size of its page, until it is stopped',
    () =>
      Effect.gen(function* () {
        const chrome = yield* browser
        yield* Effect.promise(async () => {
          const page = await chrome.newPage({ viewport: { width: 701, height: 543 } })
          assert.isTrue(await isNear(page), 'a browser on this machine is near')
          await page.setContent(moving)

          const pictures: Array<Buffer> = []
          const enough = Promise.withResolvers<void>()
          const capture = await openCapture(page, {
            width: 701,
            height: 543,
            quality: 100,
            onPicture: ({ jpeg, width, height }) => {
              assert.deepStrictEqual({ width, height }, { width: 701, height: 543 })
              pictures.push(jpeg)
              if (pictures.length === 40) enough.resolve()
            },
          })
          await enough.promise
          assert.deepStrictEqual(sizeOf(pictures[39] ?? Buffer.alloc(0)), { width: 701, height: 543 })

          await capture.stop()
          const count = pictures.length
          await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
          assert.strictEqual(pictures.length, count, 'none comes after the stop')
        })
      }).pipe(Effect.scoped),
    // Starts a browser.
    30_000,
  )
})
