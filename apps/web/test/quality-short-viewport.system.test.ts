import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { composerValue, fill, openSession, platform, press, pressKey, type Viewport } from '@notrecode/web-testing'

/**
 * A short viewport (Q88): a phone-shaped Chromium page at 390 × 480, half the 390 × 844 the phone sessions measured
 * (the 2026-11-29 and 2026-11-30 mobile quality sessions), still keeps the composer the person is typing in inside
 * the window, keeps a timeline scroller of its own and adds no sideways pan, and a resize in either direction leaves
 * the field the person was typing in where it was.
 *
 * The probe is the point of this file: `getBoundingClientRect()` on the composer's own textarea, read while the field
 * has focus, held against `window.innerHeight`. A geometry check that silently reads nothing passes forever, so the
 * second case pushes the composer 2000 px down with a style tag and fails if the probe still calls it inside.
 *
 * 390 × 480 is not an operating system keyboard and Chromium's emulation is not a phone: the IME row, hardware Back
 * and the safe areas are unverified here, as the report says.
 */
const tall = { width: 390, height: 844 } as const
const short = { width: 390, height: 480 } as const
const phoneLight: Viewport = { name: 'phone-light', width: tall.width, height: tall.height, colorScheme: 'light', touch: true }
const phoneDark: Viewport = { ...phoneLight, colorScheme: 'dark' }
const desktopLight: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const desktopDark: Viewport = { ...desktopLight, colorScheme: 'dark' }

const title = 'A thread that outlives a short viewport'
const draft = 'a draft typed before the viewport shrank'

/** The composer's own box, read while the field has focus: the one measurement every case here shares. */
interface ComposerGeometry {
  readonly top: number
  readonly bottom: number
  readonly height: number
  readonly viewport: number
  readonly focused: boolean
}

const composerGeometry = (page: Page) =>
  Effect.promise(() =>
    page.locator('#message-draft').evaluate(node => {
      const rect = node.getBoundingClientRect()
      return {
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        height: Math.round(rect.height),
        viewport: globalThis.innerHeight,
        focused: document.activeElement === node,
      }
    }),
  )

/** The probe: a focused composer whose box sits between the top of the viewport and its bottom edge. */
const insideViewport = (geometry: ComposerGeometry) => geometry.focused && geometry.top >= 0 && geometry.bottom <= geometry.viewport

/** The measured line the report quotes: one geometry per step of the session. */
const line = (step: string, geometry: ComposerGeometry) =>
  `${step}: composer top ${geometry.top} bottom ${geometry.bottom} height ${geometry.height} of ${geometry.viewport} (focused ${geometry.focused})`

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

const focusedId = (page: Page) => Effect.promise(() => page.evaluate(() => document.activeElement?.id ?? ''))

/** Tabs until `id` has focus, and reports whether it got there: a bound keeps a walk that never arrives cheap. */
const tabTo = (page: Page, id: string, limit: number) =>
  Effect.promise(async () => {
    for (let step = 0; step < limit; step += 1) {
      if ((await page.evaluate(() => document.activeElement?.id ?? '')) === id) return true
      await page.keyboard.press('Tab')
    }
    return (await page.evaluate(() => document.activeElement?.id ?? '')) === id
  })

/**
 * Resizes and waits for the layout to settle inside the new height: the composer is the thing under test, so the wait
 * is on its own box, not on a clock.
 */
const resizeTo = (page: Page, size: { readonly width: number; readonly height: number }) =>
  Effect.promise(async () => {
    await page.setViewportSize({ width: size.width, height: size.height })
    await page.waitForFunction(
      height => {
        const field = document.querySelector('#message-draft')
        if (field === null) return false
        const rect = field.getBoundingClientRect()
        return rect.height > 0 && rect.top >= 0 && rect.bottom <= Math.min(height, globalThis.innerHeight)
      },
      size.height,
      { timeout: 10_000 },
    )
  })

/** The page's horizontal extent: a short viewport must not introduce a sideways pan either. */
const sidewaysPan = (page: Page) => Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))

/** The timeline's own scroller, which keeps a height of its own instead of collapsing under the composer. */
const timelineBox = (page: Page) =>
  Effect.promise(() =>
    page.locator('#messages').evaluate(node => {
      const rect = node.getBoundingClientRect()
      return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(node.clientHeight) }
    }),
  )

