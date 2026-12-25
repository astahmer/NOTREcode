import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { loadSharp } from '@notrecode/artifacts/image'
import { composerValue, DevSession, fill, platform, press, seeAttached, seeText, SessionLayer, type Viewport } from '@notrecode/web-testing'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { Digest } from 'effect/crypto'

/**
 * DSH's image gallery: a sent image's thumbnail opens it at full size; → and ← walk every image the thread holds, in the
 * order they were sent, Home and End go to the ends, and Escape closes it, wherever the focus is.
 *
 * And pictures a message names by path (owner, 2026-12-24: "showing & opening images takes ages", "the left-right arrow
 * keys do not navigate between images anymore"). An agent's are copied and drawn over HTTP, a person's are read from the
 * workspace. The page reads them before the reader points at one, so a server too busy to answer holds up neither the
 * hover card, nor the viewer, nor the next picture.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const colours = ['#3b6fe0', '#e0703b', '#3ba55d']
const shots = colours.map((_, at) => `shots/s${at + 1}.png`)
const mine = colours.map((_, at) => `mine/m${at + 1}.png`)
/** Pictures a long answer names, with more than a screen of words between one and the next. */
const many = Array.from({ length: 12 }, (_, at) => `many/p${at + 1}.png`)
/** The digest each written picture is stored under, by its name: the address the page asks for carries it. */
const digests = new Map<string, string>()
const linked = (names: ReadonlyArray<string>) => names.map(name => `\`${name}\``).join(', ')

const pictures = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-image-links-' })
  const sharp = yield* loadSharp
  const digest = yield* Digest.Digest
  for (const names of [shots, mine, many])
    for (const [at, name] of names.entries()) {
      const png = yield* Effect.promise(() =>
        sharp({ create: { width: 1600, height: 1000, channels: 3, background: colours[at] ?? { r: at * 20, g: 90, b: 160 } } })
          .png()
          .toBuffer(),
      )
      digests.set(name, yield* digest.digestHex(Digest.sha256, new Uint8Array(png)))
      yield* fs.makeDirectory(path.dirname(path.join(project, name)), { recursive: true })
      yield* fs.writeFile(path.join(project, name), new Uint8Array(png))
    }

  return project
})

const drawn = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      target => {
        const image = document.querySelector(target)
        return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
      },
      selector,
      { timeout: 10_000 },
    ),
  )

const focusDraft = (page: Page) =>
  Effect.promise(() => page.locator('#message-draft').evaluate(node => (node instanceof HTMLElement ? node.focus() : undefined)))

/** Each thread's turn by the words it is sent with: the tests share one server and its script. */
const charts = { match: 'Compare these versions', text: ['Two charts received.'] }
const named = { match: 'Look at', text: [`Pictures: ${linked(shots)}.`] }
/** The first picture is the answer's first words and the last its last ones: one is near wherever the thread opens. */
const words = Array.from({ length: 40 }, (_, line) => `Line ${line + 1} of the step.`).join('\n\n')
const long = { match: 'A long report', text: [many.map(name => `Step \`${name}\``).join(`\n\n${words}\n\n`)] }
const session = Layer.unwrap(
  Effect.map(pictures, project =>
    SessionLayer({ script: JSON.stringify([charts, charts, named, named, named, named, long]), devArgs: ['--project', project] }),
  ),
).pipe(Layer.provideMerge(Layer.merge(platform, Digest.layerWebCrypto)))

/** Pastes two generated PNGs in one clipboard event, so their order is the order they are sent in. */
const pasteImages = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      const png = async (color: string) => {
        const canvas = document.createElement('canvas')
        canvas.width = 480
        canvas.height = 300
        const context = canvas.getContext('2d')
        if (context === null) throw new Error('no 2d canvas')
        context.fillStyle = '#f4f6fb'
        context.fillRect(0, 0, 480, 300)
        context.fillStyle = color
        context.fillRect(40, 60, 400, 180)
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
        if (blob === null) throw new Error('no png')
        return blob
      }
      const transfer = new DataTransfer()
      transfer.items.add(new File([await png('#3b6fe0')], 'first.png', { type: 'image/png' }))
      transfer.items.add(new File([await png('#e0703b')], 'second.png', { type: 'image/png' }))
      document.querySelector<HTMLTextAreaElement>('#message-draft')?.focus()
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true }))
    }),
  )

