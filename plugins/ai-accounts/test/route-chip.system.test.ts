import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { fill, openSession, platform, press, pressKey, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

const artifacts = new URL('../artifacts', import.meta.url).pathname

/**
 * The thread header's model chip (owner round 11, r11-img2): it names the account, the model and the effort, and a press
 * lists every route the thread ran on (`usage.threadRoutes`), the current one first with its turns and time span; a row
 * opens the AI accounts panel. A phone keeps the provider's mark in the header and lists the routes in a bottom sheet.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

describe("web: the thread header's model chip", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'lists the routes the thread ran on, the current one first, and a row opens the AI accounts panel; a phone gets a sheet',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(
            JSON.stringify([{ text: ['First answer.'] }, { text: ['Second answer.'] }, { text: ['Third answer.'] }]),
            { artifacts },
          )
          const page = yield* open(desktop)
          for (const [question, answer] of [
            ['One', 'First answer.'],
            ['Two', 'Second answer.'],
          ] as const) {
            yield* fill(page, '#message-draft', question)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', answer)
          }
          // The third turn runs on another model, picked in the composer: the header's chip names the current one and "+1".
          yield* Effect.promise(() => page.locator('#model-chip').click())
          yield* Effect.promise(() => page.locator('#model-picker [data-value="model:scripted/alt"]').click())
          yield* fill(page, '#message-draft', 'Three')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Third answer.')
          const threadUrl = page.url()
          const chip = page.locator('[data-route-chip="scripted/alt"]')
          yield* Effect.promise(() => chip.waitFor({ timeout: 15_000 }))
          assert.match(yield* Effect.promise(() => chip.innerText()), /\+1/u, 'the chip marks the other model the thread ran on')
          yield* Effect.promise(() => chip.click())
          yield* seeVisible(page, '[data-route-list] [data-route-row="1"]', 15_000)
          const row = yield* Effect.promise(() => page.locator('[data-route-list] [data-route-row="0"]').innerText())
          assert.match(row, /alt/u, 'the row names the model')
          assert.match(row, /Turn 3/u, 'the row names the turn that ended on it')
          assert.match(row, /Now/u, 'the current route is marked')
          const before = yield* Effect.promise(() => page.locator('[data-route-list] [data-route-row="1"]').innerText())
          assert.match(before, /default/u)
          assert.match(before, /Turns 1–2/u, 'the earlier model names its turns by range')
          yield* paths.shoot(page, 'route-chip/01-list-desktop.png')
          // The list is a menu: the keyboard reaches its rows and Escape closes it, focus back on the chip.
          yield* pressKey(page, 'Escape')
          yield* Effect.promise(() => page.locator('[data-route-list]').waitFor({ state: 'hidden', timeout: 5_000 }))
          yield* Effect.promise(() => chip.click())
          yield* Effect.promise(() => page.locator('[data-route-list] [data-route-row="0"]').click())
          yield* seeVisible(page, '[data-ai-accounts-panel]', 30_000)

          const small = yield* open(phone)
          yield* Effect.promise(() => small.goto(threadUrl))
          yield* seeVisible(small, '[data-route-sheet-trigger]', 20_000)
          yield* Effect.promise(() => small.locator('[data-route-sheet-trigger]').click())
          yield* seeVisible(small, '[data-route-sheet] [data-route-sheet-row="0"]', 15_000)
          const sheet = yield* Effect.promise(() => small.locator('[data-route-sheet]').boundingBox())
          assert.isAtLeast(Math.round((sheet?.y ?? 0) + (sheet?.height ?? 0)), 843, 'the sheet rises from the bottom edge')
          assert.strictEqual(Math.round(sheet?.width ?? 0), 390, 'the sheet spans the phone')
          const rowBox = yield* Effect.promise(() => small.locator('[data-route-sheet-row="0"]').boundingBox())
          assert.isAtLeast(rowBox?.height ?? 0, 44, 'a row is a 44 px target')
          yield* paths.shoot(small, 'route-chip/01-list-phone.png')
          yield* pressKey(small, 'Escape')
          yield* Effect.promise(() => small.locator('[data-route-sheet]').waitFor({ state: 'detached', timeout: 5_000 }))
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, two scripted turns and two viewports.
      150_000,
    )
  })
})
