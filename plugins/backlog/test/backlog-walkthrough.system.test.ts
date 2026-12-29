import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Path } from 'effect'
import {
  click,
  fill,
  modKey,
  openMenu,
  openSession,
  platform,
  pressKey,
  seeAttached,
  seeVisible,
  shootInto,
  type Viewport,
} from '@notrecode/web-plugin/testing'

/**
 * Show me around the board: the ⋯ menu and the palette start one walkthrough a plugin declares (the board's four
 * toolbar controls), the card sits beside the ringed control without covering it, and the whole path works with the
 * keyboard alone from opening the ⋯ menu to closing the card at 1280 and 390 px. `NOTRECODE_SCREENSHOTS=1` writes the
 * PNGs under `plugins/backlog/artifacts/walkthrough/` through `shootInto` (copied into the thread's `.tmp` folder for
 * review).
 */

const desktopViewport: Viewport = { name: '1280', width: 1280, height: 800 }
const phoneViewport: Viewport = { name: '390', width: 390, height: 844, touch: true }
const viewports: ReadonlyArray<Viewport> = [desktopViewport, phoneViewport]

const targets = ['[data-backlog-layout-switch]', '#backlog-search', '#backlog-display-toggle', '#backlog-new']

/**
 * The arrow keys walk the open menu's rows to `value`. A menu takes the focus and the keys a moment after it opens
 * (`apps/web/test/row-menu-escape.system.test.ts` waits the same way); an arrow pressed before that goes nowhere. The
 * kit keeps the focus on the popup and marks the row the keys are on (`data-highlighted`, `aria-activedescendant`).
 */
const arrowToRow = (page: Page, value: string) =>
  Effect.gen(function* () {
    const on = (row: string) =>
      Effect.promise(() =>
        page.evaluate(name => {
          const item = document.querySelector(`[data-menu-item="${name}"]`)
          return item?.hasAttribute('data-highlighted') === true
        }, row),
      )
    yield* Effect.promise(() => page.locator('[data-menu-keys]').waitFor({ state: 'attached', timeout: 5_000 }))
    yield* Effect.promise(() => page.waitForFunction(() => document.activeElement?.closest('[data-menu-popup]') !== null, undefined, { timeout: 5_000 }))
    if (yield* on(value)) return
    for (let press = 0; press < 4; press += 1) {
      yield* pressKey(page, 'ArrowDown')
      if (yield* on(value)) return
    }
    assert.fail(`the arrow keys never reached the ${value} row`)
  })

