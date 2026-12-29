import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { notreCli, openSession, platform, seeGone, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * A phone's gestures, from the coding-agent phone apps (owner, 2026-12-16: t3code's and Orca's swipe on a thread row,
 * Orca's and iOS's sheets dragged down, Paseo's flick that puts the keyboard away): the shell's `row-press.ts`.
 *
 * Red-first: before the change a swiped row stayed in its section, a dragged sheet stayed open and a flick down the
 * conversation left the keyboard up. A link tapped while typing moved from under the finger, and nothing opened (2026-12-25).
 */
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const title = 'Swipe me'
const notes = 'https://notes.invalid/today'

/** One finger along a line, as a phone reports it: a start, a move every `step` px, a lift. */
const drag = (page: Page, from: { x: number; y: number }, to: { x: number; y: number }, options: { steps: number; pauseMs: number }) =>
  Effect.promise(async () => {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
    for (let step = 1; step <= options.steps; step++) {
      const at = { x: from.x + ((to.x - from.x) * step) / options.steps, y: from.y + ((to.y - from.y) * step) / options.steps }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [at] })
      await page.waitForTimeout(options.pauseMs)
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await cdp.detach()
  })

const boxOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    if (box === null) throw new Error(`${selector} is not on screen`)
    return box
  })

describe('the phone gestures', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a link opens while typing, a swipe settles a thread, a dragged sheet closes and a flick puts the keyboard away',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'phone-gestures-' }))
          const project = path.join(home, 'dev', 'acme-app')
          yield* fs.makeDirectory(project, { recursive: true })
          const session = yield* openSession(JSON.stringify([{ text: [`Done. See [the notes](${notes}).`] }]), { env: { HOME: home } })
          yield* notreCli(session.home, ['projects', 'add', project])
          const { pageErrors } = session
          const page = yield* session.open(phone)
          yield* seeVisible(page, '#phone-nav', 20_000)
          yield* Effect.promise(async () => {
            await page.locator('#message-draft').fill(title)
            await page.locator('#message-draft').press('Enter')
            await page.getByText('Done.').filter({ visible: true }).first().waitFor({ timeout: 30_000 })
          })

          // The bottom bar steps aside while the field has the caret and the keyboard is up: a tap on a link must not bring
          // it back before the lift. The keyboard is the page shrinking, as Android serves it.
          yield* Effect.promise(async () => {
            await page.evaluate(href => {
              const pressed = (event: MouseEvent) => {
                if (!(event.target instanceof Element) || event.target.closest(`a[href="${href}"]`) === null) return
                event.preventDefault()
                event.stopPropagation()
                document.body.dataset['linkPressed'] = 'true'
              }
              document.addEventListener('click', pressed, { capture: true })
            }, notes)
            await page.locator('#message-draft').tap()
            await page.setViewportSize({ width: phone.width, height: phone.height - 300 })
            await page.locator('#phone-nav').waitFor({ state: 'hidden', timeout: 5_000 })
            await page.locator(`#messages a[href="${notes}"]`).tap()
            await page.locator('body[data-link-pressed]').waitFor({ state: 'attached', timeout: 5_000 })
            await page.setViewportSize({ width: phone.width, height: phone.height })
            await page.locator('#phone-nav').waitFor({ state: 'visible', timeout: 5_000 })
          })

          // A flick down the conversation while typing puts the keyboard away; a slow drag only scrolls.
          const scroll = yield* boxOf(page, '[id$="thread-scroll"]')
          const middle = { x: scroll.x + scroll.width / 2, y: scroll.y + 40 }
          yield* Effect.promise(() => page.locator('#message-draft').tap())
          yield* drag(page, middle, { x: middle.x, y: middle.y + 200 }, { steps: 20, pauseMs: 40 })
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => document.activeElement?.id)), 'message-draft', 'a slow drag keeps the keyboard')
          yield* drag(page, middle, { x: middle.x, y: middle.y + 300 }, { steps: 1, pauseMs: 0 })
          assert.notStrictEqual(yield* Effect.promise(() => page.evaluate(() => document.activeElement?.id)), 'message-draft', 'a flick puts it away')

          yield* Effect.promise(() => page.locator('#phone-nav-threads').tap())
          const row = `#thread-list li[data-swipe-row]:has-text("${title}")`
          yield* seeVisible(page, row, 10_000)

          // A swipe toward the start runs the row's Done: short of a third of the row it springs back.
          const box = yield* boxOf(page, row)
          const start = { x: box.x + box.width - 30, y: box.y + 20 }
          yield* drag(page, start, { x: start.x - box.width * 0.2, y: start.y }, { steps: 8, pauseMs: 16 })
          assert.strictEqual(
            yield* Effect.promise(() => page.locator(`${row} [data-row-done]`).getAttribute('data-swipe-action')),
            'Done',
            'a short swipe runs nothing',
          )
          yield* drag(page, start, { x: start.x - box.width * 0.6, y: start.y }, { steps: 12, pauseMs: 16 })
          yield* seeGone(page, `#section-rows-idle li:has-text("${title}")`)

          // A sheet docked to the bottom, dragged down past 80 px, closes; a short drag leaves it open.
          const fresh = yield* session.open(phone)
          yield* Effect.promise(() => fresh.locator('[data-wb-root][data-phone]').waitFor({ timeout: 15_000 }))
          yield* Effect.promise(() => fresh.locator('[data-part="start-bar-row"] [data-project-chip]').tap())
          yield* seeVisible(fresh, '#thread-folder-popup', 10_000)
          const sheet = yield* boxOf(fresh, '#thread-folder-popup')
          const top = { x: sheet.x + sheet.width / 2, y: sheet.y + 12 }
          yield* drag(fresh, top, { x: top.x, y: top.y + 40 }, { steps: 4, pauseMs: 30 })
          yield* Effect.promise(() => fresh.waitForTimeout(300))
          yield* seeVisible(fresh, '#thread-folder-popup')
          yield* drag(fresh, top, { x: top.x, y: top.y + 160 }, { steps: 8, pauseMs: 30 })
          yield* Effect.promise(() => fresh.locator('#thread-folder-popup').waitFor({ state: 'hidden', timeout: 5_000 }))

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process, one Chromium and one turn.
      120_000,
    )
  })
})
