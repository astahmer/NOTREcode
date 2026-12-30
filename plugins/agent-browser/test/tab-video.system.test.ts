import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { type BrowserContext, chromium, type Page } from 'playwright-core'
import { startOnCard } from '../src/graphics.ts'
import { type PictureColours, type VideoCodec, videoCodecs, videoColours } from '../src/protocol.ts'
import { addTabVideo, openTabVideo } from '../src/tab-video.ts'

/**
 * The claim: a browser started here makes the video of its own page, at the page's size and in the page's colours; it goes
 * over to another size and another tab, also one that hangs; and the page that makes it is nobody's tab. Against the real
 * Chromium.
 */

const plain = (colour: string) => `<!doctype html><style>html{background:${colour}}</style>`
const moving = `${plain('#e33')}<style>i{position:fixed;left:0;top:0;width:9px;height:9px;background:#000}</style><i></i>
<script>let n=0;const next=()=>{document.querySelector('i').style.opacity=(n+=1)%2;requestAnimationFrame(next)};next()</script>`

/** How a browser that makes its own video starts, in a new profile. */
const starter = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const folder = yield* fs.makeTempDirectoryScoped()
  const { args, ignoreDefaultArgs } = yield* Effect.promise(() => addTabVideo(`${folder}/live-view`))

  return (drawing: ReadonlyArray<string>, env?: Record<string, string | undefined>) =>
    chromium.launchPersistentContext(`${folder}/profile`, {
      channel: 'chromium',
      headless: true,
      viewport: { width: 701, height: 543 },
      deviceScaleFactor: 2,
      ignoreDefaultArgs,
      args: ['--force-device-scale-factor=2', ...args, ...drawing],
      ...(env === undefined ? {} : { env }),
    })
})

const browser = Effect.gen(function* () {
  const start = yield* starter
  return yield* Effect.acquireRelease(
    Effect.promise(() => start([])),
    each => Effect.promise(() => each.close()),
  )
})

/** One whose pages the graphics card draws; `undefined` on a machine that has none this account may use. */
const browserOnCard = Effect.gen(function* () {
  const start = yield* starter
  return yield* Effect.acquireRelease(
    Effect.promise(() => startOnCard(start)),
    each => Effect.promise(async () => each?.close()),
  )
})

/** What a viewer sees in the middle of a picture that stands by itself. */
const seenIn = async (viewer: Page, codec: VideoCodec, { data, colours }: { readonly data: string; readonly colours: PictureColours }) =>
  viewer.evaluate(
    async ({ data, ...settings }) => {
      const shown = Promise.withResolvers<{ width: number; height: number; colour: Array<number> }>()
      const decoder = new VideoDecoder({
        output: picture => {
          const { displayWidth: width, displayHeight: height } = picture
          const drawing = new OffscreenCanvas(width, height).getContext('2d')
          drawing?.drawImage(picture, 0, 0)
          picture.close()
          shown.resolve({ width, height, colour: [...(drawing?.getImageData(width / 2, height / 2, 1, 1).data ?? [])].slice(0, 3) })
        },
        error: shown.reject,
      })
      decoder.configure(settings)
      decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data: Uint8Array.from(atob(data), letter => letter.charCodeAt(0)) }))
      await decoder.flush()
      return shown.promise
    },
    { data, codec: videoCodecs[codec], colorSpace: videoColours(colours) },
  )

/** An empty page at an address that may decode a video. */
const openViewer = async (context: BrowserContext) => {
  const page = await context.newPage()
  await page.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: '' }))
  await page.goto('http://localhost/')
  return page
}

const isAbout = (colour: ReadonlyArray<number>, wanted: ReadonlyArray<number>) =>
  assert.isTrue(
    colour.every((each, at) => Math.abs(each - (wanted[at] ?? 0)) <= 4),
    `${colour.join()} is not ${wanted.join()}`,
  )

const red = [238, 51, 51]
const blue = [51, 51, 238]

