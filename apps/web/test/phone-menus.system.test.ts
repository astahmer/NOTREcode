import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, pickFolded, platform, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * Every menu a small phone opens stays on its screen (owner, 2026-12-16: the Threads filter menu ran off the left edge
 * of an iPhone). The filters menu docks to the bottom edge, the thread's ⋯ menu scrolls inside the room it has, and the
 * context sheet docks to the bottom edge instead of floating 300 px wide.
 *
 * Red-first: before the change the filters menu sat at left −20, the ⋯ menu ran 82 px past a 568 px screen and the
 * context sheet 22 px past a 320 px one.
 */
const phone: Viewport = { name: 'phone', width: 320, height: 568, touch: true }

/** The parts of the open menu that fall outside the window; content inside a box that scrolls is reachable, so it is skipped. */
const offScreen = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const opens = [...document.querySelectorAll(':popover-open:not([role="tooltip"])')]
      const out: Array<string> = []
      for (const open of opens) {
        for (const node of [open, ...open.querySelectorAll('*')]) {
          const box = node.getBoundingClientRect()
          if (box.width === 0 || box.height === 0) continue
          let scrolls = false
          for (let up = node.parentElement; up !== null && up !== open.parentElement; up = up.parentElement) {
            const overflow = getComputedStyle(up).overflowY
            if (overflow === 'auto' || overflow === 'scroll' || overflow === 'hidden') scrolls = true
          }
          if (scrolls) continue
          if (box.left < -1 || box.right > innerWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1)
            out.push(`${node.id || node.tagName} [${Math.round(box.left)},${Math.round(box.top)},${Math.round(box.right)},${Math.round(box.bottom)}]`)
        }
      }
      return { opens: opens.length, out }
    }),
  )

const tap = (page: Page, trigger: string) => Effect.promise(() => page.locator(trigger).first().tap())

/** Opens a menu with `open`, checks it stays on screen, and closes it again. */
const checkMenu = (page: Page, name: string, open: Effect.Effect<void>) =>
  Effect.gen(function* () {
    yield* open
    yield* Effect.promise(() => page.waitForFunction(() => document.querySelector(':popover-open:not([role="tooltip"])') !== null))
    yield* Effect.promise(() => page.waitForTimeout(400))
    const seen = yield* offScreen(page)
    assert.deepStrictEqual(seen.out, [], `${name} opens a menu past the screen's edge`)
    yield* Effect.promise(() => page.keyboard.press('Escape'))
    yield* Effect.promise(() => page.waitForFunction(() => document.querySelector(':popover-open:not([role="tooltip"])') === null))
  })

describe('the phone menus', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the filters, ⋯ and context menus stay on a 320 by 568 screen',
      () =>
        Effect.gen(function* () {
          const session = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const { pageErrors } = session
          const page = yield* session.open(phone)
          yield* seeVisible(page, '#phone-nav', 20_000)
          yield* Effect.promise(async () => {
            await page.locator('#message-draft').fill('Menus on a small phone')
            await page.locator('#message-draft').press('Enter')
            await page.getByText('Done.').filter({ visible: true }).first().waitFor({ timeout: 30_000 })
          })

          yield* checkMenu(page, '#thread-menu', tap(page, '#thread-menu'))
          yield* checkMenu(page, 'the context entry of ⋯', pickFolded(page, 'page:context'))

          yield* Effect.promise(() => page.locator('#phone-nav-threads').tap())
          yield* seeVisible(page, '#thread-filters')
          yield* checkMenu(page, '#thread-filters', tap(page, '#thread-filters'))

          assert.deepStrictEqual(pageErrors, [])
        }),
      120_000,
    )
  })
})
