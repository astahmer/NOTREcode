import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import {
  click,
  fill,
  openMenu,
  openSession,
  openSettings,
  pickOption,
  platform,
  press,
  pressKey,
  seeAttached,
  seeText,
  seeVisible,
  settingsTab,
  type Viewport,
} from '@notrecode/web-plugin/testing'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

const phone = (viewport: Viewport) => viewport.width < 640

/** Each pass starts an agent on its item, then one on a pick of two: a scripted answer for each, held in review by the backlog's gate. */
const script = JSON.stringify(Array.from({ length: 4 }, () => ({ text: ['Fixed the login form.'] })))

const cardIn = (column: string, title: string) => `#backlog-column-${column} button[id^="backlog-card-"]:has-text("${title}")`

/** The cards of one column: its item buttons, not the header's chevron and + or a card's menu. */
const cardsOf = (column: string) => `#backlog-column-${column} button[id^="backlog-card-"]`

/** The button on a card that opens the thread started on it, whichever column the card has reached. */
const threadOf = (title: string) => `#backlog li:has(button[id^="backlog-card-"]:has-text("${title}")) button[id^="backlog-thread-"]`

/** The menu a card opens: a right click on a pointer, a held finger on a phone. */
const cardMenu = '#backlog [role="menu"][aria-label$=" picked"]'

/** New opens the composer over the board on Todo; the title typed there and Enter add the item. */
const addItem = (page: Page, title: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#backlog-new').click())
    yield* fill(page, '#backlog-dump', title)
    yield* press(page, '#backlog-dump', 'Enter')
  })

/** A card a write just moved: waited on for a bounded time, so a board that never draws it fails on this step. */
const seeCard = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).waitFor({ state: 'attached', timeout: 5_000 }))

/**
 * What the board's chrome and its item sheet paint, and how far it reaches: an element of the header or the sheet that
 * ends past the board's right edge panned the page sideways, which a long title and a wrapped toolbar must never do.
 */
const overflowOf = (page: Page) =>
  page.evaluate(() => {
    const board = document.querySelector('#backlog')
    if (board === null) throw new Error('the board is not drawn')
    const edge = board.getBoundingClientRect().right
    const offenders: Array<string> = []
    for (const root of document.querySelectorAll('#backlog header, #backlog-sheet')) {
      for (const element of [root, ...root.querySelectorAll('*')]) {
        const rect = element.getBoundingClientRect()
        if (rect.width > 0 && rect.right > edge + 1) offenders.push(`${element.tagName.toLowerCase()}#${element.id}`)
      }
    }
    return { offenders, view: window.innerWidth, content: document.documentElement.scrollWidth }
  })

/**
 * The elements inside `root` that paint one of the work-state colours (amber or red, ink or wash) as text, fill or edge,
 * each prefixed `mark:` when it sits in the card's attention mark. Only that diamond is amber (DESIGN.md: attention); the
 * rest of a card is not a failed run, so it must not borrow the run palette.
 */
const workStatePaint = (page: Page, root: string) =>
  page.evaluate(selector => {
    const card = document.querySelector(selector)
    if (card === null) throw new Error(`${selector} is not drawn`)
    const probe = document.createElement('span')
    document.body.append(probe)
    const painted = (name: string) => {
      probe.style.color = `var(${name})`
      return window.getComputedStyle(probe).color.toLowerCase()
    }
    const banned = [
      '--notre-color-warning',
      '--notre-color-warning-ink',
      '--notre-color-warning-subtle',
      '--notre-color-danger',
      '--notre-color-danger-ink',
      '--notre-color-danger-subtle',
    ].map(painted)
    probe.remove()
    const properties = ['color', 'background-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color']
    const offenders: Array<string> = []
    for (const element of [card, ...card.querySelectorAll('*')]) {
      const style = window.getComputedStyle(element)
      for (const property of properties)
        if (banned.includes(style.getPropertyValue(property).toLowerCase()))
          offenders.push(`${element.closest('[data-mark="attention"]') === null ? '' : 'mark:'}${element.tagName.toLowerCase()}#${element.id} ${property}`)
    }
    return offenders
  }, root)