const ImageRead = Schema.Struct({
  id: Schema.String,
  operation: Schema.Literal('fs.readImage'),
  input: Schema.Struct({ path: Schema.String, size: Schema.optionalKey(Schema.String) }),
})
const isImageRead = Schema.is(ImageRead)
const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
/** Several calls the page sends as one frame. */
const isJoined = Schema.is(Schema.Struct({ calls: Schema.Array(Schema.Unknown) }))
const isAnswer = Schema.is(Schema.Struct({ id: Schema.String }))

/**
 * Records when the page asks for each file of the workspace and when it gets it; `holds` keeps an answer back until
 * `release`. `inLine` names the reads that left with other calls, so behind the page's side reads.
 */
const watchReads = (page: Page, holds: (read: string) => boolean) =>
  Effect.promise(async () => {
    const events: Array<string> = []
    const inLine: Array<string> = []
    const names = new Map<string, string>()
    const held = new Map<string, () => void>()
    const waiting = new Set<() => void>()
    const tell = () => {
      for (const look of waiting) look()
    }
    const add = (event: string) => {
      events.push(event)
      tell()
    }
    await page.routeWebSocket(/.*/u, socket => {
      const server = socket.connectToServer()
      socket.onMessage(message => {
        const frame = decodeFrame(String(message))
        const calls = isJoined(frame) ? frame.calls : [frame]
        for (const call of calls)
          if (isImageRead(call)) {
            const read = `${call.input.size ?? 'whole'} ${call.input.path}`
            names.set(call.id, read)
            if (calls.length > 1) inLine.push(read)
            add(`asked ${read}`)
          }
        server.send(message)
      })
      server.onMessage(message => {
        const answer = decodeFrame(String(message))
        const read = isAnswer(answer) ? names.get(answer.id) : undefined
        const pass = () => {
          if (read !== undefined) add(`got ${read}`)
          socket.send(message)
        }
        if (read === undefined || !holds(read)) return pass()
        held.set(read, pass)
        tell()
      })
    })
    return {
      events,
      inLine,
      release: (read: string) => held.get(read)?.(),
      seen: (wanted: (events: ReadonlyArray<string>) => boolean) =>
        Effect.promise(
          () =>
            new Promise<void>(resolve => {
              const look = () => {
                if (!wanted(events)) return
                waiting.delete(look)
                resolve()
              }
              waiting.add(look)
              look()
            }),
        ),
      isHeld: (read: string) => held.has(read),
    }
  })

const shown = (page: Page) => Effect.promise(() => page.locator('[data-gallery-image]').getAttribute('alt'))

/** The sizes a reader opens pictures at: the viewer's parts must fit each of them. */
const windows = {
  desktop: [
    { width: 1280, height: 800 },
    { width: 900, height: 480 },
  ],
  phone: [
    { width: 390, height: 844 },
    { width: 390, height: 600 },
  ],
} as const

/** The open viewer's picture, caption, Close and strip, top to bottom, with the pixels each pair overlaps and what sticks out of the window. */
const collisions = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const boxOf = (selector: string) => {
        const node = document.querySelector(selector)
        if (node === null) throw new Error(`${selector} is not drawn`)
        return node.getBoundingClientRect()
      }
      const parts = [
        ['picture', boxOf('[data-part="gallery-stage"]')],
        ['caption', boxOf('[data-part="gallery-caption"]')],
        ['strip', boxOf('[data-part="gallery-strip"]')],
      ] as const
      const close = boxOf('#image-gallery-close')
      const under = document.elementFromPoint(close.left + close.width / 2, close.bottom - 2)
      return [
        ...parts.slice(1).flatMap(([name, box], at) => {
          const above = parts[at]
          return above !== undefined && above[1].bottom > box.top ? [`${name} covers ${above[1].bottom - box.top} px of the ${above[0]}`] : []
        }),
        ...parts.flatMap(([name, box]) =>
          box.top < 0 || box.bottom > innerHeight || box.left < 0 || box.right > innerWidth ? [`${name} leaves the window`] : [],
        ),
        ...(under?.closest('#image-gallery-close') === null ? ['Close is covered'] : []),
      ]
    }),
  )