const drawer = (page: Page) => Effect.promise(() => page.locator('[data-sidebar="open"]').waitFor({ timeout: 5_000 }))
const drawerShut = (page: Page) => Effect.promise(() => page.locator('[data-sidebar="closed"]').waitFor({ timeout: 5_000 }))

describe('a short viewport', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the focused composer inside the viewport after 390×844 → 390×480 → 390×844',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }, { text: ['Again.'] }]))
          yield* fs.makeDirectory(path.join(paths.artifacts, 'quality-short-viewport'), { recursive: true })
          const page = yield* open(phoneLight)
          yield* ready(page)

          // 1. A first message, then an existing thread reopened from the Threads list over a new one.
          yield* fill(page, '#message-draft', title)
          yield* press(page, '#message-draft', 'Enter')
          yield* Effect.promise(() => page.getByText('Done.').filter({ visible: true }).first().waitFor({ timeout: 30_000 }))
          yield* paths.shoot(page, 'quality-short-viewport/phone-light.png')
          // The bar steps aside while the composer has the caret: put the caret down first, as a tap elsewhere does.
          yield* Effect.promise(() => page.locator('#message-draft').blur())
          yield* Effect.promise(() => page.locator('#phone-nav-threads').click())
          yield* Effect.promise(() => page.locator('#phone-nav-new').click())
          // The new thread's composer takes the caret, so the bar steps aside again until it is put down.
          yield* Effect.promise(() => page.locator('#message-draft').blur())
          yield* Effect.promise(() => page.locator('#phone-nav-threads').click())
          yield* Effect.promise(() => page.locator('#threads li[data-thread] button', { hasText: title }).first().click({ timeout: 10_000 }))
          yield* Effect.promise(() => page.locator('#thread-title', { hasText: title }).first().waitFor({ timeout: 10_000 }))

          // 2. A draft the person is typing, then the window loses half its height: focus stays in the field and the
          //    field stays on screen.
          yield* fill(page, '#message-draft', draft)
          yield* resizeTo(page, short)
          yield* paths.shoot(page, 'quality-short-viewport/phone-short.png')
          yield* Effect.promise(() => page.locator('#message-draft').click())
          const atShort = yield* composerGeometry(page)
          yield* Effect.log(line('390×480', atShort))
          assert.isTrue(insideViewport(atShort), `the focused composer stays inside 390×480: ${line('390×480', atShort)}`)
          assert.strictEqual(yield* sidewaysPan(page), 0, 'a short viewport adds no sideways pan')
          const timeline = yield* timelineBox(page)
          yield* Effect.log(`390×480: #messages top ${timeline.top} bottom ${timeline.bottom} clientHeight ${timeline.height}`)
          assert.isAtLeast(timeline.height, 1, `the timeline keeps a scroller of its own: ${JSON.stringify(timeline)}`)
          assert.isAtMost(timeline.bottom, atShort.viewport, `the timeline ends above the bottom edge: ${JSON.stringify(timeline)}`)

          assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), draft, 'the draft is still in the field at 390×480')

          // 3. Back to 390×844: the layout answers and the field the person was typing in still holds the draft.
          yield* resizeTo(page, tall)
          yield* Effect.promise(() => page.locator('#message-draft').click())
          const atTall = yield* composerGeometry(page)
          yield* Effect.log(line('390×844 again', atTall))
          assert.isTrue(insideViewport(atTall), `the composer is inside the tall viewport again: ${line('390×844 again', atTall)}`)
          assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), draft, 'the draft survives the resize back')
          assert.strictEqual(yield* sidewaysPan(page), 0, 'the tall viewport still has no sideways pan')

          // 4. The same round trip with keys only: Tab reaches the composer, and focus and geometry survive both resizes.
          yield* Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))
          assert.isTrue(yield* tabTo(page, 'message-draft', 40), 'Tab reaches the composer')
          yield* resizeTo(page, short)
          const keyboardShort = yield* composerGeometry(page)
          yield* Effect.log(line('390×480, keys only', keyboardShort))
          assert.isTrue(insideViewport(keyboardShort), `focus reached by keys survives the resize: ${line('keys only', keyboardShort)}`)
          yield* resizeTo(page, tall)
          const keyboardTall = yield* composerGeometry(page)
          yield* Effect.log(line('390×844, keys only', keyboardTall))
          assert.isTrue(insideViewport(keyboardTall), `the keyboard path ends inside the tall viewport: ${line('keys only tall', keyboardTall)}`)

          // 5. Back leaves the thread and Forward resumes it, and the composer is on screen where the person left it.
          yield* Effect.promise(() => page.goBack())
          yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 10_000 }))
          yield* Effect.promise(() => page.goForward())
          yield* Effect.promise(() => page.locator('#thread-title', { hasText: title }).first().waitFor({ timeout: 10_000 }))
          yield* Effect.promise(() => page.locator('#message-draft').click())
          const afterBack = yield* composerGeometry(page)
          yield* Effect.log(line('390×844 after Back', afterBack))
          assert.isTrue(insideViewport(afterBack), `the composer is inside the viewport after Back: ${line('after Back', afterBack)}`)
          assert.strictEqual(yield* sidewaysPan(page), 0, 'Back and Forward add no sideways pan')

          // 6. The evidence the report quotes: both widths, light and dark, from the same scratch installation.
          const desktop = yield* open(desktopLight)
          yield* ready(desktop)
          yield* paths.shoot(desktop, 'quality-short-viewport/desktop-light.png')
          const desktopInk = yield* open(desktopDark)
          yield* ready(desktopInk)
          yield* paths.shoot(desktopInk, 'quality-short-viewport/desktop-dark.png')
          const phoneInk = yield* open(phoneDark)
          yield* ready(phoneInk)
          yield* paths.shoot(phoneInk, 'quality-short-viewport/phone-dark.png')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(async () => {
            await phoneInk.close()
            await desktopInk.close()
            await desktop.close()
            await page.close()
          })
        }).pipe(Effect.scoped),
      // One dev process, one Chromium, six pages, two resize round trips and two turns.
      180_000,
    )

    /**
     * The short-viewport quality session's finding 2: a resize that stays inside the phone widths (390 × 844 →
     * 390 × 480) drops the phone layout — `[data-wb-root][data-phone]` and `#sidebar` go away, `#open-sidebar` toggles
     * a `data-sidebar` nothing draws, and the page's own keys (Escape, ⌘K) stop answering, because the layout's
     * `resize` subscription re-emits the phone flag it closed over at boot (`plugins/docklayout/src/ui/update.ts`, the
     * `docklayout-viewport` subscription) instead of reading the media query again. Skipped, not deleted: it is the
     * failing-first test for that fix, and it un-skips with it.
     */
    it.skip(
      'keeps the phone drawer and the page keys after a resize that stays inside 390 px',
      () =>
        Effect.gen(function* () {
          const { open } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(phoneLight)
          yield* ready(page)
          yield* resizeTo(page, short)
          yield* Effect.promise(() => page.locator('#open-sidebar').first().click())
          yield* drawer(page)
          yield* pressKey(page, 'Escape')
          yield* drawerShut(page)
          assert.strictEqual(yield* focusedId(page), 'open-sidebar', 'Escape hands focus back to the drawer button')
          assert.deepStrictEqual(yield* Effect.promise(() => page.evaluate(() => document.querySelectorAll('#sidebar').length)), 1, 'the drawer is still drawn')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      60_000,
    )

    it.effect(
      'the probe fails when the composer is clipped',
      () =>
        Effect.gen(function* () {
          const { open } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(phoneLight)
          yield* ready(page)
          // The mutation: the composer is still focused and still in the document, and its box is 2000 px down.
          yield* Effect.promise(() => page.addStyleTag({ content: 'notre-composer-editor[aria-label="Message"]{position:fixed;top:2000px}' }))
          yield* Effect.promise(() => page.locator('#message-draft').evaluate(node => node.focus()))
          const clipped = yield* composerGeometry(page)
          yield* Effect.log(line('mutated', clipped))
          assert.isTrue(clipped.focused, 'the mutation keeps the composer focused, so only the geometry can fail the probe')
          assert.isFalse(insideViewport(clipped), `the probe reports a composer pushed out of the viewport: ${line('mutated', clipped)}`)
          assert.isAtLeast(clipped.top, 2000, 'the probe reads the textarea box itself, not a parent box')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // One dev process, one Chromium page and no turn.
      60_000,
    )
  })
})