const cardGeometry = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const card = document.querySelector<HTMLElement>('[data-walkthrough-card]')
      const ring = document.querySelector<HTMLElement>('[data-walkthrough-ring]')
      const panel = ring?.getAttribute('data-walkthrough-panel') ?? ''
      const selector = ring?.getAttribute('data-walkthrough-target') ?? ''
      const root = panel === '' ? null : document.querySelector(`[data-wb-body="${panel}"]`)
      const target = root === null || selector === '' ? null : root.querySelector<HTMLElement>(selector)
      if (card === null || ring === null || target === null) throw new Error('the walkthrough card, ring or its control is not drawn')
      const cardBox = card.getBoundingClientRect()
      const ringBox = ring.getBoundingClientRect()
      const targetBox = target.getBoundingClientRect()
      const apart = (left: DOMRect, right: DOMRect) =>
        left.right <= right.left + 0.5 || right.right <= left.left + 0.5 || left.bottom <= right.top + 0.5 || right.bottom <= left.top + 0.5
      return {
        panel,
        selector,
        title: card.querySelector('[data-walkthrough-title]')?.textContent ?? '',
        count: card.querySelector('[data-walkthrough-count]')?.textContent ?? '',
        next: card.querySelector('[data-walkthrough-next]')?.textContent ?? '',
        height: Math.round(cardBox.height * 10) / 10,
        text: card.querySelector('[data-walkthrough-text]')?.textContent ?? '',
        prev: card.querySelector('[data-walkthrough-prev]') !== null,
        dividers: [...card.querySelectorAll('*')].some(element => {
          if (element.tagName === 'BUTTON') return false
          const style = getComputedStyle(element)
          const line = (width: string, kind: string) => width !== '' && width !== '0px' && kind !== 'none'
          return line(style.borderTopWidth, style.borderTopStyle) || line(style.borderBottomWidth, style.borderBottomStyle)
        }),
        smallButtons: [...card.querySelectorAll('button')].flatMap(button => {
          const box = button.getBoundingClientRect()
          return box.width < 43.5 || box.height < 43.5 ? [`${button.getAttribute('aria-label') ?? button.textContent ?? ''}:${box.width}x${box.height}`] : []
        }),
        atBottom: Math.abs(cardBox.bottom - innerHeight) <= 1 && cardBox.left <= 1 && cardBox.right >= innerWidth - 1,
        card: { left: cardBox.left, top: cardBox.top, right: cardBox.right, bottom: cardBox.bottom },
        target: { left: targetBox.left, top: targetBox.top, right: targetBox.right, bottom: targetBox.bottom },
        ring: { left: ringBox.left, top: ringBox.top, right: ringBox.right, bottom: ringBox.bottom },
        apart: apart(cardBox, targetBox) && apart(cardBox, ringBox),
        inViewport: cardBox.left >= 0 && cardBox.top >= 0 && cardBox.right <= innerWidth + 0.5 && cardBox.bottom <= innerHeight + 0.5,
        targetInViewport: targetBox.top >= 0 && targetBox.bottom <= cardBox.top + 0.5,
      }
    }),
  )