describe('web: the image gallery', () => {
  it.layer(session, { excludeTestServices: true, timeout: '90 seconds' })(it => {
    it.effect(
      'opens a sent image from its thumbnail, steps through the thread’s images, and closes on Escape',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* DevSession
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* seeAttached(page, '#message-draft')
            yield* fill(page, '#message-draft', 'Compare these versions')
            yield* Effect.promise(() =>
              page.locator('#message-draft').evaluate(node => {
                if (!('setSelectionRange' in node) || typeof node.setSelectionRange !== 'function') throw new Error('No composer selection API')
                node.setSelectionRange(0, 0)
              }),
            )
            yield* pasteImages(page)
            yield* Effect.promise(() => page.locator('#attachment-tray [data-part="pending-file"] img').nth(1).waitFor({ state: 'attached', timeout: 10_000 }))
            // The names land in the draft after the tray draws the files.
            yield* Effect.promise(() =>
              page.waitForFunction(
                wanted => {
                  const field = document.querySelector('#message-draft')
                  return field !== null && 'value' in field && field.value === wanted
                },
                '@Image1 @Image2 Compare these versions',
                { timeout: 10_000 },
              ),
            )
            // Each thumbnail names the number a message gives the image, on its open button and its × (owner round 33).
            const second = page.getByRole('button', { name: 'Open Image 2, second.png', exact: true })
            yield* Effect.promise(() => second.waitFor({ state: 'visible', timeout: 10_000 }))
            if (viewport.touch !== true) yield* Effect.promise(() => second.hover())
            yield* paths.shoot(page, `web-thread-ux/tray-numbers-${viewport.name}.png`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Two charts received.')
            // Owner 2026-12-11: each picture sits where the words name it (`@Image2`), not in a row under them.
            const inline = page.locator('#messages [data-part="message-text"] [data-part="inline-image"]')
            yield* Effect.promise(() => inline.nth(1).waitFor({ state: 'visible', timeout: 10_000 }))
            assert.deepStrictEqual(yield* Effect.promise(() => inline.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-image-ref')))), [
              '@Image1',
              '@Image2',
            ])
            assert.strictEqual(yield* Effect.promise(() => page.locator('#messages [data-part="message-files"]').count()), 0, 'no row of the same pictures')
            const loaded = yield* Effect.promise(() =>
              inline.locator('img').evaluateAll(images => images.map(image => image instanceof HTMLImageElement && image.naturalWidth > 0)),
            )
            assert.deepStrictEqual(loaded, [true, true], 'the pictures are drawn, not blank boxes')
            yield* paths.shoot(page, `web-thread-ux/message-inline-images-${viewport.name}.png`)

            // Opened with the message field focused, as a reader who was typing does.
            yield* Effect.promise(() => page.locator('#message-draft').click())
            yield* Effect.promise(() => inline.first().click())
            yield* seeText(page, '[data-part="gallery-count"]', '1 of 2 · first.png')
            yield* seeText(page, '[data-gallery-thumb] [data-part="thumb-number"] >> nth=1', '2')
            assert.strictEqual(yield* shown(page), 'first.png')
            yield* paths.shoot(page, `web-thread-ux/gallery-${viewport.name}.png`)
            yield* Effect.promise(() => page.keyboard.press('ArrowRight'))
            yield* seeText(page, '[data-part="gallery-count"]', '2 of 2 · second.png')
            yield* Effect.promise(() => page.locator('[aria-label="Previous image"]').click())
            yield* seeText(page, '[data-part="gallery-count"]', '1 of 2 · first.png')
            // The last picture turns the pressed Next button off, and the focus falls to the page: the keys still answer.
            yield* Effect.promise(() => page.locator('[aria-label="Next image"]').click())
            yield* seeText(page, '[data-part="gallery-count"]', '2 of 2 · second.png')
            yield* Effect.promise(() => page.keyboard.press('ArrowLeft'))
            yield* seeText(page, '[data-part="gallery-count"]', '1 of 2 · first.png')
            // The message field takes the focus back while the viewer is open: every key is still the viewer's.
            const draft = yield* Effect.promise(() => composerValue(page.locator('#message-draft')))
            yield* Effect.promise(() => page.locator('#message-draft').evaluate(node => (node instanceof HTMLElement ? node.focus() : undefined)))
            for (const [key, name] of [
              ['End', '2 of 2 · second.png'],
              ['Home', '1 of 2 · first.png'],
              ['ArrowRight', '2 of 2 · second.png'],
              ['ArrowLeft', '1 of 2 · first.png'],
            ] as const) {
              yield* Effect.promise(() => page.keyboard.press(key))
              yield* seeText(page, '[data-part="gallery-count"]', name)
            }
            assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), draft, 'the draft is untouched')
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* Effect.promise(() => page.locator('[data-gallery-image]').waitFor({ state: 'detached', timeout: 5_000 }))
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      // Chromium at two viewports, two uploads each.
      90_000,
    )

    it.effect(
      'draw without waiting for a busy server, and the viewer’s keys work with the message field focused',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* DevSession

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Look at ${linked(mine)}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Pictures:')
            const link = (name: string) => page.locator(`[data-image-ref="${name}"]`).last()
            // The page reads the pictures of the thread by itself: nobody has pointed at one yet.
            const answered = new Set<string>()
            const network = yield* Effect.promise(() => page.context().newCDPSession(page))
            yield* Effect.promise(() => network.send('Network.enable'))
            // Chrome's own latency, not an intercepted route: interception turns the browser's cache off.
            const serverAnswersAfter = (latency: number) =>
              Effect.promise(() => network.send('Network.emulateNetworkConditions', { offline: false, latency, downloadThroughput: -1, uploadThroughput: -1 }))
            const readAhead = (whole: boolean, wanted: number) =>
              Effect.promise(async () => {
                const seen = () => [...answered].filter(url => url.includes('size=preview') !== whole).length
                while (seen() < wanted) await page.waitForEvent('requestfinished', { timeout: 10_000 })
              })
            page.on('requestfinished', request => {
              if (request.url().includes('/artifacts/')) answered.add(request.url())
            })
            yield* Effect.promise(() => page.reload())
            yield* Effect.promise(() => link('shots/s1.png').waitFor({ state: 'visible', timeout: 10_000 }))
            yield* readAhead(false, shots.length)

            if (viewport.touch !== true) {
              yield* serverAnswersAfter(60_000)
              yield* Effect.promise(() => link('shots/s2.png').hover())
              yield* drawn(page, '[data-image-preview] img')
              yield* paths.shoot(page, `web-thread-ux/image-link-hover-${viewport.name}.png`)
              yield* Effect.promise(() => page.mouse.move(0, 0))
              yield* Effect.promise(() => page.locator('[data-image-preview]').waitFor({ state: 'detached', timeout: 10_000 }))
              yield* serverAnswersAfter(0)
            }

            for (const names of [shots, mine]) {
              const name = (at: number) => names[at]?.split('/').at(-1) ?? ''
              const shows = (at: number) =>
                Effect.promise(() => page.locator(`img[data-gallery-image][alt="${name(at)}"]`).waitFor({ state: 'visible', timeout: 10_000 }))
              yield* fill(page, '#message-draft', 'a draft')
              yield* focusDraft(page)
              yield* Effect.promise(() => (viewport.touch === true ? link(names[1] ?? '').tap() : link(names[1] ?? '').click()))
              yield* drawn(page, `img[data-gallery-image][alt="${name(1)}"]`)
              if (names === shots) {
                // The open picture and the ones beside it arrive whole; then the server stops answering.
                yield* readAhead(true, shots.length)
                yield* serverAnswersAfter(60_000)
              }
              yield* Effect.promise(() => page.keyboard.press('ArrowRight'))
              yield* drawn(page, `img[data-gallery-image][alt="${name(2)}"]`)
              if (names === shots) {
                // The strip holds the pictures of both messages, and the count says what the arrows walk.
                yield* seeText(page, '[data-part="gallery-count"]', `3 of ${shots.length + mine.length} · s3.png`)
                yield* paths.shoot(page, `web-thread-ux/image-link-viewer-${viewport.name}.png`)
                for (const size of windows[viewport.name === 'phone' ? 'phone' : 'desktop']) {
                  yield* Effect.promise(() => page.setViewportSize(size))
                  yield* Effect.promise(() => page.waitForFunction(height => innerHeight === height, size.height, { timeout: 10_000 }))
                  assert.deepStrictEqual(yield* collisions(page), [], `at ${size.width} x ${size.height}`)
                }
                yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: viewport.height }))
              }
              // The message field takes the focus back while the viewer is open.
              yield* focusDraft(page)
              yield* Effect.promise(() => page.keyboard.press('ArrowLeft'))
              yield* shows(1)
              yield* focusDraft(page)
              yield* Effect.promise(() => page.keyboard.press('Home'))
              yield* Effect.promise(() => page.locator('[aria-label="Previous image"]:disabled').waitFor({ state: 'attached', timeout: 10_000 }))
              yield* focusDraft(page)
              yield* Effect.promise(() => page.keyboard.press('End'))
              yield* Effect.promise(() => page.locator('[aria-label="Next image"]:disabled').waitFor({ state: 'attached', timeout: 10_000 }))
              yield* focusDraft(page)
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* Effect.promise(() => page.locator('[data-gallery-image]').waitFor({ state: 'detached', timeout: 10_000 }))
              assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), 'a draft', 'the draft is untouched')
              yield* serverAnswersAfter(0)
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      // A page per viewport: a turn, a reload and two viewers each.
      90_000,
    )

    it.effect(
      'opened while two others load ahead, are asked for at once',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* DevSession
          const page = yield* open({ name: 'desktop', width: 1280, height: 800 })
          yield* fill(page, '#message-draft', 'Look at these')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Pictures:')

          // The first two previews asked for stay unanswered.
          const held: Array<string> = []
          const both = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          const stored = (url: URL) => url.pathname.includes('/artifacts/')
          yield* Effect.promise(() =>
            page.route(stored, async route => {
              const url = route.request().url()
              if (held.length < 2 && url.includes('size=preview')) {
                held.push(url)
                if (held.length === 2) both.resolve()
                await release.promise
              }
              await route.continue()
            }),
          )
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => both.promise)
          const third = shots.find(name => !held.some(url => url.includes(digests.get(name) ?? name))) ?? ''
          const others = shots.filter(name => name !== third)
          assert.strictEqual(others.length, 2, 'the two held ones are two of the answer’s pictures')
          const asksFor = (name: string) =>
            page.waitForRequest(request => request.url().includes(digests.get(name) ?? name) && !request.url().includes('size=preview'), { timeout: 10_000 })
          const beside = others.find(name => Math.abs(shots.indexOf(name) - shots.indexOf(third)) === 1) ?? ''
          const asked = [asksFor(third), asksFor(beside)]
          yield* Effect.promise(() => page.locator(`[data-image-ref="${third}"]`).last().click())
          yield* Effect.promise(() => Promise.all(asked))
          yield* drawn(page, `img[data-gallery-image][alt="${third.split('/').at(-1) ?? ''}"]`)
          release.resolve()
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [])
        }),
      // One page: a turn and a reload.
      60_000,
    )

    // Orchestrator 2026-12-25: whole files of megabytes were answered before the small preview of the picture just opened.
    it.effect(
      'are asked for in the order the reader needs them: the open one’s preview, its whole file, then the ones beside it',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* DevSession
          const page = yield* open({ name: 'desktop', width: 1280, height: 800 })
          yield* fill(page, '#message-draft', `Look at ${linked(mine)}`)
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Pictures:')

          let holding = true
          const reads = yield* watchReads(page, read => holding && read.startsWith('preview '))
          yield* Effect.promise(() => page.reload())
          const previews = (events: ReadonlyArray<string>) => mine.filter(name => events.includes(`asked preview ${name}`))
          yield* reads.seen(events => previews(events).length === 2)
          const target = mine.find(name => !previews(reads.events).includes(name)) ?? ''
          const beside = mine.filter(name => Math.abs(mine.indexOf(name) - mine.indexOf(target)) === 1)

          yield* Effect.promise(() => page.locator(`[data-image-ref="${target}"]`).last().click())
          yield* reads.seen(() => reads.isHeld(`preview ${target}`))
          // The viewer is open with nothing to draw: whatever it asks for beside the preview is asked for by now.
          yield* Effect.promise(() => page.locator(`[data-gallery-image="${target}"][aria-busy="true"]`).waitFor({ state: 'visible', timeout: 10_000 }))
          reads.release(`preview ${target}`)
          yield* drawn(page, `img[data-gallery-image][alt="${target.split('/').at(-1) ?? ''}"]`)
          yield* reads.seen(events => events.includes(`got whole ${target}`))
          holding = false
          for (const name of mine) if (name !== target) reads.release(`preview ${name}`)
          yield* reads.seen(events => beside.every(name => events.includes(`asked whole ${name}`)))

          const at = (event: string) => reads.events.indexOf(event)
          const order = [`asked preview ${target}`, `got preview ${target}`, `asked whole ${target}`, `got whole ${target}`]
          for (const name of beside)
            assert.deepStrictEqual(
              [...order, `asked whole ${name}`].toSorted((left, right) => at(left) - at(right)),
              [...order, `asked whole ${name}`],
              reads.events.join('\n'),
            )
          assert.deepStrictEqual(reads.inLine, [], 'no picture waits for the page to finish its side reads')
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [])
        }),
      // One page: a turn and a reload.
      60_000,
    )

    it.effect(
      'are read ahead two at a time, and only within a screen of the reader',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* DevSession
          const page = yield* open({ name: 'desktop', width: 1280, height: 800 })
          yield* fill(page, '#message-draft', 'A long report')
          yield* press(page, '#message-draft', 'Enter')
          const link = (at: number) => page.locator(`[data-image-ref="${many[at] ?? ''}"]`)
          yield* Effect.promise(() => link(many.length - 1).waitFor({ state: 'attached', timeout: 20_000 }))

          const network = yield* Effect.promise(() => page.context().newCDPSession(page))
          yield* Effect.promise(() => network.send('Network.enable'))
          // Slow enough that two asked for together are in flight together.
          yield* Effect.promise(() =>
            network.send('Network.emulateNetworkConditions', { offline: false, latency: 200, downloadThroughput: -1, uploadThroughput: -1 }),
          )
          const preview = (url: string) => url.includes('/artifacts/') && url.includes('size=preview')
          const asked = new Set<string>()
          let flying = 0
          let most = 0
          page.on('request', request => {
            if (!preview(request.url())) return
            asked.add(request.url())
            flying += 1
            most = Math.max(most, flying)
          })
          const landed = (request: { url: () => string }) => {
            if (preview(request.url())) flying -= 1
          }
          page.on('requestfinished', landed)
          page.on('requestfailed', landed)
          const oneMore = () => page.waitForEvent('requestfinished', { predicate: request => preview(request.url()), timeout: 10_000 })

          const first = oneMore()
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => first)
          yield* Effect.promise(() => link(many.length - 1).waitFor({ state: 'attached', timeout: 20_000 }))
          assert.isBelow(asked.size, 5, 'the pictures more than a screen away are not asked for')

          const before = asked.size
          const next = oneMore()
          // The middle is far from either end, wherever the thread opened.
          yield* Effect.promise(() => link(6).evaluate(node => node.scrollIntoView({ block: 'center' })))
          yield* Effect.promise(() => next)
          assert.isAbove(asked.size, before, 'a picture is asked for as the reader comes near it')
          assert.isAtMost(most, 2, 'two at a time')
          assert.isBelow(asked.size, many.length, 'the pictures passed over are never asked for')
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [])
        }),
      // One page: a long turn and a reload.
      60_000,
    )
  })
})
