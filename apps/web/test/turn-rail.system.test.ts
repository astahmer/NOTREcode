import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { fill, openSession, platform, press, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * DSH's minimap on the thread's right edge (owner round 3, r3-img14): a mark per turn on a pill, the turn in view marked;
 * hovering a mark opens its card (what the turn did, the person's words, the start of the answer), ↑ ↓ step between
 * turns, and a press scrolls the transcript to one, which becomes the turn in view. The column's width handle sits on
 * its left edge and shows only near it.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const long = (n: number) => ({ text: [`Answer ${n}. ${'A long paragraph that makes the transcript scroll. '.repeat(30)}`] })

const script = JSON.stringify([long(1), long(2), long(3), long(4)])

const current = (page: import('@playwright/test').Page) =>
  Effect.promise(() => page.locator('[data-turn-mark][data-current]').first().getAttribute('aria-label', { timeout: 5_000 }))

describe('web: the turn rail (minimap)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'scopes a real thread in one click and restores that view on desktop and phone',
      () =>
        Effect.gen(function* () {
          const { open, openAt, pageErrors, paths } = yield* openSession(script)
          const page = yield* open(desktop)
          for (const [index, question] of ['Compare the release candidates', 'Check the migration notes', 'Draft the release checklist'].entries()) {
            yield* fill(page, '#message-draft', question)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', `Answer ${index + 1}.`)
          }
          const menu = (tab: typeof page) => tab.getByRole('button', { name: /^Turn scopes:/u })
          const active = '[data-part="turn-scopes"][data-active]'
          // One filter control (owner 2026-12-14): the scope menu. "User/Agent messages" keeps the agent's answers.
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="turn-filter"]').count()), 0)
          yield* Effect.promise(() => menu(page).click())
          yield* Effect.promise(() => page.getByRole('menuitemradio', { name: /^User\/Agent messages/u }).click())
          yield* Effect.promise(() => page.waitForURL(/turnScope=users/u))
          yield* seeText(page, '#messages', 'Answer 3.')
          const location = new URL(page.url())
          yield* Effect.promise(() => page.reload())
          yield* seeText(page, '#messages', 'Draft the release checklist')
          yield* Effect.promise(() => page.locator(active).waitFor())
          yield* Effect.promise(() => page.locator('[data-turn-mark]').last().hover())
          yield* Effect.promise(() => page.locator('[data-turn-mark]').last().locator('[data-part="turn-card"] time').waitFor())
          yield* paths.shoot(page, 'turn-rail/desktop-scope-timestamp.png')
          yield* Effect.promise(() => menu(page).press('Enter'))
          yield* Effect.promise(() => page.keyboard.press('ArrowDown'))
          yield* Effect.promise(() => page.getByRole('menuitemradio', { name: /^User\/Agent messages/u }).waitFor())
          yield* paths.shoot(page, 'turn-rail/desktop-scope-menu.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          assert.isTrue(yield* Effect.promise(() => menu(page).evaluate(node => document.activeElement === node)))
          yield* Effect.promise(() => menu(page).click())
          yield* Effect.promise(() => page.getByRole('menuitemradio', { name: /^All turns/u }).click())
          yield* Effect.promise(() => page.locator(active).waitFor({ state: 'detached' }))
          // The filter leaves before its step in the page's history lands: going back sooner would leave the thread.
          yield* Effect.promise(() => page.waitForURL(url => !url.searchParams.toString().includes('turnScope')))
          yield* Effect.promise(() => page.goBack())
          yield* Effect.promise(() => page.locator(active).waitFor())
          yield* Effect.promise(() => page.close())

          const phone = yield* openAt({ name: 'phone', width: 390, height: 844, touch: true }, `${location.pathname}${location.search}`)
          yield* seeText(phone, '#messages', 'Draft the release checklist')
          // A phone's rail is its marks alone, 44 px each: the scope the address carries still holds, with no filter drawn.
          yield* Effect.promise(() => phone.locator(active).waitFor({ state: 'attached', timeout: 5_000 }))
          assert.isFalse(yield* Effect.promise(() => phone.locator(active).isVisible()))
          assert.isAtLeast(
            yield* Effect.promise(() =>
              phone
                .locator('[data-turn-mark]')
                .first()
                .evaluate(node => node.getBoundingClientRect().height),
            ),
            44,
          )
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      120_000,
    )

    it.effect(
      'marks the turn in view, cards a turn on hover, steps with its arrows, jumps to the one pressed, and shows the column grip',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, paths } = yield* openSession(script)
          const page = yield* open(desktop)
          for (const [index, question] of ['First: the build', 'Second: the tests', 'Third: the docs', 'Fourth: the release'].entries()) {
            yield* fill(page, '#message-draft', question)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', `Answer ${index + 1}.`)
          }
          yield* Effect.promise(() => page.locator('[data-turn-mark]').nth(3).waitFor({ state: 'attached', timeout: 10_000 }))
          // At the end of the transcript, the last turn is the one in view.
          yield* Effect.promise(() => page.locator('[data-turn-mark][data-current]').first().waitFor({ state: 'attached', timeout: 10_000 }))
          assert.strictEqual(yield* current(page), 'Answered: Fourth: the release')

          // DSH's card: hovering a mark names what the turn did, the person's words and the start of the answer.
          yield* Effect.promise(() => page.locator('[data-turn-mark]').nth(1).hover())
          const card = page.locator('[data-turn-mark]').nth(1).locator('[data-part="turn-card"]')
          yield* Effect.promise(() => card.waitFor({ state: 'visible', timeout: 5_000 }))
          yield* Effect.promise(() => card.locator('time').waitFor({ state: 'visible', timeout: 10_000 }))
          const shown = yield* Effect.promise(() => card.locator(':scope > span').allTextContents())
          // The head is the turn's kind, then the time the timestamps plugin puts in `timeline.rail.meta` (745f5cb1a).
          const kind = yield* Effect.promise(() => card.locator(':scope > span').first().locator(':scope > span').first().textContent())
          assert.deepStrictEqual([kind, shown[1]], ['Answered', 'Second: the tests'])
          assert.match(shown[0] ?? '', /^Answered\d{1,2}:\d{2}/u, 'the head names the time of the turn')
          assert.match(shown[2] ?? '', /^Answer 2\./u, 'the card previews the answer')
          // The card sits left of the rail, inside the window.
          const box = yield* Effect.promise(() => card.boundingBox())
          const rail = yield* Effect.promise(() => page.locator('[data-part="turn-rail"]').boundingBox())
          assert.isAtMost((box?.x ?? 0) + (box?.width ?? 0), (rail?.x ?? 0) + 1, 'the card opens left of the rail')
          assert.isAtLeast(box?.x ?? -1, 0, 'the card stays inside the window')
          yield* paths.shoot(page, 'turn-rail/desktop-01-list.png')
          yield* Effect.promise(() => page.locator('[data-turn-mark]').nth(1).click())
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => document.querySelector('[data-turn-mark][data-current]')?.getAttribute('aria-label') === 'Answered: Second: the tests',
              null,
              {
                timeout: 5_000,
              },
            ),
          )
          // ↓ steps to the next turn, ↑ back.
          yield* Effect.promise(() => page.locator('[data-part="turn-next"]').click())
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => document.querySelector('[data-turn-mark][data-current]')?.getAttribute('aria-label') === 'Answered: Third: the docs',
              null,
              {
                timeout: 5_000,
              },
            ),
          )
          yield* Effect.promise(() => page.locator('[data-part="turn-previous"]').click())
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => document.querySelector('[data-turn-mark][data-current]')?.getAttribute('aria-label') === 'Answered: Second: the tests',
              null,
              {
                timeout: 5_000,
              },
            ),
          )
          assert.isFalse(yield* Effect.promise(() => page.locator('[data-part="turn-scopes"]').isDisabled()), 'the scope menu works even with no edits')
          yield* Effect.promise(() => page.mouse.move(10, 10))
          yield* paths.shoot(page, 'turn-rail/desktop-02-jumped.png')

          // Make room for a wider conversation: with Context open, the panel can already be at its available width.
          yield* Effect.promise(() => page.getByRole('button', { name: 'Fold the context column' }).click())
          // The column edge sits left of the conversation (owner round 4) and shows only near it: not on a thread hover,
          // only with the pointer on the handle; dragging it outwards widens the column.
          const lineOf = () =>
            Effect.promise(() =>
              page.evaluate(() => {
                const handle = document.querySelector('[id^="column-handle"]')
                return handle === null ? '' : getComputedStyle(handle.querySelector('[data-part="column-line"]') ?? handle).backgroundColor
              }),
            )
          const handleBox = yield* Effect.promise(() => page.locator('[id^="column-handle"]').boundingBox())
          const column = yield* Effect.promise(() => page.locator('#messages').boundingBox())
          assert.isAtMost((handleBox?.x ?? 0) + (handleBox?.width ?? 0), (column?.x ?? 0) + 1, 'the handle sits left of the conversation')
          yield* Effect.promise(() => page.locator('#messages').hover())
          assert.match(yield* lineOf(), /rgba\(0, 0, 0, 0\)|transparent/u, 'a thread hover alone shows no line')
          yield* Effect.promise(() => page.locator('[id^="column-handle"]').hover())
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => {
                // Opaque once the line's fade-in has ended: `rgb(…)`, never the transparent or half-faded `rgba(…)`.
                const handle = document.querySelector('[id^="column-handle"]')
                const line = handle?.querySelector('[data-part="column-line"]')
                return line !== null && line !== undefined && getComputedStyle(line).backgroundColor.startsWith('rgb(')
              },
              null,
              { timeout: 5_000 },
            ),
          )
          yield* paths.shoot(page, 'turn-rail/desktop-03-column-grip.png')
          const before = column?.width ?? 0
          const start = { x: (handleBox?.x ?? 0) + (handleBox?.width ?? 0) / 2, y: (handleBox?.y ?? 0) + (handleBox?.height ?? 0) / 2 }
          yield* Effect.promise(async () => {
            await page.mouse.move(start.x, start.y)
            await page.mouse.down()
            await page.mouse.move(start.x - 60, start.y, { steps: 6 })
            await page.mouse.up()
          })
          yield* Effect.promise(() =>
            page.waitForFunction(width => (document.querySelector('#messages')?.getBoundingClientRect().width ?? 0) > width + 40, before, { timeout: 5_000 }),
          )
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, four scripted turns.
      90_000,
    )
  })
})
