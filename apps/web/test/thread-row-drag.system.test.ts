import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { centerGroup, fill, openSession, openThreads, platform, press, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * A thread list row dragged onto the layout opens that thread where it drops, over the drop targets a dragged tab
 * shows (owner round 4, item 8): the right edge of the main group splits it with the thread on the right, and the row
 * stays in the list. A click on a row still shows its thread in the focused tab, and a phone offers no drag at all.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true }
const script = JSON.stringify([{ text: ['Alpha answer.'] }, { text: ['Beta answer.'] }])

const seeFirst = (page: Page, selector: string) => waitStep({ page, step: `see ${selector}`, locator: page.locator(selector).first() })

const startThread = (page: Page, title: string, answer: string) =>
  Effect.gen(function* () {
    yield* fill(page, '#message-draft', title)
    yield* press(page, '#message-draft', 'Enter')
    // The turn rail's hidden card holds the answer's text too, and can stand first in the page.
    yield* waitStep({ page, step: `see ${answer}`, locator: page.getByText(answer).filter({ visible: true }).first() })
  })

const rowOf = (page: Page, title: string) => page.locator('#threads li[data-thread]', { hasText: title }).first()

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const bounds = await page.locator(selector).first().boundingBox()
    if (bounds === null) throw new Error(`${selector} is not drawn`)
    return bounds
  })

const groupCount = (page: Page) => Effect.promise(() => page.locator(centerGroup).count())

describe('thread list rows drag into the layout', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a row dropped on the main group’s right edge opens its thread there, and a click still opens it in place',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script)
          const page = yield* open(desktop)
          yield* startThread(page, 'Alpha thread', 'Alpha answer.')
          yield* Effect.promise(() => page.locator('#sidebar-new-thread').first().click())
          yield* startThread(page, 'Beta thread', 'Beta answer.')
          const alpha = rowOf(page, 'Alpha thread')
          yield* waitStep({ page, step: 'see the Alpha row', locator: alpha })
          const alphaId = (yield* Effect.promise(() => alpha.getAttribute('data-thread'))) ?? ''
          assert.notStrictEqual(alphaId, '')

          // A click shows the thread in the focused tab: no split, no new tab (New thread gave Beta a tab of its own).
          const tabsBefore = yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-tab]`).count())
          yield* Effect.promise(() => page.locator(`#select-${alphaId}`).click())
          yield* seeFirst(page, `${centerGroup} [data-wb-tab]:has-text("Alpha thread")`)
          assert.strictEqual(yield* groupCount(page), 1, 'a click opens no split')
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-tab]`).count()), tabsBefore, 'a click opens no tab')
          yield* Effect.promise(() => rowOf(page, 'Beta thread').locator('button[id^="select-"]').click())
          yield* seeFirst(page, `${centerGroup} [data-wb-tab]:has-text("Beta thread")`)

          // Drag the Alpha row with real mouse events onto the main group's right edge band.
          const row = yield* box(page, `#select-${alphaId}`)
          const group = yield* box(page, centerGroup)
          const to = { x: group.x + group.width * 0.88, y: group.y + group.height / 2 }
          yield* Effect.promise(async () => {
            await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2)
            await page.mouse.down()
            await page.mouse.move(row.x + row.width / 2 + 12, row.y + row.height / 2, { steps: 3 })
            await page.mouse.move(to.x, to.y, { steps: 12 })
          })
          yield* seeFirst(page, `${centerGroup} [data-wb-overlay="right"]`)
          yield* seeFirst(page, '[data-wb-ghost="source"]:has-text("Alpha thread")')
          yield* paths.shoot(page, 'dock-drag/desktop-light-01-row-over-right-edge.png')
          yield* Effect.promise(() => page.mouse.up())

          yield* waitStep({ page, step: 'see the split', locator: page.locator(centerGroup).nth(1) })
          assert.strictEqual(yield* groupCount(page), 2, 'the drop split the main group')
          const right = page.locator(centerGroup).nth(1)
          yield* waitStep({ page, step: 'see Alpha on the right', locator: right.locator('[data-wb-tab]', { hasText: 'Alpha thread' }) })
          yield* waitStep({ page, step: 'see Alpha’s timeline on the right', locator: right.getByText('Alpha answer.').filter({ visible: true }).first() })
          yield* waitStep({
            page,
            step: 'see Beta still on the left',
            locator: page.locator(centerGroup).nth(0).locator('[data-wb-tab]', { hasText: 'Beta thread' }),
          })
          const leftBox = yield* box(page, `${centerGroup} >> nth=0`)
          const rightBox = yield* Effect.promise(async () => (await right.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 })
          assert.isAbove(rightBox.x, leftBox.x, 'the dropped thread is on the right')
          assert.strictEqual(yield* Effect.promise(() => rowOf(page, 'Alpha thread').count()), 1, 'the row stays in the list')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-ghost]').count()), 0, 'the drag ended')
          yield* paths.shoot(page, 'dock-drag/desktop-light-02-dropped-split-right.png')
          yield* Effect.promise(() => page.close())

          // A phone draws no drop targets: a press dragged across the page leaves the layout alone.
          const small = yield* open(phone)
          yield* openThreads(small, phone)
          const phoneRow = rowOf(small, 'Alpha thread')
          yield* waitStep({ page: small, step: 'see the Alpha row on a phone', locator: phoneRow })
          const phoneBox = yield* Effect.promise(async () => (await phoneRow.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 })
          // A phone shows one panel, and opening one shows it: the shown panel is the claim.
          const shown = () => Effect.promise(() => small.locator('[data-wb-body]').evaluateAll(bodies => bodies.map(body => body.getAttribute('data-wb-body'))))
          const before = yield* shown()
          assert.lengthOf(before, 1, 'a phone shows one panel')
          yield* Effect.promise(async () => {
            await small.mouse.move(phoneBox.x + phoneBox.width / 2, phoneBox.y + phoneBox.height / 2)
            await small.mouse.down()
            await small.mouse.move(phoneBox.x + phoneBox.width / 2 + 80, phoneBox.y + 200, { steps: 8 })
          })
          assert.strictEqual(yield* Effect.promise(() => small.locator('[data-wb-ghost]').count()), 0, 'no drag on a phone')
          yield* Effect.promise(() => small.mouse.up())
          assert.deepStrictEqual(yield* shown(), before, 'a phone opened no panel')
          yield* Effect.promise(() => small.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, Chromium, two scripted turns and two pages.
      90_000,
    )
  })
})
