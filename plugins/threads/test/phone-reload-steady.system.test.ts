import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true }

/**
 * An iPhone's bottom bar stays on screen after New, and its places stand where they will stay from the first frame of a
 * reload.
 *
 * Red-first: New focuses the composer, for which iOS raises no keyboard, and the bar stepped aside on the focus alone
 * until the page was loaded again; a reload drew four places, then five once the PRs plugin registered; and the composer
 * jumped 44 px as the chips under it arrived.
 */
const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'

declare global {
  interface Window {
    drawnFrames?: { readonly bars: Set<string>; readonly composers: Set<number>; readonly searches: Set<number> }
  }
}

/** Notes, at each frame, where the bar's places, the composer and the list's search stand. */
const watchFrames = (page: Page) =>
  Effect.promise(() =>
    page.addInitScript(agent => {
      Object.defineProperty(navigator, 'userAgent', { get: () => agent })
      const frames = { bars: new Set<string>(), composers: new Set<number>(), searches: new Set<number>() }
      window.drawnFrames = frames
      const top = (selector: string, into: Set<number>) => {
        const box = document.querySelector(selector)?.getBoundingClientRect()
        if (box !== undefined && box.width > 0) into.add(Math.round(box.top))
      }
      const read = () => {
        const places = [...document.querySelectorAll('#phone-nav [data-phone-nav-item]')]
        if (places.length > 0) frames.bars.add(places.map(each => `${each.id}@${String(Math.round(each.getBoundingClientRect().left))}`).join(' '))
        top('[data-part="composer-card"]', frames.composers)
        top('#thread-search', frames.searches)
        requestAnimationFrame(read)
      }
      requestAnimationFrame(read)
    }, iPhone),
  )

const reload = (page: Page) =>
  Effect.promise(async () => {
    await page.reload()
    await page.locator('#phone-nav-pull-requests').waitFor({ state: 'visible', timeout: 20_000 })
    await page.waitForLoadState('networkidle')
    const seen = await page.evaluate(() => ({
      bars: [...(window.drawnFrames?.bars ?? [])],
      composers: [...(window.drawnFrames?.composers ?? [])],
      searches: [...(window.drawnFrames?.searches ?? [])],
    }))
    return seen
  })

describe('a phone page after New and after a reload', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps its bar on screen, and draws each part where it stays',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(phone)
          yield* watchFrames(page)
          yield* reload(page)

          yield* Effect.promise(() => page.locator('#phone-nav-threads').tap())
          yield* seeVisible(page, '#phone-nav-threads[aria-current="page"]', 10_000)
          yield* Effect.promise(() => page.locator('#phone-nav-new').tap())
          yield* Effect.promise(() => page.locator('#message-draft:focus').waitFor({ timeout: 10_000 }))
          assert.isTrue(yield* Effect.promise(() => page.locator('#phone-nav').isVisible()), 'the bar stays: no keyboard covers it')

          const newPage = yield* reload(page)
          assert.strictEqual(newPage.bars.length, 1, `the bar's places never move: ${newPage.bars.join(' | ')}`)
          assert.strictEqual(newPage.composers.length, 1, `the composer never moves: ${newPage.composers.join(', ')}`)

          yield* Effect.promise(() => page.locator('#phone-nav-threads').tap())
          yield* seeVisible(page, '#thread-search', 10_000)
          const list = yield* reload(page)
          assert.strictEqual(list.bars.length, 1, `the bar's places never move: ${list.bars.join(' | ')}`)
          assert.strictEqual(list.searches.length, 1, `the list's search never moves: ${list.searches.join(', ')}`)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      90_000,
    )
  })
})
