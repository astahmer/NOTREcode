import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Console, Effect, Option, Stream } from 'effect'
import { ChildProcess } from 'effect/process'

/**
 * Opening a backlog item as Linear does (owner round 28, item 13; plugins/backlog/README.md):
 * a click opens the item page over the board, Space peeks it over the board's right, and neither moves a column — the
 * board stays laid out underneath, exactly where it was. The capture, feed and comment boxes are the page's thread
 * composer (item 12), whose typed text stays readable. The page is the scene viewer (`pnpm run sandbox`) on the
 * populated board, at 1280 and at 390; `NOTRECODE_SCREENSHOTS=1` keeps the captures next to the backlog's others.
 */

const startViewer = () =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make(globalThis.process.execPath, ['apps/web/sandbox/main.ts'], {
      cwd: `${import.meta.dirname}/../../..`,
      extendEnv: true,
    })
    yield* child.stderr.pipe(Stream.decodeText, Stream.runForEach(Console.error), Effect.forkScoped)
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('ui scenes viewer: ')),
      Stream.runHead,
    )
    if (Option.isNone(line)) return yield* Effect.die(new Error(`the scene viewer exited with ${yield* child.exitCode} before printing its address`))

    return line.value.slice('ui scenes viewer: '.length).trim()
  })

// The one item the scene's `backlog.get` answers for: the card the cases open.
const shots = globalThis.process.env.NOTRECODE_SCREENSHOTS === '1'

const shoot = (page: Page, name: string) =>
  shots ? Effect.promise(() => page.screenshot({ path: `${import.meta.dirname}/../artifacts/${name}.png` })) : Effect.void

/** Where each column is drawn: what an open item must leave exactly as it was. */
const columnBoxes = (page: Page) =>
  Effect.promise(() =>
    page.locator('[id^="backlog-column-"]').evaluateAll(nodes =>
      nodes.map(node => {
        const box = node.getBoundingClientRect()
        return `${node.id} ${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}`
      }),
    ),
  )

/**
 * How far the first column sits from the lane's edge, and the lane's own padding: a snapping lane must stop at its
 * padding, as Linear's board keeps its gutter, never scroll the first column flush to the edge.
 */
const gutter = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('[id^="backlog-column-"]')
      .first()
      .evaluate(column => {
        const lane = column.parentElement
        if (lane === null) throw new Error('a column outside its lane')
        return { offset: Math.round(column.getBoundingClientRect().left - lane.getBoundingClientRect().left), padding: getComputedStyle(lane).paddingLeft }
      }),
  )

/**
 * What is wrong with the open item's head on this screen: a part drawn over another, past the head's edges, text spilling
 * out of the breadcrumb (at 390 px the "6 / 11" counter sat over "Backlog › b:f2k5"), or Start agent cut ("tart agen").
 */
const sheetHeadFaults = (page: Page) =>
  Effect.promise(() =>
    page.locator('#backlog-sheet > :first-child').evaluate(head => {
      const faults: Array<string> = []
      const edge = head.getBoundingClientRect()
      const name = (node: Element) => node.id || node.getAttribute('data-part') || node.getAttribute('aria-label') || node.textContent?.trim() || node.tagName
      const parts = [...head.children].filter(node => {
        const box = node.getBoundingClientRect()
        return box.width > 0 && box.height > 0 && node.getAttribute('aria-hidden') !== 'true' && node.childNodes.length > 0
      })
      for (const [index, part] of parts.entries()) {
        const box = part.getBoundingClientRect()
        if (box.left < edge.left - 0.5 || box.right > edge.right + 0.5) faults.push(`${name(part)} runs past the head`)
        for (const other of parts.slice(index + 1)) {
          const next = other.getBoundingClientRect()
          const apart = box.right <= next.left + 0.5 || next.right <= box.left + 0.5 || box.bottom <= next.top + 0.5 || next.bottom <= box.top + 0.5
          if (!apart) faults.push(`${name(part)} overlaps ${name(other)}`)
        }
      }
      const crumb = head.querySelector('[data-part="sheet-crumb"]')
      if (crumb === null) faults.push('no breadcrumb')
      else {
        const box = crumb.getBoundingClientRect()
        for (const piece of crumb.querySelectorAll('*'))
          if (piece.getBoundingClientRect().right > box.right + 0.5) faults.push(`"${piece.textContent ?? ''}" spills out of the breadcrumb`)
      }
      const start = head.querySelector('#backlog-start')
      if (start === null) faults.push('no Start agent')
      else if (start.scrollWidth > start.clientWidth) faults.push(`Start agent is cut (${String(start.clientWidth)} of ${String(start.scrollWidth)} px)`)
      return faults
    }),
  )

const waitFor = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ timeout: 15_000 }))

const opened = (browser: Awaited<ReturnType<typeof chromium.launch>>, url: string, viewport: { readonly width: number; readonly height: number }) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const page = await browser.newPage({ viewport, reducedMotion: 'reduce' })
      await page.goto(url)
      return page
    }),
    page => Effect.promise(() => page.close()),
  )