describe('web: backlog board', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the Board shows once Settings turns the plugin on, adds an item, moves it with the keyboard, comments, starts an agent that lands in review, and accepts the review when the card moves to done',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // Two folders on this machine, known projects once `projects.add` names them: the one-thread sheet asks which
          // of them a pick of both runs in.
          const folders = path.join(yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-backlog-projects-' })), 'folders')
          const web = path.join(folders, 'acme-web')
          const api = path.join(folders, 'acme-api')
          yield* fs.makeDirectory(web, { recursive: true })
          yield* fs.makeDirectory(api, { recursive: true })
          const { paths, open, pageErrors, invoke } = yield* openSession(script, {
            // Start agent opens on Use for new threads, which it reads from the saved settings: the dev server's own scripted
            // default is not one, and with nothing saved Start waits for a pick.
            env: { NOTRECODE_WEB_OWNER: '1' },
            devArgs: ['--default-model', 'scripted/default'],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `backlog-${viewport.name}-${name}.png`)
            const title = `Fix login (${viewport.name})`
            if (!phone(viewport)) {
              // The plugin is off on a fresh installation: no Board button until Settings › Plugins turns it on (user
              // feedback 2026-11-25 item 7: a launcher that only says "turn the plugin on" was a dead end).
              yield* seeAttached(page, '#open-settings')
              assert.strictEqual(yield* Effect.promise(() => page.locator('#open-board').count()), 0, 'no Board while the backlog is off')
              yield* openSettings(page, viewport)
              yield* settingsTab(page, 'Plugins')
              yield* fill(page, '#plugin-search', 'backlog')
              yield* Effect.promise(() => page.locator('#plugin-toggle-backlog').click())
              yield* seeAttached(page, '#plugin-list li[data-plugin="backlog"][data-status="enabled"]')
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              // The rail foot lays its controls out at one size: a Board launcher keeping the wide ghost chrome (92x40 at
              // x=-15 inside the 60 px rail) had its label clipped and sat on the Notifications row.
              yield* Effect.promise(() => page.locator('#open-board').waitFor({ state: 'visible', timeout: 5_000 }))
              const sizes = yield* Effect.promise(async () => ({
                board: await page.locator('#open-board').boundingBox(),
                sibling: await page.locator('[data-rail-foot] #open-notifications').boundingBox(),
                rail: await page.locator('[data-rail-foot]').boundingBox(),
              }))
              if (sizes.board === null || sizes.sibling === null || sizes.rail === null)
                throw new Error('the rail foot did not lay out the Board launcher, a neighbour and the rail itself')
              assert.strictEqual(sizes.board.width, sizes.sibling.width, 'the Board launcher is as wide as the rail’s other controls')
              assert.isAtLeast(sizes.board.x, sizes.rail.x, 'the Board launcher starts inside the rail')
            }
            yield* openMenu(page, viewport)
            yield* click(page, 'button', 'Board')
            // The board is the backlog plugin's panel: drawn in the layout, not over it, so the page's own chrome stays.
            yield* seeVisible(page, '#backlog')
            yield* Effect.promise(async () => {
              const tab = page.locator('[data-backlog-layout="board"]')
              const hint = tab.locator('kbd')
              await tab.focus()
              await page.keyboard.down('Control')
              await hint.waitFor()
              await page.evaluate(() => window.dispatchEvent(new Event('blur')))
              await hint.waitFor({ state: 'hidden' })
              await page.keyboard.up('Control')
              await page.keyboard.down('Control')
              await hint.waitFor()
              await tab.evaluate(element => element.blur())
              await hint.waitFor({ state: 'hidden' })
              await page.keyboard.up('Control')
            })
            yield* seeVisible(page, '#backlog-column-todo')
            if (!phone(viewport)) yield* seeVisible(page, '[data-rail-foot] #open-settings')
            // Its filter is the plugin's URL parameter (`p.backlog.board.filter`): Back and Forward over a link that names
            // it redraw the board on that view.
            yield* Effect.promise(async () => {
              await page.evaluate(() => {
                const url = new URL(location.href)
                url.searchParams.set('p.backlog.board.filter', 'attention')
                history.pushState(null, '', url)
              })
              await page.goBack()
              await page.goForward()
              // The filter is the Display strip's Needs attention box (Linear's display options), checked from the URL.
              await page.locator('#backlog-display-toggle').click()
              await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#backlog-display #backlog-attention')?.checked === true, undefined, {
                timeout: 5000,
              })
              await page.locator('#backlog-display #backlog-attention').click()
              await page.waitForFunction(() => !location.search.includes('p.backlog.board.filter'), undefined, { timeout: 5000 })
              await page.locator('#backlog-display-toggle').click()
            })
            assert.notInclude(page.url(), 'p.backlog.board.filter', 'the default filter leaves the address bar')
            // The board is one page: one heading, and New is its one primary action. An empty column still draws, its name
            // and a 0 count (Linear's column header, owner round 26), and keeps its place as a drop destination.
            assert.deepStrictEqual(
              yield* Effect.promise(() => page.locator('#backlog h1, #backlog h2').evaluateAll(nodes => nodes.map(node => (node.textContent ?? '').trim()))),
              ['Board'],
              'the board has one heading',
            )
            // Every column with nothing in it draws its name and counts 0.
            const emptyColumns = yield* Effect.promise(() =>
              page.evaluate(() =>
                [...document.querySelectorAll('#backlog section[id^="backlog-column-"]')]
                  .filter(section => section.querySelector('button[id^="backlog-card-"]') === null)
                  .map(section => ({
                    id: section.id,
                    name: (section.getAttribute('aria-label') ?? '').replace(/, \d+ items$/, ''),
                    head: (section.querySelector('h3')?.textContent ?? '').trim(),
                    count: (section.querySelector('h3')?.nextElementSibling?.textContent ?? '').trim(),
                  })),
              ),
            )
            assert.isNotEmpty(emptyColumns, 'a board with a few items still has a column with nothing in it')
            for (const column of emptyColumns)
              assert.deepStrictEqual([column.head, column.count], [column.name, '0'], `the empty ${column.name} column draws its name and counts 0`)
            if (!phone(viewport)) {
              // A card dropped on an empty column lands: the column is a legal target with nothing in it.
              const empty = emptyColumns[0]
              assert.isDefined(empty, 'the board has an empty column to drop on')
              const droppedTitle = `Drop target (${viewport.name})`
              yield* addItem(page, droppedTitle)
              yield* seeCard(page, cardIn('todo', droppedTitle))
              yield* Effect.promise(() => page.locator(`#${empty.id}`).scrollIntoViewIfNeeded())
              yield* Effect.promise(() => page.locator(cardIn('todo', droppedTitle)).dragTo(page.locator(`#${empty.id}`)))
              yield* seeCard(page, cardIn(empty.id.replace('backlog-column-', ''), droppedTitle))
            }
            yield* addItem(page, title)
            yield* seeAttached(page, cardIn('todo', title))
            yield* Effect.promise(async () => {
              await page.locator(cardIn('todo', title)).press('x')
              const picks = page.locator('#backlog-picks[aria-label="1 picked"]')
              await picks.waitFor()
              const bar = await picks.boundingBox()
              const dock = await page.locator('#backlog-capture').boundingBox()
              assert.ok(bar && dock && bar.y + bar.height <= dock.y, 'the pick bar stays above the composer')
              await page.locator('#backlog-picks-close').click()
            })

            // Keyboard: `s` on the focused card opens its Status menu (Linear's), and a status moves it there.
            yield* Effect.promise(() => page.locator(cardIn('todo', title)).focus())
            yield* Effect.promise(() => page.keyboard.press('s'))
            yield* Effect.promise(() => page.locator('#backlog-menu-doing').click())
            yield* seeAttached(page, cardIn('doing', title))
            yield* Effect.promise(() => page.locator('#backlog-column-doing').scrollIntoViewIfNeeded())
            yield* shoot('01-board')
            const picture = yield* Effect.promise(() => page.locator(cardIn('doing', title)).screenshot())
            const checkTarget = (selector: string) =>
              Effect.gen(function* () {
                if (!phone(viewport)) return
                const box = yield* Effect.promise(() => page.locator(selector).boundingBox())
                assert.isAtLeast(box?.width ?? 0, 44, selector)
                assert.isAtLeast(box?.height ?? 0, 44, selector)
              })

            yield* Effect.promise(() => page.locator(cardIn('doing', title)).click())
            yield* seeAttached(page, '#backlog-sheet')
            // The sheet names the item once, in its own words, and the capture stays on the board behind it.
            assert.deepStrictEqual(
              yield* Effect.promise(() =>
                page
                  .locator('#backlog-sheet h1, #backlog-sheet h2, #backlog-sheet h3')
                  .evaluateAll(nodes => nodes.map(node => (node.textContent ?? '').trim())),
              ),
              [title],
              'the item sheet has one title: the item’s',
            )
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('#backlog-sheet #backlog-dump').count()),
              0,
              'the new-item capture stays on the board, not in the item sheet',
            )
            yield* fill(page, '#backlog-comment', 'Repro on Safari only')
            yield* press(page, '#backlog-comment', 'Enter')
            yield* seeText(page, '#backlog-sheet', 'Repro on Safari only')
            yield* checkTarget('#backlog-picture')
            yield* checkTarget('#backlog-comment-send')
            const chooser = page.waitForEvent('filechooser')
            yield* Effect.promise(() => page.locator('#backlog-picture').click())
            yield* Effect.promise(async () => (await chooser).setFiles([{ name: 'reply.png', mimeType: 'image/png', buffer: picture }]))
            yield* seeVisible(page, '#backlog-sheet img[alt="reply.png"]')
            yield* Effect.promise(() => page.locator('#backlog-comment-send').click())
            yield* seeVisible(page, '#backlog-sheet img[alt="Attached picture"]')
            yield* Effect.promise(() =>
              page
                .locator('#backlog-sheet img[alt="Attached picture"]')
                .evaluate(image => (image instanceof HTMLImageElement ? image.decode() : Promise.reject(new Error('Expected an image')))),
            )
            yield* shoot('02-item')
            yield* Effect.promise(() => page.emulateMedia({ colorScheme: 'dark' }))
            yield* shoot('02-item-dark')
            yield* Effect.promise(() => page.emulateMedia({ colorScheme: 'light' }))

            // Back to todo through the sheet's status select, then start an agent: the run ends in a review gate.
            yield* pickOption(page, 'backlog-status', 'todo')
            yield* seeAttached(page, cardIn('todo', title))
            yield* seeAttached(page, '#backlog-start')
            yield* Effect.promise(() => page.locator('#backlog-start').click())
            // Start asks what runs before anything does (owner, 2026-12-15): it opens on the installation's route, the
            // scripted model here, and Start confirms it.
            yield* seeText(page, '[id^="backlog-start-runs-"]', 'Runs scripted/default')
            yield* Effect.promise(() => page.locator('[id^="backlog-start-confirm-"]').click())
            yield* seeAttached(page, cardIn('review', title))
            yield* seeText(page, '#backlog-attention', 'review')
            if (phone(viewport)) {
              yield* Effect.promise(async () => {
                const head = await page.locator('#backlog-sheet > :first-child').boundingBox()
                const close = await page.locator('#backlog-sheet-close').boundingBox()
                assert.ok(head && close && close.y + close.height <= head.y + head.height, 'the second row fits the sticky header')
                await page.locator('#backlog-comment').click()
              })
            }
            // A card waiting on a person is not a failed run: only its attention diamond is amber (the word is in the
            // sheet), and no other part of the card borrows the run palette's amber or red.
            const paint = yield* Effect.promise(() => workStatePaint(page, cardsOf('review')))
            assert.deepStrictEqual(
              paint.filter(entry => !entry.startsWith('mark:')),
              [],
              'the waiting card paints no work-state colour outside its mark',
            )
            assert.isNotEmpty(paint, 'the waiting card’s attention diamond is amber')
            yield* shoot('03-in-review')

            if (!phone(viewport)) {
              // Drag: a person drags the reviewed card to done (the sheet closes first; it covers the last columns).
              // The review is still pending, so the board asks first; Escape cancels and nothing moves.
              yield* Effect.promise(() => page.locator('#backlog-sheet-close').click())
              yield* Effect.promise(() => page.locator('#backlog-column-done').scrollIntoViewIfNeeded())
              yield* Effect.promise(() => page.locator(cardIn('review', title)).dragTo(page.locator('#backlog-column-done')))
              yield* seeText(page, '#page-dialog', 'Accept the review and move to done?')
              yield* press(page, '#page-dialog-cancel', 'Escape')
              yield* Effect.promise(() => page.locator('#page-dialog').waitFor({ state: 'detached', timeout: 0 }))
              yield* seeAttached(page, cardIn('review', title))
              yield* Effect.promise(() => page.locator(cardIn('review', title)).dragTo(page.locator('#backlog-column-done')))
            }
            // Phone: the sheet's status select asks the same question.
            if (phone(viewport)) yield* pickOption(page, 'backlog-status', 'done')
            yield* seeText(page, '#page-dialog', 'Accept the review and move to done?')
            yield* shoot('04-confirm')
            yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
            yield* seeAttached(page, cardIn('done', title))
            yield* shoot('05-done')
            if (phone(viewport)) {
              yield* press(page, '#backlog-sheet-close', 'Escape')
              yield* Effect.promise(() => page.locator('#backlog-sheet').waitFor({ state: 'detached', timeout: 0 }))
            }

            // A long title and the wrapped toolbar stay inside the board: the columns scroll on their own line, and the
            // page never pans sideways because of what an item is called.
            const longTitle = `Fix the login form (${viewport.name}) ${'unbreakable'.repeat(12)}`
            yield* addItem(page, longTitle)
            yield* seeCard(page, cardIn('todo', longTitle))
            yield* Effect.promise(() => page.locator(cardIn('todo', longTitle)).click())
            yield* Effect.promise(() => page.locator('#backlog-sheet').waitFor({ state: 'attached', timeout: 5_000 }))
            const overflow = yield* Effect.promise(() => overflowOf(page))
            assert.deepStrictEqual(overflow.offenders, [], 'no header or sheet element reaches past the board')
            assert.isAtMost(overflow.content, overflow.view, 'the page does not pan sideways')

            // Shift+→ still moves a card to its neighbour column, and the destination reveals it: an empty column holds
            // exactly the card that arrived, and the card names the column it moved to.
            yield* Effect.promise(() => page.locator('#backlog-sheet-close').click())
            yield* Effect.promise(() => page.locator('#backlog-sheet').waitFor({ state: 'detached', timeout: 0 }))
            yield* Effect.promise(() => page.locator(cardIn('todo', longTitle)).focus())
            yield* pressKey(page, 'Shift+ArrowRight')
            yield* seeCard(page, cardIn('doing', longTitle))
            const moved = (yield* Effect.promise(() =>
              page.locator(cardsOf('doing')).evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label') ?? '')),
            )).filter(label => label.includes(longTitle))
            assert.strictEqual(moved.length, 1, 'the destination column reveals the card the keyboard moved')
            assert.include(moved[0], `${longTitle}, doing.`, 'the card names the column it moved to')

            // Keyboard: ↑ / ↓ move the caret between the cards of one column, and Enter opens the one it reached. No
            // card changes column — Shift+→ and Shift+← are the keys that do that, and the ends of a column are boundaries. Both
            // viewports share the session, so the pass counts the cards it finds and adds its own on top.
            const cardsIn = () => Promise.all(['todo', 'doing', 'done'].map(column => page.locator(cardsOf(column)).count()))
            const [beforeTodo = 0, beforeDoing = 0, beforeDone = 0] = yield* Effect.promise(cardsIn)
            const names = [`Caret one (${viewport.name})`, `Caret two (${viewport.name})`]
            for (const name of names) {
              yield* addItem(page, name)
              yield* seeAttached(page, cardIn('todo', name))
            }
            const todo = page.locator(cardsOf('todo'))
            // The board's order is its own (newest first): the column names the row, and the keys walk it.
            const row = yield* Effect.promise(() => todo.evaluateAll(cards => cards.map(card => card.getAttribute('aria-label') ?? '')))
            const [firstCard = '', nextCard = ''] = row
            assert.deepStrictEqual(
              [firstCard, nextCard].map(label => names.some(name => label.includes(name))),
              [true, true],
              'this pass’s two cards sit next to each other at the top of the column',
            )
            const focusedCard = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
            yield* Effect.promise(() => todo.first().focus())
            // The first card of a column is its boundary: ↑ moves nothing and takes nothing out of the column.
            yield* pressKey(page, 'ArrowUp')
            assert.strictEqual(yield* Effect.promise(focusedCard), firstCard, '↑ at the top of a column stays on the card')
            yield* pressKey(page, 'ArrowDown')
            // The caret moves by a focus Command the board runs after the key: wait for it, bounded, then read where it is.
            yield* Effect.promise(() =>
              page.waitForFunction(label => document.activeElement?.getAttribute('aria-label') === label, nextCard, { timeout: 5_000 }).catch(() => undefined),
            )
            assert.strictEqual(yield* Effect.promise(focusedCard), nextCard, '↓ moves the caret to the next card of its column')
            yield* pressKey(page, 'Enter')
            const reached = names.find(name => nextCard.includes(name))
            assert.isDefined(reached, 'the card the caret reached is one of the two new ones')
            yield* seeText(page, '#backlog-sheet', reached)
            yield* Effect.promise(() => page.locator('#backlog-sheet-close').click())
            yield* Effect.promise(() => page.locator('#backlog-sheet').waitFor({ state: 'detached', timeout: 0 }))
            assert.deepStrictEqual(
              yield* Effect.promise(cardsIn),
              [beforeTodo + 2, beforeDoing, beforeDone],
              'the arrows that move the caret leave every card in the column it was in',
            )
            // Escape with no sheet open leaves the board: a panel closes with its tab, never by a stray key.
            yield* pressKey(page, 'Escape')
            yield* seeVisible(page, '#backlog')
            yield* Effect.promise(() => todo.first().focus())
            yield* pressKey(page, 'x')
            yield* pressKey(page, 'Shift+ArrowDown')
            yield* seeVisible(page, '#backlog-picks[aria-label="2 picked"]')
            yield* Effect.promise(() => todo.first().click({ button: 'right' }))
            // The card's own menu is open on the whole pick; Escape closes it alone, and the bar still holds the two.
            yield* seeText(page, cardMenu, '2 items picked')
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.locator(cardMenu).waitFor({ state: 'hidden', timeout: 5_000 }))
            yield* seeVisible(page, '#backlog-picks[aria-label="2 picked"]')
            yield* checkTarget('#backlog-delete')
            yield* Effect.promise(() => page.locator('#backlog-delete').click())
            yield* seeText(page, '#page-dialog', 'Delete 2 items permanently?')
            for (const name of names) yield* seeText(page, '#page-dialog', name)
            yield* checkTarget('#page-dialog-confirm')
            yield* checkTarget('#page-dialog-cancel')
            yield* shoot('06-delete')
            yield* Effect.promise(() => page.emulateMedia({ colorScheme: 'dark' }))
            yield* shoot('06-delete-dark')
            yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
            yield* Effect.promise(() => page.locator('#backlog-picks').waitFor({ state: 'detached' }))
            assert.deepStrictEqual(yield* Effect.promise(cardsIn), [beforeTodo, beforeDoing, beforeDone])
            // Owner asks 00098 and 00055 as pictures: the composer's project chip, the bar with the items picked, both
            // Start sheets on one pick, and the sheet that asks for the project when the picks disagree.
            const mine = `Fix the login form (${viewport.name})`
            const other = `Export the board as CSV (${viewport.name})`
            for (const name of [mine, other]) {
              yield* addItem(page, name)
              yield* seeCard(page, cardIn('todo', name))
            }
            const pick = (selector: string, extend: boolean) =>
              Effect.gen(function* () {
                yield* Effect.promise(() => page.locator(selector).focus())
                yield* pressKey(page, extend ? 'Shift+ArrowDown' : 'x')
              })
            yield* pick(cardIn('todo', mine), false)
            yield* pick(cardIn('todo', other), true)
            yield* seeVisible(page, '#backlog-picks[aria-label="2 picked"]')
            yield* checkTarget('#backlog-start-picked')
            yield* checkTarget('#backlog-start-picked-one')
            // The line above the board is the previous step's delete report: pressing Delete again clears it, and Cancel
            // leaves both picked items alone, so the pictures carry no leftover line.
            yield* Effect.promise(() => page.locator('#backlog-delete').click())
            yield* seeText(page, '#page-dialog', 'Delete 2 items permanently?')
            yield* Effect.promise(() => page.locator('#page-dialog-cancel').click())
            yield* shoot('07-picks')
            // One thread for each item: the sheet says how many threads start and never asks a project.
            yield* Effect.promise(() => page.locator('#backlog-start-picked').click())
            yield* seeAttached(page, '#backlog-start-route-picked')
            yield* checkTarget('#backlog-start-confirm-picked')
            // The sheet's first line is a placeholder until the route is read: each picture waits for the run it names.
            yield* seeText(page, '[id^="backlog-start-runs-"]', 'Runs scripted/default')
            yield* shoot('08-start-sheet-each')
            yield* Effect.promise(() => page.locator('#backlog-start-cancel-picked').click())
            yield* Effect.promise(() => page.locator('#backlog-start-route-picked').waitFor({ state: 'detached', timeout: 5_000 }))
            // One thread for all of them names the project it runs in: these items have none, so it says the page's folder.
            yield* Effect.promise(() => page.locator('#backlog-start-picked-one').click())
            yield* seeAttached(page, '#backlog-start-route-picked')
            yield* seeText(page, '#backlog-start-project-picked', 'Runs in the folder this page is in.')
            yield* seeText(page, '[id^="backlog-start-runs-"]', 'Runs scripted/default')
            yield* shoot('09-start-sheet-one')
            yield* Effect.promise(() => page.locator('#backlog-start-cancel-picked').click())
            yield* Effect.promise(() => page.locator('#backlog-start-route-picked').waitFor({ state: 'detached', timeout: 5_000 }))
            // The same two starts from the card itself (VISION 8.27): the pick is cleared and made again the way this
            // screen makes one, a finger held on each card on the phone, and the start leaves the bar's own sheet open.
            yield* Effect.promise(() => page.locator('#backlog-picks-close').click())
            const openCardMenu = (selector: string) =>
              Effect.promise(async () => {
                const target = page.locator(selector)
                if (!phone(viewport)) return target.click({ button: 'right' })
                const press = { pointerType: 'touch', pointerId: 7, isPrimary: true, bubbles: true }
                await target.dispatchEvent('pointerdown', press)
                await page.locator(cardMenu).waitFor({ state: 'visible', timeout: 5_000 })
                await target.dispatchEvent('pointerup', press)
              })
            if (phone(viewport)) {
              yield* openCardMenu(cardIn('todo', mine))
              yield* seeText(page, cardMenu, '1 item picked')
              yield* pressKey(page, 'Escape')
              yield* Effect.promise(() => page.locator(cardMenu).waitFor({ state: 'hidden', timeout: 5_000 }))
            } else {
              yield* pick(cardIn('todo', mine), false)
              yield* pick(cardIn('todo', other), true)
            }
            yield* openCardMenu(cardIn('todo', other))
            yield* seeText(page, cardMenu, '2 items picked')
            yield* seeText(page, `${cardMenu} [data-menu-item="start-each"]`, '2 threads')
            yield* checkTarget(`${cardMenu} [data-menu-item="start-each"]`)
            yield* checkTarget(`${cardMenu} [data-menu-item="start-one"]`)
            yield* shoot('19-card-menu')
            yield* Effect.promise(() => page.locator(`${cardMenu} [data-menu-item="start-one"]`).click())
            yield* seeAttached(page, '#backlog-start-route-picked')
            yield* seeText(page, '[id^="backlog-start-runs-"]', 'Runs scripted/default')
            yield* Effect.promise(() => page.locator('#backlog-start-confirm-picked').click())
            // One thread, drawn on both items: each names it as shared, and one press opens it.
            for (const name of [mine, other]) yield* seeText(page, threadOf(name), 'Thread · 2 items')
            yield* shoot('20-started-threads')
            // The composer's project chip: the folder every item the draft captures belongs to. A fresh installation knows
            // no folder yet, so the chip shows its own empty state and its picker open on the picks a person can make.
            const chip = '#backlog-capture [data-project-chip]'
            yield* Effect.promise(() => page.locator('#backlog-new').click())
            yield* fill(page, '#backlog-dump', `Draft the release notes (${viewport.name})`)
            // The desktop composer opens the chip's picker beside it; the phone keeps the chip itself in the dock.
            if (!phone(viewport)) {
              yield* Effect.promise(() => page.locator(chip).click())
              yield* Effect.promise(() => page.locator('#backlog-dump-project-popup').waitFor({ state: 'visible', timeout: 10_000 }))
            }
            yield* shoot('10-composer-chip')
            yield* checkTarget(chip)
            // The popup is visible a frame before its search field receives Escape.
            if (!phone(viewport)) {
              yield* Effect.promise(() => page.locator('#backlog-dump-project-search:focus').waitFor({ timeout: 5_000 }))
            }
            yield* pressKey(page, 'Escape')
            if (!phone(viewport)) {
              yield* Effect.promise(() => page.locator('#backlog-dump-project-popup').waitFor({ state: 'hidden', timeout: 5_000 }))
            }
            yield* pressKey(page, 'Escape')
            // The one thread for items of different projects (reviewer of ask00055): the sheet shows its project picker,
            // and the answer stays in it. One item captured in each of two projects on this machine.
            // Escape closes what is open, and the bar's x clears the pick it still holds, so the sheet below starts on
            // exactly the two items it asks about.
            yield* pressKey(page, 'Escape')
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(async () => {
              const close = page.locator('#backlog-picks-close')
              if (await close.isVisible()) await close.click()
            })
            // One item in each project, captured once: the phone shows the same board, so its picks are these two.
            if (!phone(viewport)) {
              yield* invoke('projects.add', { path: web })
              yield* invoke('projects.add', { path: api })
            }
            // A project row's value is `pick:<path>` (the picker's own prefix), whether it lists a folder or opens one.
            const folderRow = (popup: string, folder: string) => page.locator(`${popup} [data-folder-option="pick:${folder}"]`)
            const chooseFolder = (trigger: string, folder: string) =>
              Effect.gen(function* () {
                const row = folderRow('#backlog-dump-project-popup', folder)
                yield* Effect.promise(async () => {
                  if (!(await row.isVisible())) await page.locator(trigger).click()
                  await row.click()
                })
              })
            const captured = (folder: string, name: string) =>
              Effect.gen(function* () {
                yield* Effect.promise(() => page.locator('#backlog-new').click())
                yield* fill(page, '#backlog-dump', name)
                yield* chooseFolder(chip, folder)
                yield* press(page, '#backlog-dump', 'Enter')
                yield* seeCard(page, cardIn('todo', name))
                // The composer closes on its item, so the keys that pick a card reach the board and not the draft.
                yield* pressKey(page, 'Escape')
              })
            const inWeb = 'Draft the pricing page'
            const inApi = 'Rotate the API keys'
            if (!phone(viewport)) {
              yield* captured(web, inWeb)
              yield* captured(api, inApi)
            }
            // x toggles the focused card, so the two are picked whatever order the column draws them in.
            yield* pick(cardIn('todo', inWeb), false)
            yield* pick(cardIn('todo', inApi), false)
            yield* seeVisible(page, '#backlog-picks')
            yield* Effect.promise(() => page.locator('#backlog-start-picked-one').click())
            yield* seeText(page, '#backlog-start-project-picked', 'These items are in different projects: pick the project the one thread runs in.')
            // The two floating boxes of the picks, measured: the sheet clears the bar, and the bar's clear button sits
            // inside the bar's own box — the bar scrolls sideways, and a clear button scrolled out of sight is none.
            yield* Effect.promise(async () => {
              const box = async (selector: string) => {
                const found = await page.locator(selector).boundingBox()
                if (found === null) throw new Error(`${selector} is not drawn at ${viewport.width} px`)
                return found
              }
              const bar = await box('#backlog-picks')
              const close = await box('#backlog-picks-close')
              const sheetBox = await box('#backlog-start-route-picked')
              const failed: Array<string> = []
              if (sheetBox.y + sheetBox.height > bar.y + 0.5)
                failed.push(`the sheet covers the bar at ${viewport.width} px: its bottom ${sheetBox.y + sheetBox.height} is past the bar's top ${bar.y}`)
              const out =
                close.x < bar.x - 0.5 ||
                close.x + close.width > bar.x + bar.width + 0.5 ||
                close.y < bar.y - 0.5 ||
                close.y + close.height > bar.y + bar.height + 0.5
              if (out) failed.push(`the clear button sits outside the bar at ${viewport.width} px: ${JSON.stringify(close)} against ${JSON.stringify(bar)}`)
              assert.deepStrictEqual(failed, [])
            })
            yield* seeText(page, '[id^="backlog-start-runs-"]', 'Runs scripted/default')
            yield* shoot('11-start-sheet-project-asked')
            // The answer is kept in the picker, so the person reads the project back and can change it.
            const asked = folderRow('#backlog-start-project-chip-picked-popup', web)
            yield* Effect.promise(async () => {
              if (!(await asked.isVisible())) await page.locator('#backlog-start-project-chip-picked').click()
              await asked.click()
            })
            // The picker just below the sheet names the project, so the answered sheet has no line of its own.
            yield* Effect.promise(() => page.locator('#backlog-start-project-picked').waitFor({ state: 'detached', timeout: 5_000 }))
            yield* seeText(page, '#backlog-start-project-chip-picked', 'acme-web')
            // The answer is what the sheet reads, not the list that offered it: the popup closes before the picture.
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.locator('#backlog-start-project-chip-picked-popup').waitFor({ state: 'hidden', timeout: 5_000 }))
            yield* shoot('12-start-sheet-project-answered')
            yield* Effect.promise(() => page.locator('#backlog-start-cancel-picked').click())
            yield* Effect.promise(() => page.locator('#backlog-start-route-picked').waitFor({ state: 'detached', timeout: 5_000 }))
            // Last, since it leaves the board: one press on an item's thread shows the thread itself.
            yield* checkTarget(threadOf(other))
            yield* Effect.promise(() => page.locator(threadOf(other)).click())
            yield* seeText(page, '#thread-view', 'Fixed the login form.')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports, each with an agent turn on
      // one item and another on a pick of two: 60 to 80 s on a busy two-core machine.
      180_000,
    )
  })
})
