import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { openSession, openThreads, platform, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The board with a pointer (ask00060, b:v8fn): a card dragged from Earlier onto Pinned lands in Pinned, a card dragged
 * onto Running changes nothing, and while a card is in hand every column that would take it says what the drop does.
 * Beside the pictures (`thread-board.system.test.ts`): a board just opened stands at its first column, and a narrow pane
 * keeps one column at a time at 86 % of the lane, so the next column's edge shows.
 *
 * The drops are Playwright's own pointer drag (`locator.dragTo`), which is what starts a native HTML5 drag in Chromium;
 * the picture in flight (`thread-board/drag-<scheme>.png`) dispatches the drag events a pointer drag sends, because
 * Chromium only begins a native drag from an intercepted gesture.
 */

const Created = Schema.Struct({ id: Schema.String })
/** Wide enough for the board's five 296 px columns: a pointer drag needs its card and its column on screen at once. */
const wide: Viewport = { name: 'wide', width: 1920, height: 1080 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const schemes = ['light', 'dark'] as const

/** The app's own door: rows through an operation, as the page's connection calls it. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')

    return {
      create: (title: string) =>
        invokeOperation({ server, token, operation: 'threads.create', input: { title } }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Created))),
          Effect.tap(created =>
            invokeOperation({ server, token, operation: 'messages.send', input: { thread: created.id, parts: [{ _tag: 'Text', text: title }] } }),
          ),
        ),
      pin: (thread: string) => invokeOperation({ server, token, operation: 'threads.mark', input: { thread, pinned: true } }).pipe(Effect.asVoid),
    }
  })

/** The rows are filed by the facts a page read brings: the footer stops saying it still reads them. */
const settled = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('#thread-list [data-thread]').first().waitFor({ timeout: 60_000 })
    await page
      .locator('[data-part="list-checking"]')
      .waitFor({ state: 'detached', timeout: 60_000 })
      .catch(() => undefined)
  })

/** The sidebar's own menu, Move to main area: the one list panel then has the window. */
const toMainArea = (page: Page) =>
  Effect.promise(async () => {
    const docked = await page.evaluate(() => document.querySelector('[data-wb-group][data-wb-dock="left"]')?.getAttribute('data-wb-group') ?? '')
    assert.notStrictEqual(docked, '', 'the thread list stands in the left sidebar')
    await page.locator(`[data-wb-menu="${docked}"]`).first().click()
    await page.locator('[data-wb-action="toMain"]').first().click()
    // The list now stands beside the thread tab (p1): its own tab, p2, brings it in front before the group takes the window.
    await page.locator('[data-wb-center] [data-wb-tab="p2"]').first().click()
    await page.locator('#thread-list').waitFor({ timeout: 30_000 })
  })

/** Closes the thread tab beside the list: the list then has the main area, so five columns stand side by side. */
const closeThreadTab = (page: Page) =>
  Effect.promise(async () => {
    const beside = await page.evaluate(
      () => document.querySelector('[data-wb-center] [data-wb-tab]:not([data-wb-tab="p2"])')?.getAttribute('data-wb-tab') ?? '',
    )
    if (beside !== '') await page.locator(`[data-wb-center] [data-wb-close="${beside}"]`).first().click()
    await page.waitForTimeout(400)
  })

/** Display › Layout: Board, by the presses a person makes, on the list that is in the main area. */
const pickBoard = (page: Page) =>
  Effect.promise(async () => {
    await settled(page)
    await page.locator('#thread-display').click()
    await page.locator('[data-list-option="view:layout"]').click()
    await page.locator('[data-list-option="layout:board"]').click()
    await page.keyboard.press('Escape')
    await page.locator('#thread-board').waitFor({ timeout: 10_000 })
  })

/** The card under a column of the main area's board, by the thread it draws. */
const cardIn = (page: Page, column: string, thread: string) => Effect.promise(() => page.locator(`[data-column="${column}"] [data-thread="${thread}"]`).count())

/**
 * Puts a card in hand and over `column` with the drag events a pointer drag sends (`dragstart`, `dragenter`, `dragover`),
 * so the columns' words and a picture can be taken while it is carried. `dragend` afterwards drops nothing.
 */