describe('the video a browser makes of its own page', () => {
  for (const { codec, drawnBy, opened } of (['av1', 'vp9'] as const).flatMap(codec => [
    { codec, drawnBy: 'the processor', opened: browser },
    { codec, drawnBy: 'a graphics card', opened: browserOnCard },
  ])) {
    it.live(
      `has the size and the colours of the page as ${codec}, and follows it to another size and another tab, drawn by ${drawnBy}`,
      ({ skip }) =>
        Effect.gen(function* () {
          const context = yield* opened
          if (context === undefined) return skip('no graphics card this account may use')
          yield* Effect.promise(async () => {
            const viewer = await openViewer(context)
            const page = context.pages()[0] ?? (await context.newPage())
            await page.setContent(moving)
            const other = await context.newPage()
            await other.setContent(plain('#33e'))
            await page.bringToFront()
            const tabs = context.pages().length

            const video = await openTabVideo(context, { codec, onGone: () => assert.fail('the encoder went away') })
            assert.lengthOf(context.pages(), tabs, 'the page that makes the video is not a tab')
            let count = 0
            const enough = Promise.withResolvers<void>()
            const onPicture = () => {
              count += 1
              if (count === 20) enough.resolve()
            }
            await video.show(page, { width: 701, height: 543, ratio: 2, onPicture })
            await enough.promise
            const sharp = await video.encode({ key: true, quantizer: 14 })
            assert.deepInclude(sharp, { key: true, width: 701, height: 543 })
            const seen = await seenIn(viewer, codec, sharp)
            assert.deepInclude(seen, { width: 1402, height: 1086 })
            isAbout(seen.colour, red)
            assert.isFalse((await video.encode({ key: false, quantizer: 34 })).key, 'the next one builds on it')

            await page.setViewportSize({ width: 433, height: 611 })
            await video.show(page, { width: 433, height: 611, ratio: 1, onPicture })
            const small = await video.encode({ key: false, quantizer: 14 })
            assert.deepInclude(small, { key: true, width: 433, height: 611 }, 'another size starts anew')
            isAbout((await seenIn(viewer, codec, small)).colour, red)

            await other.bringToFront()
            const capture = await video.show(other, { width: 701, height: 543, ratio: 2, onPicture })
            isAbout((await seenIn(viewer, codec, await video.encode({ key: true, quantizer: 14 }))).colour, blue)
            await capture.stop()
            await video.close()
          })
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      // Starts a browser.
      30_000,
    )
  }

  it.live(
    'shows a page while it moves to another site, or says that it cannot',
    () =>
      Effect.gen(function* () {
        const context = yield* browser
        yield* Effect.promise(async () => {
          const page = context.pages()[0] ?? (await context.newPage())
          const video = await openTabVideo(context, { codec: 'av1', onGone: () => assert.fail('the encoder went away') })
          const how = { width: 701, height: 543, ratio: 2, onPicture: () => undefined }
          // Another process draws each of these pages, and it takes over anywhere between two steps of the capture.
          for (let turn = 0; turn < 24; turn += 1) {
            const moved = page.goto(turn % 3 === 0 ? 'about:blank' : `data:text/html,<h1>${turn}`)
            const capture = await video.show(page, how).catch((error: unknown) => {
              // About one in a thousand: Chromium keeps a capture that died in between, and allows no other of this tab.
              assert.match(String(error), /active stream/u)
              return undefined
            })
            await moved
            if (capture === undefined) break
            assert.isTrue((await video.encode({ key: true, quantizer: 34 })).key)
            await capture.stop()
          }
          await video.close()
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Starts a browser.
    30_000,
  )

  it.live(
    'says that it cannot show a page, instead of letting who asked wait',
    () =>
      Effect.gen(function* () {
        const context = yield* browser
        yield* Effect.promise(async () => {
          const page = context.pages()[0] ?? (await context.newPage())
          const how = { width: 701, height: 543, ratio: 2, onPicture: () => undefined }
          const open = () => openTabVideo(context, { codec: 'av1', onGone: () => assert.fail('the encoder went away') })
          const [first, second] = [await open(), await open()]
          await first.show(page, how)
          // Chromium allows one capture of a tab, as it does after one that died with the tab's process.
          const refused = await second.show(page, how).then(() => 'shown', String)
          assert.match(refused, /active stream/u)
          await first.close()
          await second.close()
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Starts a browser.
    30_000,
  )

  it.live(
    'shows a page that hangs, and says so when the page that makes the video goes away',
    () =>
      Effect.gen(function* () {
        const context = yield* browser
        yield* Effect.promise(async () => {
          const viewer = await openViewer(context)
          const page = context.pages()[0] ?? (await context.newPage())
          await page.setContent(plain('#33e'))
          await page.bringToFront()
          const gone = Promise.withResolvers<void>()
          const video = await openTabVideo(context, { codec: 'av1', onGone: gone.resolve })
          void page.evaluate('for (;;);').catch(() => undefined)
          await video.show(page, { width: 701, height: 543, ratio: 2, onPicture: () => undefined })
          isAbout((await seenIn(viewer, 'av1', await video.encode({ key: true, quantizer: 14 }))).colour, blue)

          const root = await context.browser()?.newBrowserCDPSession()
          const targets = (await root?.send('Target.getTargets'))?.targetInfos ?? []
          const hidden = targets.find(({ url }) => url.startsWith('chrome-extension://'))
          await root?.send('Target.closeTarget', { targetId: hidden?.targetId ?? '' })
          await gone.promise
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Starts a browser.
    30_000,
  )
})
