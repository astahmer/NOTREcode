import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * The band under an iPhone's status bar is one solid strip of the page's background, never a blur.
 *
 * The page draws under the status bar (`viewport-fit=cover`, `black-translucent`), and the shell padded that band with
 * its background. A theme's full-window overlay (the Christmas snowfall: `position: fixed; inset: 0; z-index: 25`, see-
 * through between its flakes) still covered it, so the topmost fixed thing touching the top edge was transparent and
 * moving. iOS 26 Safari tints the status bar from such an element and blurs what moves under it when it is see-through:
 * the owner saw a blur over the top ~50 px. The shell now lays a fixed, opaque strip of `bg` over that band, above any
 * theme overlay and below dialogs.
 *
 * Chromium has no status bar: the test sets the safe-area insets an iPhone reports (`Emulation.setSafeAreaInsetsOverride`),
 * puts a fixed full-window layer where a theme's overlay sits, and reads the band's pixels. Red-first: before the
 * change the band showed the overlay's colour.
 */
const phone: Viewport = { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true }
const statusBar = 47

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

/** The band's pixels, read back from a screenshot of it: how many differ from the page's own background. */
const bandPixels = (page: Page) =>
  Effect.promise(async () => {
    const png = await page.screenshot({ clip: { x: 0, y: 0, width: phone.width, height: statusBar }, animations: 'disabled' })
    return page.evaluate(async encoded => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${encoded}`)).blob())
      const canvas = new OffscreenCanvas(image.width, image.height)
      const context = canvas.getContext('2d')
      if (context === null) throw new Error('no 2d context')
      context.drawImage(image, 0, 0)
      const probe = new OffscreenCanvas(1, 1).getContext('2d')
      if (probe === null) throw new Error('no 2d context')
      probe.fillStyle = getComputedStyle(document.body).getPropertyValue('--notre-color-bg').trim()
      probe.fillRect(0, 0, 1, 1)
      const [r, g, b] = probe.getImageData(0, 0, 1, 1).data
      const data = context.getImageData(0, 0, image.width, image.height).data
      let off = 0
      for (let index = 0; index < data.length; index += 4)
        if (Math.abs((data[index] ?? 0) - (r ?? 0)) > 2 || Math.abs((data[index + 1] ?? 0) - (g ?? 0)) > 2 || Math.abs((data[index + 2] ?? 0) - (b ?? 0)) > 2)
          off += 1
      return { off, total: data.length / 4 }
    }, png.toString('base64'))
  })

/** Every element (and pseudo-element) over the band that blurs what is behind it or itself. */
const blurOverBand = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(band => {
      const found: Array<string> = []
      for (const element of document.querySelectorAll('*')) {
        const box = element.getBoundingClientRect()
        for (const pseudo of [null, '::before', '::after']) {
          const style = getComputedStyle(element, pseudo)
          const covers = pseudo === null ? box.top < band && box.bottom > 0 && box.width > 0 : style.position === 'fixed' || box.top < band
          if (!covers) continue
          const backdrop = style.backdropFilter || style.getPropertyValue('-webkit-backdrop-filter')
          if ((backdrop !== '' && backdrop !== 'none') || style.filter.includes('blur'))
            found.push(`${element.tagName.toLowerCase()}${element.id === '' ? '' : `#${element.id}`}${pseudo ?? ''}: ${backdrop} ${style.filter}`)
        }
      }
      return found
    }, statusBar),
  )

describe('the band under a phone status bar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'is one solid strip of the page background over a theme overlay, and nothing over it blurs',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]))
          const page = yield* open(phone)
          yield* ready(page)
          yield* Effect.promise(async () => {
            const cdp = await page.context().newCDPSession(page)
            await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: statusBar, bottom: 34, left: 0, right: 0 } })
          })
          const inset = yield* Effect.promise(() =>
            page.evaluate(() => {
              const probe = document.createElement('div')
              probe.style.paddingTop = 'env(safe-area-inset-top)'
              document.body.append(probe)
              const value = getComputedStyle(probe).paddingTop
              probe.remove()
              return value
            }),
          )
          assert.strictEqual(inset, `${String(statusBar)}px`, 'Chromium reports the iPhone status bar inset')
          // Where a theme's full-window overlay sits (the Christmas snowfall), painted solid so any of it in the band shows.
          yield* Effect.promise(() =>
            page.evaluate(() => {
              const overlay = document.createElement('div')
              overlay.id = 'theme-overlay-stand-in'
              Object.assign(overlay.style, { position: 'fixed', inset: '0', zIndex: '25', pointerEvents: 'none', background: 'rgb(255 0 0 / 0.6)' })
              document.body.append(overlay)
            }),
          )
          const band = yield* bandPixels(page)
          assert.strictEqual(
            band.off,
            0,
            `the status bar band is the page background, not the overlay (${String(band.off)} of ${String(band.total)} px differ)`,
          )
          assert.deepStrictEqual(yield* blurOverBand(page), [], 'nothing over the status bar band blurs')
          yield* Effect.promise(() => page.evaluate(() => document.getElementById('theme-overlay-stand-in')?.remove()))
          yield* paths.shoot(page, 'phone-safe-area-01-band.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // One dev process and one Chromium page.
      60_000,
    )
  })
})