const carry = (page: Page, thread: string, column: string) =>
  Effect.promise(() =>
    page.evaluate(
      ({ thread, column }) => {
        const card = document.querySelector(`[data-thread="${thread}"]`)
        const target = document.querySelector(`[data-column="${column}"]`)
        if (!(card instanceof HTMLElement) || !(target instanceof HTMLElement)) throw new Error('the card or the column is not drawn')
        const transfer = new DataTransfer()
        transfer.setData('application/x-notrecode-thread', thread)
        card.dispatchEvent(new DragEvent('dragstart', { dataTransfer: transfer, bubbles: true, cancelable: true }))
        for (const type of ['dragenter', 'dragover']) target.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }))
      },
      { thread, column },
    ),
  )

/** Lets the card in hand go, as a person would by releasing outside any column. */
const release = (page: Page) =>
  Effect.promise(() => page.evaluate(() => document.querySelector('[data-board-card]')?.dispatchEvent(new DragEvent('dragend', { bubbles: true }))))

describe('the board with a pointer', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'carries a card from Earlier to Pinned, leaves Running alone, and says what each column does meanwhile',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(wide, { navigationTimeout: 180_000 })
          const { create, pin } = yield* door(page)
          const first = yield* create('Ship the release notes')
          const second = yield* create('Audit the queue')
          const third = yield* create('Rewrite the docs')
          yield* pin(second.id)
          // The list moved to the main area, the thread tab beside it closed: five 296 px columns stand side by side only
          // when the board has the window, and a pointer drag needs its card and its column on screen at once.
          yield* toMainArea(page)
          yield* closeThreadTab(page)
          yield* pickBoard(page)

          // A board just opened stands at its first column: Needs you comes before Pinned, and a column left of the lane's
          // own left edge means something moved it (a scroll, a snap, or a focus that brought a row into view).
          const start = yield* Effect.promise(() =>
            page.locator('#thread-board').evaluate(lane => {
              const first = lane.querySelector('[data-column]')
              return {
                scrollLeft: lane.scrollLeft,
                first: first?.getAttribute('data-column') ?? '',
                firstLeft: first?.getBoundingClientRect().left ?? 0,
                laneLeft: lane.getBoundingClientRect().left,
              }
            }),
          )
          assert.strictEqual(start.scrollLeft, 0, 'a board just opened is not scrolled sideways')
          assert.strictEqual(start.first, 'needs-you', 'the leftmost column is Needs you')
          assert.closeTo(start.firstLeft, start.laneLeft, 20, 'Needs you stands at the lane’s left edge')

          // A card carried over Pinned: the column says what the drop does, Running says why it takes none, and the picture
          // is taken while the card is in hand.
          const cardTop = (thread: string) =>
            Effect.promise(() => page.locator(`#thread-board [data-thread="${thread}"]`).evaluate(card => card.getBoundingClientRect().top))
          const resting = yield* cardTop(second.id)
          yield* carry(page, third.id, 'pinned')
          // The word of the drop stands in the head row: nothing under it moves, the card beneath the pointer least of all.
          assert.strictEqual(yield* cardTop(second.id), resting, 'a carried card moves no card')
          yield* seeText(page, '[data-column="pinned"] [data-part="drop-doing"]', 'Pin')
          yield* seeText(page, '[data-column="running"] [data-part="drop-why"]', 'A run sets this, not a drag')
          for (const scheme of schemes) {
            yield* Effect.promise(() => page.emulateMedia({ colorScheme: scheme }))
            yield* carry(page, third.id, 'pinned')
            yield* paths.shoot(page, `thread-board/drag-${scheme}.png`)
          }
          yield* release(page)
          yield* Effect.promise(() => page.emulateMedia({ colorScheme: 'light' }))
          assert.strictEqual(yield* cardIn(page, 'earlier', third.id), 1, 'letting the card go outside a column changes nothing')

          // The real pointer drag, as Playwright sends it: Earlier to Pinned, and the card lands there.
          yield* Effect.promise(() => page.locator(`[data-thread="${third.id}"]`).dragTo(page.locator('[data-column="pinned"]')))
          yield* Effect.promise(() => page.locator(`[data-column="pinned"] [data-thread="${third.id}"]`).waitFor({ timeout: 20_000 }))
          assert.strictEqual(yield* cardIn(page, 'earlier', third.id), 0, 'the card left Earlier')
          // The drop ran the row's own command: it is pinned for every reader, not only on this page.
          yield* Effect.promise(() => page.reload())
          yield* pickBoard(page)
          assert.strictEqual(yield* cardIn(page, 'pinned', third.id), 1, 'the pin went to the server')

          // A card dragged onto Running changes nothing: the column takes no card, and the release drops nothing.
          yield* Effect.promise(() => page.locator(`[data-thread="${first.id}"]`).dragTo(page.locator('[data-column="running"]')))
          yield* Effect.promise(() => page.waitForTimeout(500))
          assert.strictEqual(yield* cardIn(page, 'running', first.id), 0, 'nothing lands in Running')
          assert.strictEqual(yield* cardIn(page, 'earlier', first.id), 1, 'the card stayed in Earlier')

          // The Group the person keeps is another one: Display's Board still draws the state columns, never five empties.
          const withGroup = yield* Effect.promise(() =>
            page.evaluate(() => {
              const url = new URL(location.href)
              url.search = '?p.threads.group=project'
              return url.toString()
            }),
          )
          yield* Effect.promise(() => page.goto(withGroup, { waitUntil: 'domcontentloaded' }))
          yield* settled(page)
          yield* pickBoard(page)
          const cards = yield* Effect.promise(() =>
            page.locator('#thread-board').evaluate(lane =>
              [...lane.querySelectorAll('[data-column]')].map(column => ({
                key: column.getAttribute('data-column') ?? '',
                cards: column.querySelectorAll('[data-board-card]').length,
              })),
            ),
          )
          // The five columns stand, and the threads of this scene are where their states put them: none before the fix.
          assert.deepStrictEqual(
            cards.map(column => column.key),
            ['needs-you', 'pinned', 'running', 'waiting', 'earlier'],
          )
          const cardsIn = new Map(cards.map(column => [column.key, column.cards]))
          assert.isAtLeast(cardsIn.get('pinned') ?? 0, 1, 'the pinned thread keeps its card under a project grouping')
          assert.isAtLeast(cardsIn.get('earlier') ?? 0, 1, 'the idle threads keep their cards under a project grouping')

          // A pinned card carried over Earlier reads Unpin: the word is the command's, and the drop runs it.
          yield* carry(page, second.id, 'earlier')
          yield* seeText(page, '[data-column="earlier"] [data-part="drop-doing"]', 'Unpin')
          yield* release(page)
          yield* Effect.promise(() => page.locator(`[data-thread="${second.id}"]`).dragTo(page.locator('[data-column="earlier"] [data-part="column-count"]')))
          yield* Effect.promise(() => page.locator(`[data-column="earlier"] [data-thread="${second.id}"]`).waitFor({ timeout: 20_000 }))
          assert.strictEqual(yield* cardIn(page, 'pinned', second.id), 0, 'the unpin went through')

          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server and Chromium, three threads through the app, two pointer drags, two reloads, four shots.
      300_000,
    )
  })
})