describe('web: show me around the board', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the menu entry and the palette start the board walkthrough, the four steps explain the toolbar without covering it, and the keyboard walks and closes it at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const artifacts = new URL('../artifacts', import.meta.url).pathname
          const { open, pageErrors, invoke } = yield* openSession('[]', {
            env: { NOTRECODE_WEB_OWNER: '1' },
            devArgs: ['--default-model', 'scripted/default'],
            artifacts,
          })

          // The backlog plugin off: the page works as before, no walkthrough card exists and the palette has no row.
          const off = yield* open(desktopViewport)
          yield* seeAttached(off, '#connection[data-status="connected"]')
          yield* pressKey(off, `${modKey}+k`)
          yield* seeVisible(off, '#palette-input')
          yield* fill(off, '#palette-input', 'Show me around')
          assert.strictEqual(
            yield* Effect.promise(() => off.locator('#palette-list [role="option"]', { hasText: 'Show me around the board' }).count()),
            0,
            'no walkthrough row while the backlog plugin is off',
          )
          assert.strictEqual(yield* Effect.promise(() => off.locator('[data-walkthrough-card]').count()), 0)
          yield* pressKey(off, 'Escape')
          yield* Effect.promise(() => off.close())

          yield* invoke('plugins.enable', { id: 'backlog' })
          yield* invoke('config.set', { key: 'web.theme', value: { mode: 'dark', name: 'default' }, scope: 'installation' })
          const shoot = shootInto({ directory: path.join(artifacts, 'walkthrough') })

          for (const viewport of viewports) {
            yield* Effect.gen(function* () {
              const page = yield* open(viewport)
              yield* Effect.promise(() => page.locator('#open-board').waitFor({ state: 'attached', timeout: 30_000 }))
              // The palette row opens the board first when it is not open.
              if (viewport.name === '1280') {
                yield* pressKey(page, `${modKey}+k`)
                yield* seeVisible(page, '#palette-input')
                yield* fill(page, '#palette-input', 'Show me around')
                const row = '#palette-list [data-value="action:walkthrough.start:backlog.board"]'
                yield* seeVisible(page, row)
                yield* Effect.promise(() => page.locator(row).click())
                yield* seeVisible(page, '#backlog')
                yield* seeVisible(page, '[data-walkthrough-card]')
                yield* Effect.promise(() =>
                  page.waitForFunction(() => document.activeElement?.hasAttribute('data-walkthrough-card') === true, undefined, { timeout: 5_000 }),
                )
                assert.strictEqual((yield* cardGeometry(page)).selector, targets[0])
                // Closing it is final: Escape closes the card and it stays closed on the board.
                yield* pressKey(page, 'Escape')
                yield* Effect.promise(() => page.locator('[data-walkthrough-card]').waitFor({ state: 'detached', timeout: 5_000 }))
              } else {
                yield* openMenu(page, viewport)
                yield* click(page, 'button', 'Board')
                yield* seeVisible(page, '#backlog')
              }
              yield* Effect.promise(() => page.locator('#backlog-more').waitFor({ state: 'visible', timeout: 5_000 }))

              // Keyboard alone from opening the ⋯ menu to closing the card.
              yield* Effect.promise(() => page.locator('#backlog-more').focus())
              yield* pressKey(page, 'Enter')
              yield* seeVisible(page, '[data-menu-item="walkthrough"]')
              yield* arrowToRow(page, 'walkthrough')
              yield* shoot(page, `after-${viewport.name}-more.png`)
              yield* pressKey(page, 'Enter')
              yield* seeVisible(page, '[data-walkthrough-card]')
              yield* Effect.promise(() =>
                page.waitForFunction(() => document.activeElement?.hasAttribute('data-walkthrough-card') === true, undefined, { timeout: 5_000 }),
              )

              for (const [index, expected] of ['Pick a layout', 'Filter the board', 'Open display options', 'Add an item'].entries()) {
                if (index > 0) yield* pressKey(page, 'ArrowRight')
                const geometry = yield* cardGeometry(page)
                assert.strictEqual(geometry.selector, targets[index], `${viewport.name} step ${index + 1} rings ${targets[index]}`)
                assert.strictEqual(geometry.title, expected)
                assert.strictEqual(geometry.count, `${index + 1} of 4`)
                assert.strictEqual(geometry.next, index === 3 ? 'Done' : 'Next')
                assert.isTrue(geometry.apart, `${viewport.name} step ${index + 1}: the card does not cover the ringed control`)
                assert.isTrue(geometry.inViewport, `${viewport.name} step ${index + 1}: the card stays inside the viewport`)
                assert.isTrue(geometry.targetInViewport, `${viewport.name} step ${index + 1}: the control is scrolled above the card`)
                assert.strictEqual(geometry.prev, index > 0, `${viewport.name} step ${index + 1}: Back is drawn only from step 2`)
                assert.isFalse(geometry.dividers, `${viewport.name} step ${index + 1}: the card has no divider lines`)
                assert.isBelow(
                  geometry.height,
                  viewport.name === '1280' ? 138 : 214,
                  `${viewport.name} step ${index + 1}: the card is shorter than before (${geometry.height} px)`,
                )
                if (viewport.name === '390') {
                  assert.deepStrictEqual(geometry.smallButtons, [], 'every button on the phone is at least 44x44 px')
                  assert.isTrue(geometry.atBottom, 'the phone card is a bottom sheet')
                }
                if (index === 3) {
                  if (viewport.name === '1280') assert.match(geometry.text, /\bC\b/u, 'the desktop sentence names C')
                  else assert.isFalse(/\bC\b/u.test(geometry.text), 'the phone sentence leaves out C')
                }
                yield* shoot(page, `after-${viewport.name}-step-${index + 1}.png`)
              }

              // Back and left move back; arrows stop at the ends.
              yield* pressKey(page, 'ArrowLeft')
              assert.strictEqual((yield* cardGeometry(page)).title, 'Open display options')
              yield* pressKey(page, 'ArrowRight')
              assert.strictEqual((yield* cardGeometry(page)).title, 'Add an item')

              // Back disappearing to step 1 hands the focus to Next, never the page body.
              yield* pressKey(page, 'ArrowLeft')
              yield* pressKey(page, 'ArrowLeft')
              yield* Effect.promise(() =>
                page.waitForFunction(() => document.querySelector('[data-walkthrough-title]')?.textContent === 'Filter the board', undefined, {
                  timeout: 5_000,
                }),
              )
              yield* Effect.promise(() => page.locator('[data-walkthrough-prev]').focus())
              yield* pressKey(page, 'Enter')
              yield* Effect.promise(() =>
                page.waitForFunction(() => document.querySelector('[data-walkthrough-title]')?.textContent === 'Pick a layout', undefined, { timeout: 5_000 }),
              )
              const focusOnNext = yield* Effect.promise(() => page.evaluate(() => document.activeElement?.getAttribute('data-walkthrough-next') !== null))
              assert.isTrue(focusOnNext, 'focus falls on Next when Back disappears')
              for (const expectedTitle of ['Filter the board', 'Open display options', 'Add an item']) {
                yield* pressKey(page, 'ArrowRight')
                yield* Effect.promise(() =>
                  page.waitForFunction(title => document.querySelector('[data-walkthrough-title]')?.textContent === title, expectedTitle, { timeout: 5_000 }),
                )
              }

              // Finish with the Done button, reached by Tab from the card, as a keyboard alone does.
              yield* Effect.promise(() => page.locator('[data-walkthrough-card]').focus())
              let reached = false
              for (let step = 0; step < 8; step += 1) {
                yield* pressKey(page, 'Tab')
                reached = yield* Effect.promise(() => page.evaluate(() => document.activeElement?.getAttribute('data-walkthrough-next') !== null))
                if (reached) break
              }
              assert.isTrue(reached, 'Tab reaches Done')
              yield* pressKey(page, 'Enter')
              yield* Effect.promise(() => page.locator('[data-walkthrough-card]').waitFor({ state: 'detached', timeout: 5_000 }))
              // The card closed and the keyboard was not dropped: the focus is on a control, never on the page's body.
              yield* Effect.promise(() =>
                page.waitForFunction(() => document.activeElement !== null && document.activeElement !== document.body, undefined, { timeout: 5_000 }),
              )
              const afterDone = yield* Effect.promise(() => page.evaluate(() => document.activeElement?.id ?? document.activeElement?.tagName ?? ''))
              assert.notStrictEqual(afterDone.toLowerCase(), 'body', 'the keyboard goes on from where the card was')

              // It does not come back on a reload until started again.
              yield* Effect.promise(() => page.reload())
              yield* seeVisible(page, '#backlog')
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-walkthrough-card]').count()), 0)

              if (viewport.name === '1280') {
                // One step in the light scheme.
                yield* invoke('config.set', { key: 'web.theme', value: { mode: 'light', name: 'default' }, scope: 'installation' })
                const light = yield* open(viewport)
                yield* Effect.promise(() => light.locator('#open-board').waitFor({ state: 'attached', timeout: 30_000 }))
                yield* openMenu(light, viewport)
                yield* click(light, 'button', 'Board')
                yield* seeVisible(light, '#backlog')
                yield* Effect.promise(() => light.locator('#backlog-more').focus())
                yield* pressKey(light, 'Enter')
                yield* seeVisible(light, '[data-menu-item="walkthrough"]')
                yield* arrowToRow(light, 'walkthrough')
                yield* pressKey(light, 'Enter')
                yield* seeVisible(light, '[data-walkthrough-card]')
                yield* Effect.promise(() =>
                  light.waitForFunction(() => document.activeElement?.hasAttribute('data-walkthrough-card') === true, undefined, { timeout: 5_000 }),
                )
                yield* pressKey(light, 'ArrowRight')
                assert.strictEqual((yield* cardGeometry(light)).title, 'Filter the board')
                yield* shoot(light, 'after-1280-step-2-light.png')
                yield* pressKey(light, 'Escape')
                yield* Effect.promise(() => light.locator('[data-walkthrough-card]').waitFor({ state: 'detached', timeout: 5_000 }))
                yield* Effect.promise(() => light.close())
                yield* invoke('config.set', { key: 'web.theme', value: { mode: 'dark', name: 'default' }, scope: 'installation' })
              }
              yield* Effect.promise(() => page.close())
            }).pipe(Effect.scoped)
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      240_000,
    )
  })
})