describe('a backlog item opens without moving the board', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'a click opens the page over the board, Space peeks over its right, the columns never move, and the boxes are the thread composer',
      () =>
        Effect.gen(function* () {
          const url = yield* startViewer()
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )

          const desktop = yield* opened(browser, `${url}/?scene=backlog-populated&viewport=1280&scheme=light`, { width: 1280, height: 800 })
          yield* waitFor(desktop, '#backlog [id^="backlog-card-"]')
          const desktopGutter = yield* gutter(desktop)
          assert.strictEqual(`${desktopGutter.offset}px`, desktopGutter.padding, 'the board keeps its left gutter')
          // The card in view first: a click scrolls its target into view, which is the browser's move, not the board's.
          yield* Effect.promise(() => desktop.locator('#backlog-card-k3f9').scrollIntoViewIfNeeded())
          const before = yield* columnBoxes(desktop)
          assert.isAbove(before.length, 2, 'the board draws its columns')

          // Space on a focused card: the peek floats over the right, the columns stay put.
          yield* Effect.promise(() => desktop.locator('#backlog-card-k3f9').focus())
          yield* Effect.promise(() => desktop.keyboard.press(' '))
          yield* waitFor(desktop, '#backlog-sheet[data-open="peek"] #backlog-comment')
          assert.deepStrictEqual(yield* columnBoxes(desktop), before, 'the peek moved no column')
          yield* shoot(desktop, 'backlog-desktop-11-peek')

          // A click: the item page covers the board, which waits underneath where it was.
          yield* Effect.promise(() => desktop.keyboard.press('Escape'))
          yield* Effect.promise(() => desktop.locator('#backlog-card-k3f9').click())
          yield* waitFor(desktop, '#backlog-sheet[data-open="page"] #backlog-comment')
          assert.deepStrictEqual(yield* columnBoxes(desktop), before, 'the page moved no column')

          // The comment box is the page's composer: its field, its + and its Send; typed text keeps the ink it is read in.
          const comment = desktop.locator('notre-composer-editor#backlog-comment')
          yield* Effect.promise(() => comment.click())
          yield* Effect.promise(() => desktop.keyboard.type('Repro on Safari only'))
          yield* Effect.promise(() => desktop.keyboard.press('ControlOrMeta+a'))
          const ink = yield* Effect.promise(() => comment.evaluate(node => getComputedStyle(node).color))
          assert.notStrictEqual(ink, 'rgba(0, 0, 0, 0)', 'the typed and selected text is drawn, not hidden behind a painted copy')
          yield* shoot(desktop, 'backlog-desktop-12-page')
          // Escape in the comment box gives the board back.
          yield* Effect.promise(() => desktop.keyboard.press('Escape'))
          yield* Effect.promise(() => desktop.locator('#backlog-sheet').waitFor({ state: 'detached', timeout: 5_000 }))

          // The feed's box is the same composer.
          yield* Effect.promise(() => desktop.locator('[data-backlog-layout="feed"]').click())
          yield* waitFor(desktop, 'notre-composer-editor#backlog-dump')
          yield* Effect.promise(() => desktop.locator('notre-composer-editor#backlog-dump').click())
          yield* Effect.promise(() => desktop.keyboard.type('bug: login fails on Safari !1 #web'))
          yield* waitFor(desktop, '#backlog-parsed')
          yield* shoot(desktop, 'backlog-desktop-13-feed-composer')

          // A phone: the page is the whole screen.
          const phone = yield* opened(browser, `${url}/?scene=backlog-phone&viewport=390&scheme=light`, { width: 390, height: 844 })
          yield* waitFor(phone, '#backlog [id^="backlog-card-"]')
          const phoneGutter = yield* gutter(phone)
          assert.strictEqual(`${phoneGutter.offset}px`, phoneGutter.padding, 'a phone keeps the gutter too')
          yield* Effect.promise(() => phone.locator('#backlog-card-k3f9').click())
          yield* waitFor(phone, '#backlog-sheet[data-open="page"] #backlog-comment')
          const sheet = yield* Effect.promise(() => phone.locator('#backlog-sheet').evaluate(node => node.getBoundingClientRect().width))
          const board = yield* Effect.promise(() => phone.locator('#backlog').evaluate(node => node.getBoundingClientRect().width))
          assert.strictEqual(Math.round(sheet), Math.round(board), 'on a phone the item page is as wide as the board')
          yield* shoot(phone, 'backlog-phone-12-page')

          // An unclaimed item's head on a phone: breadcrumb with its tracker key, counter, steps and Start agent, each
          // whole and apart (at 390 px the counter sat over the breadcrumb and Start agent read "tart agen").
          const item = yield* opened(browser, `${url}/?scene=backlog-item-phone&viewport=390&scheme=light`, { width: 390, height: 844 })
          yield* waitFor(item, '#backlog-card-z2q6')
          yield* Effect.promise(() => item.locator('#backlog-card-z2q6').click())
          yield* waitFor(item, '#backlog-sheet[data-open="page"] #backlog-start')
          assert.deepStrictEqual(yield* sheetHeadFaults(item), [], 'the page head draws every part whole and apart at 390 px')
          yield* shoot(item, 'backlog-phone-14-item-head')
          // The peek, a whole screen on a phone too, adds its expand button to the same head.
          yield* Effect.promise(() => item.keyboard.press('Escape'))
          yield* Effect.promise(() => item.locator('#backlog-sheet').waitFor({ state: 'detached', timeout: 5_000 }))
          yield* Effect.promise(() => item.locator('#backlog-card-z2q6').focus())
          yield* Effect.promise(() => item.keyboard.press(' '))
          yield* waitFor(item, '#backlog-sheet[data-open="peek"] #backlog-sheet-expand')
          assert.deepStrictEqual(yield* sheetHeadFaults(item), [], 'the peek head draws every part whole and apart at 390 px')
        }),
      180_000, // builds the scene viewer, then drives Chromium at two sizes
    )
  })
})