describe('the board in a narrow pane', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps one column at a time at 86 % of the lane, so the next column’s edge always shows',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(phone, { navigationTimeout: 180_000 })
          const { create } = yield* door(page)
          yield* create('Ship the release notes')
          yield* Effect.promise(() => page.reload())
          yield* openThreads(page, phone)
          yield* pickBoard(page)
          const lane = yield* Effect.promise(() =>
            page.locator('#thread-board').evaluate(element => {
              const columns = [...element.querySelectorAll('[data-column]')].map(column => ({
                key: column.getAttribute('data-column') ?? '',
                width: column.getBoundingClientRect().width,
                left: column.getBoundingClientRect().left,
              }))
              // The lane's inner width: its client box less its inline padding, which is where the columns sit.
              const style = getComputedStyle(element)
              const inner = element.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)
              return { columns, inner }
            }),
          )
          for (const column of lane.columns) assert.closeTo(column.width, lane.inner * 0.86, lane.inner * 0.04, `${column.key} is 86 % of the lane`)
          const [needsYou, pinned] = lane.columns
          assert.isDefined(needsYou, 'the lane draws its columns')
          assert.isDefined(pinned, 'the lane draws the column after Needs you')
          assert.isBelow(pinned.left - needsYou.left, lane.inner, 'the next column starts inside the lane: its edge shows')
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      300_000,
    )
  })
})
