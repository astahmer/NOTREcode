import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Locator, Page } from '@playwright/test'
import { openSession, platform } from '@notrecode/web-testing'

const viewport = { name: 'desktop', width: 1280, height: 800 }
const transcript = Array.from({ length: 60 }, (_, index) => `Paragraph ${index + 1}. Reading an earlier reply.`).join('\n\n')
const activeGroup = '[data-wb-group]:has([data-thread-panel])'
const tab = (panel: string) => `[data-wb-tab="${panel}"]`
const scroller = (panel: string) => `[data-wb-body="${panel}"] [data-part="thread-scroll"]`

/** The first paragraph whose top is in view, and how far below the pane's top it sits. */
const firstInView = (scroll: Locator) =>
  scroll.evaluate(element => {
    const paneTop = element.getBoundingClientRect().top
    for (const paragraph of element.querySelectorAll('p')) {
      const top = paragraph.getBoundingClientRect().top - paneTop
      if (top >= 0 && paragraph.textContent?.startsWith('Paragraph ')) return { text: paragraph.textContent, top }
    }
    throw new Error('No paragraph is in view')
  })

/** The timeline redraws over a few frames: wait for the restore to settle rather than read the first frame. */
const settled = (page: Page, selector: string, reading: { readonly text: string; readonly top: number }) =>
  page
    .waitForFunction(
      ({ selector, text, top }) => {
        const pane = document.querySelector(selector)
        const found = [...(pane?.querySelectorAll('p') ?? [])].find(each => each.textContent === text)
        return pane !== null && found !== undefined && Math.abs(found.getBoundingClientRect().top - pane.getBoundingClientRect().top - top) <= 1
      },
      { selector, text: reading.text, top: reading.top },
      { timeout: 10_000 },
    )
    .catch(() => undefined)

describe('web: thread panel scroll', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the paragraph being read in place across a tab switch, keeps the bottom pinned, and puts the reader back after the panel showed another thread',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: [transcript] }, { text: ['Short answer.'] }]), { page: 'vite' })
          const page = yield* open(viewport)
          yield* Effect.promise(async () => {
            // A slow machine's frames: a scroll lands while the pane still reports the one before it.
            const cdp = await page.context().newCDPSession(page)
            await cdp.send('Emulation.setCPUThrottlingRate', { rate: 8 })
            const send = async (text: string) => {
              const composer = page.locator(`${activeGroup} notre-composer-editor`).first()
              await composer.fill(text)
              await composer.press('Enter')
            }
            await send('Long thread')
            await page.getByText('Paragraph 60. Reading an earlier reply.', { exact: true }).waitFor()
            const first = await page.locator(`${activeGroup} [data-wb-tab]`, { hasText: 'Long thread' }).getAttribute('data-wb-tab')
            if (first === null) throw new Error('The thread tab has no panel id')
            const scroll = page.locator(scroller(first))
            await scroll.evaluate(element => {
              element.scrollTop = -500
            })
            await page.getByRole('button', { name: 'Back to the newest message' }).waitFor({ state: 'visible' })
            const reading = await firstInView(scroll)
            await page.locator(`${activeGroup} [data-wb-menu]`).first().click()
            await page.locator('[data-wb-open-kind="thread"]').first().click()
            await scroll.waitFor({ state: 'detached' })
            const second = await page.locator(`${activeGroup} [data-wb-tab]`, { hasText: 'New thread' }).getAttribute('data-wb-tab')
            if (second === null) throw new Error('The second tab has no panel id')
            assert.strictEqual(await page.locator(scroller(second)).evaluate(element => element.scrollTop), 0, 'another panel starts at its own position')
            await page.locator(tab(first)).click()
            const paragraph = scroll.getByText(reading.text, { exact: true })
            await paragraph.waitFor()
            await settled(page, scroller(first), reading)
            const restored = await firstInView(scroll)
            const landedAt = await scroll.evaluate(element => element.scrollTop)
            assert.strictEqual(restored.text, reading.text, `switching back shows the paragraph being read first (the pane is at ${landedAt})`)
            assert.isAtMost(Math.abs(restored.top - reading.top), 1, 'switching back keeps that paragraph where it was')
            await scroll.evaluate(element => {
              element.scrollTop = 0
            })
            await page.getByRole('button', { name: 'Back to the newest message' }).waitFor({ state: 'hidden' })
            await page.locator(tab(second)).click()
            await scroll.waitFor({ state: 'detached' })
            await page.locator(tab(first)).click()
            await page.getByText('Paragraph 60. Reading an earlier reply.', { exact: true }).waitFor()
            assert.strictEqual(await scroll.evaluate(element => element.scrollTop), 0, 'switching back at the bottom stays pinned')
            // The shell writes the focused thread to the URL from a subscription, after the pane already drew it.
            await page.waitForURL(url => Boolean(url.searchParams.get('thread')))
            const long = new URL(page.url()).searchParams.get('thread') ?? ''
            const current = page.locator(`${activeGroup} [data-part="thread-scroll"]`).first()
            await current.evaluate(element => {
              element.scrollTop = -500
            })
            await page.getByRole('button', { name: 'Back to the newest message' }).waitFor({ state: 'visible' })
            const left = await firstInView(current)
            await page.locator('#sidebar-new-thread').click()
            await send('Short thread')
            await current.getByText('Short answer.', { exact: true }).waitFor()
            await page.locator(`#threads [data-thread="${long}"]`).click()
            await current.getByText(left.text, { exact: true }).waitFor()
            await settled(page, `${activeGroup} [data-part="thread-scroll"]`, left)
            const back = await firstInView(current)
            assert.strictEqual(back.text, left.text, 'coming back shows the paragraph being read first')
            assert.isAtMost(Math.abs(back.top - left.top), 1, 'coming back keeps that paragraph where it was')

            // A full page reload (the build-skew update path) puts the reader back, not at the newest message.
            await page.waitForURL(url => url.searchParams.get('thread') === long)
            const loaded = page.waitForEvent('load')
            await page.addScriptTag({
              type: 'module',
              content: "setTimeout(() => import('/src/web/reload-moment.ts').then(module => module.ReloadMoment.reload({ wallClockMs: Date.now() })), 50)",
            })
            await loaded
            const reloaded = page.locator(`${activeGroup} [data-part="thread-scroll"]`).first()
            await reloaded.getByText(back.text, { exact: true }).waitFor({ timeout: 15_000 })
            await settled(page, `${activeGroup} [data-part="thread-scroll"]`, back)
            const kept = await firstInView(reloaded)
            assert.strictEqual(kept.text, back.text, 'a reload keeps the paragraph being read first')
            assert.isAtMost(Math.abs(kept.top - back.top), 1, 'a reload keeps that paragraph where it was')
          })
          yield* paths.shoot(page, 'thread-scroll-reloaded-desktop.png')
          yield* paths.shoot(page, 'thread-scroll-pinned-desktop.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, two scripted turns and a full page reload, under 8x CPU throttling.
      180_000,
    )
  })
})
