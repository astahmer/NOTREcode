import { assert, describe, it } from '@effect/vitest'
import { fixtureClis } from '@notrecode/cli-testing/fixture-clis'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Layer, Schedule, Schema } from 'effect'
import { DevSession, notreCli, platform, seeText, seeVisible, SessionLayer, type Viewport } from '@notrecode/web-testing'

/**
 * The account cards of the usage popover and their menu on a real page: a right click, a phone's long press and the
 * keyboard open the same account menu as the AI accounts page, with Hide from this list and its Undo. Evidence lands
 * under `plugins/ai-accounts/artifacts/card-menu/` when `NOTRECODE_SCREENSHOTS=1`.
 */

const artifacts = new URL('../artifacts', import.meta.url).pathname

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const Accounts = Schema.Array(Schema.Struct({ account: Schema.Struct({ id: Schema.String, displayName: Schema.String, enabled: Schema.Boolean }) }))
const Created = Schema.Struct({ id: Schema.String })
const NextAnswer = Schema.Struct({ next: Schema.NullOr(Schema.Struct({ account: Schema.String })) })

const cardIds = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-part="account-cards-grid"] [data-account-card]').evaluateAll(cards => cards.map(card => card.getAttribute('data-account-card') ?? '')),
  )

/** Each card's icon, name and grip: where they stand, how tall its head is, and what each shows (`null` when absent). */
const cardGeometry = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-part="account-cards-grid"] [data-account-card]').evaluateAll(cards =>
      cards.map(card => {
        const mark = card.querySelector('[data-mark]')
        const name = card.querySelector('[data-part="account-card-name"]')
        const grip = card.querySelector('[data-account-grip]')
        const head = name?.parentElement
        return {
          id: card.getAttribute('data-account-card') ?? '',
          hasGrip: grip !== null,
          markX: mark?.getBoundingClientRect().x ?? Number.NaN,
          nameX: name?.getBoundingClientRect().x ?? Number.NaN,
          gripX: grip?.getBoundingClientRect().x ?? Number.NaN,
          headHeight: head?.getBoundingClientRect().height ?? Number.NaN,
          markOpacity: mark === null ? null : getComputedStyle(mark).opacity,
          gripOpacity: grip === null ? null : getComputedStyle(grip).opacity,
        }
      }),
    ),
  )

const nextAccountOf = (invoke: (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json>, thread: string) =>
  Effect.gen(function* () {
    const answer = yield* invoke('accounts.next', { thread })

    return Schema.decodeUnknownSync(NextAnswer)(answer).next?.account ?? ''
  })

/** The chip preferences as stored, once the write that changed them has landed. */
const savedChips = (home: string, needle: string) =>
  Effect.gen(function* () {
    let prefs = ''
    yield* Effect.repeat(
      Effect.gen(function* () {
        prefs = yield* notreCli(home, ['config', 'get', 'web.statusChips', '--json'])

        return prefs.replace(/\s+/gu, '').includes(needle)
      }),
      { schedule: Schedule.spaced('100 millis'), until: found => found, times: 60 },
    )

    return prefs
  })

const UsageHiddenSetting = Schema.fromJsonString(Schema.Struct({ value: Schema.Array(Schema.String) }))

const readUsageHidden = (home: string) =>
  notreCli(home, ['config', 'get', 'ai-accounts.usageHidden', '--json']).pipe(Effect.flatMap(Schema.decodeUnknownEffect(UsageHiddenSetting)), Effect.orDie)

const waitFor = (page: Page, selector: string, state: 'visible' | 'hidden' | 'detached' | 'attached' = 'visible', timeout = 10_000) =>
  Effect.promise(() => page.locator(selector).first().waitFor({ state, timeout }))

const boxOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    if (found === null) throw new Error(`${selector} is not drawn`)

    return found
  })

/** The three invented accounts, once for the shared server, every account in the bar, and a thread to open. */
const ensureAccounts = Effect.gen(function* () {
  const { invoke } = yield* DevSession
  yield* invoke('config.set', { key: 'ai-accounts.statusBar', value: 'all' })
  const listed = yield* invoke('accounts.list', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Accounts)), Effect.orDie)
  const ids = listed.map(view => view.account.id)
  for (const account of [
    { id: 'claude-work', kind: 'claude', displayName: 'Claude Work' },
    { id: 'claude-side', kind: 'claude', displayName: 'Claude Side' },
    { id: 'codex-lab', kind: 'codex', displayName: 'Codex Lab' },
  ] as const) {
    if (!ids.includes(account.id)) yield* invoke('accounts.add', account)
  }
  const thread = yield* invoke('threads.create', { title: 'Account card menu' }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Created)), Effect.orDie)

  return thread.id
})

/** Opens the page on a thread, where the status bar and its account chips are drawn. */
const openOnThread = (viewport: Viewport, thread: string) =>
  Effect.gen(function* () {
    const { openAt } = yield* DevSession
    const page = yield* openAt(viewport, `/?thread=${encodeURIComponent(thread)}`)
    yield* waitFor(page, '#connection[data-status="connected"]', 'attached', 30_000)

    return page
  })

const accountsNow = Effect.gen(function* () {
  const { invoke } = yield* DevSession

  return yield* invoke('accounts.list', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Accounts)), Effect.orDie)
})

/** A finger put down on the card and held until the browser's long press opens its menu. */
const longPress = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const box = yield* boxOf(page, selector)
    const point = { x: box.x + box.width / 2, y: box.y + Math.min(28, box.height / 2) }
    const cdp = yield* Effect.acquireRelease(
      Effect.promise(() => page.context().newCDPSession(page)),
      session => Effect.promise(() => session.detach()),
    )
    yield* Effect.promise(() => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] }))
    yield* waitFor(page, '[data-account-card-menu-for]', 'visible', 8_000)
    yield* Effect.promise(() => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }))
  })

/** The file's one dev server and browser, with the fixture CLIs that answer the status and quota reads. */
const session = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-account-card-menu-' })
    const clis = yield* fixtureClis({
      root,
      home: root,
      profiles: {
        'claude-work': { loggedIn: true },
        'claude-side': { loggedIn: true },
        'codex-lab': { loggedIn: true },
      },
    })

    return SessionLayer({ script: '[]', artifacts, env: { PATH: `${clis}:${process.env.PATH ?? ''}` } })
  }),
).pipe(Layer.provide(platform))

describe('web: the usage popover account menu', () => {
  it.layer(session, { excludeTestServices: true, timeout: '120 seconds' })(it => {
    it.effect(
      'desktop: right click and keyboard open the card menu, rename, hide with Undo, and remove asks first',
      () =>
        Effect.gen(function* () {
          const { home, paths, pageErrors, invoke } = yield* DevSession
          const thread = yield* ensureAccounts
          const page = yield* openOnThread(desktop, thread)
          yield* waitFor(page, '[data-account-chip="claude-work"]', 'visible', 20_000)
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-work"]').click({ timeout: 20_000 }))
          yield* waitFor(page, '[data-account-card="claude-work"]')
          yield* waitFor(page, '[data-part="account-cards"]')

          // 1. Hover the card: its ⋯ shows, and the cards are the desktop shot.
          // Wait until the ⋯ is attached, then read its opacity in the page in one call. The red run read '' through a
          // locator handle (cause not proven: the page redraws the cards while the popover opens).
          yield* waitFor(page, '[data-account-card-menu="claude-work"]', 'attached')
          const before = yield* Effect.promise(() =>
            page.evaluate(() => {
              const element = document.querySelector('[data-account-card-menu="claude-work"]')
              return element === null ? 'missing' : getComputedStyle(element).opacity
            }),
          )
          assert.strictEqual(before, '0', '⋯ is hidden until the card is hovered')
          yield* Effect.promise(() => page.locator('[data-account-card="claude-work"]').hover())
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => getComputedStyle(document.querySelector('[data-account-card-menu="claude-work"]') ?? document.body).opacity === '1',
              undefined,
              { timeout: 3_000 },
            ),
          )
          const hovered = yield* Effect.promise(() =>
            page.evaluate(() => {
              const element = document.querySelector('[data-account-card-menu="claude-work"]')
              return element === null ? 'missing' : getComputedStyle(element).opacity
            }),
          )
          assert.strictEqual(hovered, '1', '⋯ shows on the hovered card')
          yield* waitFor(page, '[data-account-card-menu="claude-work"]')
          yield* paths.shoot(page, 'card-menu/desktop-cards.png')

          // 2. Right click: the menu shows, inside the window, and the cards stay.
          yield* Effect.promise(() => page.locator('[data-account-card="claude-work"]').click({ button: 'right' }))
          yield* waitFor(page, '[data-account-card-menu-for="claude-work"]')
          assert.isTrue(yield* Effect.promise(() => page.locator('[data-part="account-cards"]').isVisible()), 'the cards stay open')
          const menuBox = yield* boxOf(page, '[data-account-card-menu-for="claude-work"]')
          assert.isAtLeast(menuBox.x, 0, 'the menu starts inside the window')
          assert.isAtLeast(menuBox.y, 0, 'the menu starts inside the window')
          assert.isAtMost(menuBox.x + menuBox.width, desktop.width, 'the menu ends inside the window')
          assert.isAtMost(menuBox.y + menuBox.height, desktop.height, 'the menu ends inside the window')
          yield* paths.shoot(page, 'card-menu/desktop-menu.png')

          // 3. Escape closes only the menu, giving the focus back to the card's ⋯; a second Escape closes the cards.
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* waitFor(page, '[data-account-card-menu-for="claude-work"]', 'hidden')
          assert.isTrue(yield* Effect.promise(() => page.locator('[data-part="account-cards"]').isVisible()), 'the cards stay open')
          yield* Effect.promise(() => page.waitForFunction(() => document.activeElement?.id === 'account-card-menu-claude-work', undefined, { timeout: 5_000 }))
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* waitFor(page, '[data-part="account-cards"]', 'hidden')

          // 4. Open again, the ⋯ by keyboard, Rename: focus is in the field; Escape cancels, Enter saves.
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-work"]').click())
          yield* waitFor(page, '[data-account-card="claude-work"]')
          yield* waitFor(page, '[data-part="account-cards"]')
          yield* Effect.promise(() => page.locator('[data-account-card-menu="claude-work"]').focus())
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          yield* waitFor(page, '[data-account-card-menu-for="claude-work"]')
          yield* Effect.promise(() => page.locator('[data-account-card-menu-for="claude-work"] [data-menu-item="rename"]').click())
          yield* waitFor(page, '[data-rename="claude-work"]')
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.activeElement?.matches('[data-rename="claude-work"]') === true, undefined, { timeout: 5_000 }),
          )
          const field = page.locator('[data-rename="claude-work"]')
          assert.strictEqual(yield* Effect.promise(() => field.inputValue()), 'Claude Work')
          yield* Effect.promise(() => field.fill('Claude Work Two'))
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* waitFor(page, '[data-rename="claude-work"]', 'detached')
          assert.isTrue(yield* Effect.promise(() => page.locator('[data-part="account-cards"]').isVisible()), 'Escape cancels the rename only')
          yield* seeText(page, '[data-account-card="claude-work"] [data-part="account-card-name"]', 'Claude Work')
          assert.strictEqual((yield* accountsNow).find(view => view.account.id === 'claude-work')?.account.displayName, 'Claude Work')
          yield* Effect.promise(() => page.locator('[data-account-card-menu="claude-work"]').click())
          yield* waitFor(page, '[data-account-card-menu-for="claude-work"]')
          yield* Effect.promise(() => page.locator('[data-account-card-menu-for="claude-work"] [data-menu-item="rename"]').click())
          yield* waitFor(page, '[data-rename="claude-work"]')
          yield* Effect.promise(() => page.locator('[data-rename="claude-work"]').fill('Claude Work Two'))
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          yield* seeText(page, '[data-account-card="claude-work"] [data-part="account-card-name"]', 'Claude Work Two')
          assert.strictEqual((yield* accountsNow).find(view => view.account.id === 'claude-work')?.account.displayName, 'Claude Work Two')

          // 5. Hide: the card goes, the line counts it, the toast says it stays on, the setting names it.
          yield* Effect.promise(() => page.locator('[data-account-card="claude-work"]').click({ button: 'right' }))
          yield* waitFor(page, '[data-account-card-menu-for="claude-work"]')
          yield* Effect.promise(() => page.locator('[data-account-card-menu-for="claude-work"] [data-menu-item="hide"]').click())
          yield* waitFor(page, '[data-account-card="claude-work"]', 'detached')
          yield* seeText(page, '[data-part="account-hidden-list"]', '1 hidden')
          yield* seeText(page, '#toast', 'Claude Work Two is hidden from this list. It stays on.')
          yield* seeVisible(page, '#toast-undo')
          assert.isFalse(
            yield* Effect.promise(() => page.locator('#toast').evaluate(element => element.matches(':popover-open'))),
            'a desktop toast stays in its corner',
          )
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.activeElement?.matches('[data-part="account-hidden-list"] button') === true, undefined, { timeout: 5_000 }),
          )
          yield* paths.shoot(page, 'card-menu/desktop-hidden.png')
          // Held while the CLI starts, so the toast stays for its Undo.
          yield* Effect.promise(() => page.locator('#toast').hover())
          const hiddenSetting = yield* readUsageHidden(home)
          assert.include(hiddenSetting.value, 'claude-work', 'the setting names the hidden account')
          assert.isTrue((yield* accountsNow).find(view => view.account.id === 'claude-work')?.account.enabled === true, 'the account stays on')

          // 6. Undo empties the setting and the card is back when the cards open again.
          yield* Effect.promise(() => page.locator('#toast-undo').click())
          yield* waitFor(page, '#toast', 'detached')
          yield* waitFor(page, '[data-part="account-cards"]', 'hidden')
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-work"]').click())
          yield* waitFor(page, '[data-account-card="claude-work"]', 'visible', 10_000)
          const clearedSetting = yield* readUsageHidden(home)
          assert.deepStrictEqual(clearedSetting.value, [], 'Undo empties the setting')

          // Hiding a second account while one is already hidden keeps the focus on the "2 hidden" line.
          yield* Effect.promise(() => page.locator('[data-account-card="claude-work"]').click({ button: 'right' }))
          yield* waitFor(page, '[data-account-card-menu-for="claude-work"]')
          yield* Effect.promise(() => page.locator('[data-account-card-menu-for="claude-work"] [data-menu-item="hide"]').click())
          yield* waitFor(page, '[data-account-card="claude-work"]', 'detached')
          yield* seeText(page, '[data-part="account-hidden-list"]', '1 hidden')
          yield* Effect.promise(() => page.locator('[data-account-card="claude-side"]').click({ button: 'right' }))
          yield* waitFor(page, '[data-account-card-menu-for="claude-side"]')
          yield* Effect.promise(() => page.locator('[data-account-card-menu-for="claude-side"] [data-menu-item="hide"]').click())
          yield* waitFor(page, '[data-account-card="claude-side"]', 'detached')
          yield* seeText(page, '[data-part="account-hidden-list"]', '2 hidden')
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.activeElement?.matches('[data-part="account-hidden-list"] button') === true, undefined, { timeout: 5_000 }),
          )
          assert.isTrue(
            yield* Effect.promise(() => page.evaluate(() => document.querySelector(':popover-open[role="tooltip"]') === null)),
            'no tooltip is open after a second Hide',
          )
          yield* Effect.promise(() => page.locator('[data-part="account-hidden-list"] button').first().click())
          yield* waitFor(page, '[data-part="account-show-all"]')
          yield* Effect.promise(() => page.locator('[data-part="account-show-all"]').click())
          yield* waitFor(page, '[data-part="account-hidden-list"]', 'detached', 10_000)
          yield* waitFor(page, '[data-account-card="claude-work"]')

          // 7. Remove asks first: cancelling keeps the account.
          yield* Effect.promise(() => page.locator('[data-account-card="claude-side"]').click({ button: 'right' }))
          yield* waitFor(page, '[data-account-card-menu-for="claude-side"]')
          yield* Effect.promise(() => page.locator('[data-account-card-menu-for="claude-side"] [data-menu-item="remove"]').click())
          yield* waitFor(page, '#page-dialog')
          yield* seeText(page, '#page-dialog', 'Remove Claude Side?')
          yield* Effect.promise(() => page.locator('#page-dialog-cancel').click())
          yield* waitFor(page, '#page-dialog', 'hidden')
          assert.isTrue(
            (yield* accountsNow).some(view => view.account.id === 'claude-side'),
            'a cancelled remove keeps the account',
          )
          // Picking Remove closes the cards so the question stands alone; the drag part opens them again.
          yield* waitFor(page, '[data-part="account-cards"]', 'hidden')
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-side"]').click())
          yield* waitFor(page, '[data-account-card="claude-side"]', 'visible', 10_000)
          // 8. Drag the first card by its grip over the second: the drop line shows, the cards change places, the
          // order becomes My order, and the next turn's account never moves.
          const nextBefore = yield* nextAccountOf(invoke, thread)
          const beforeDrag = yield* cardIds(page)
          assert.isAtLeast(beforeDrag.length, 2, 'at least two cards to reorder')
          const dragged = beforeDrag[0] ?? ''
          const over = beforeDrag[1] ?? ''
          assert.notStrictEqual(dragged, over)
          const stored = () => notreCli(home, ['config', 'get', 'web.statusChips', '--json'])
          const beforeTap = yield* stored()
          yield* Effect.promise(() => page.locator(`[data-account-grip="${dragged}"]`).click())
          yield* waitFor(page, '[data-account-card][data-dragging]', 'detached')
          yield* seeText(page, '[data-part="account-sort"]', 'Most left first')
          assert.strictEqual(yield* stored(), beforeTap, 'a grip click writes no manual order')
          assert.deepStrictEqual(yield* cardIds(page), beforeDrag)
          const gripBox = yield* boxOf(page, `[data-account-card="${dragged}"] [data-account-grip="${dragged}"]`)
          const overBox = yield* boxOf(page, `[data-account-card="${over}"]`)
          yield* Effect.promise(async () => {
            await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2)
            await page.mouse.down()
            await page.mouse.move(overBox.x + overBox.width / 2, overBox.y + overBox.height * 0.75, { steps: 8 })
          })
          yield* Effect.promise(() =>
            page.waitForFunction(id => document.querySelector(`[data-account-card="${id}"]`)?.hasAttribute('data-dragging') === true, dragged, {
              timeout: 5_000,
            }),
          )
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector('[data-account-card][data-drop-edge]') !== null, undefined, {
              timeout: 5_000,
            }),
          )
          const dropLine = yield* Effect.promise(() =>
            page.evaluate(() => {
              const card = document.querySelector('[data-account-card][data-drop-edge]')
              if (!(card instanceof HTMLElement)) return null
              const style = getComputedStyle(card, '::after')
              return {
                edge: card.getAttribute('data-drop-edge') ?? '',
                content: style.content,
                width: Number.parseFloat(style.width) || 0,
                height: Number.parseFloat(style.height) || 0,
                // The line's top edge in the card's padding box, from the resolved `top` (a `bottom` line has its top set by the layout).
                top: Number.parseFloat(style.top) || 0,
                cardWidth: card.clientWidth,
                cardHeight: card.clientHeight,
              }
            }),
          )
          assert.isNotNull(dropLine, 'the drag draws a drop line while over another card')
          assert.notStrictEqual(dropLine?.content, 'none', 'the drop line has content')
          assert.isAbove((dropLine?.width ?? 0) * (dropLine?.height ?? 0), 0, 'the drop line has a size')
          // One column (the 340 px popover): the line lies between the cards, full card width, 2 px high, at the block end
          // of the card it lands after (its top edge one pixel above the card's bottom edge) and the block start for `before`.
          if (dropLine !== null) {
            assert.isAbove(dropLine.width, dropLine.height, 'the one-column drop line is wider than it is high')
            assert.approximately(dropLine.width, dropLine.cardWidth, 1, 'the drop line spans the full width of the card')
            assert.approximately(dropLine.height, 2, 0.5, 'the drop line is 2 px high')
            assert.approximately(dropLine.top, dropLine.edge === 'after' ? dropLine.cardHeight - 1 : -1, 1, 'the drop line sits on the card’s block edge')
          }
          // The popover is 340 px wide (`popover` in status.ts: min(340px, 100vw − 16px)), under the 538 px at which two
          // cards stand side by side, so the cards stack one per row and the line lies above or below.
          const layout = yield* Effect.promise(() =>
            page.evaluate(() => {
              const grid = document.querySelector('[data-part="account-cards-grid"]')
              const cards = Array.from(document.querySelectorAll('[data-part="account-cards-grid"] [data-account-card]'))
              return { gridWidth: grid?.clientWidth ?? 0, rows: new Set(cards.map(c => Math.round(c.getBoundingClientRect().top))).size, cards: cards.length }
            }),
          )
          assert.isBelow(layout.gridWidth, 538, 'the popover is narrower than the two-column width')
          assert.strictEqual(layout.rows, layout.cards, 'the cards stack one per row in the popover')
          yield* Effect.promise(() => page.mouse.up())
          yield* Effect.promise(() =>
            page.waitForFunction(
              ([from, to]) => {
                const ids = Array.from(document.querySelectorAll('[data-part="account-cards-grid"] [data-account-card]')).map(
                  card => card.getAttribute('data-account-card') ?? '',
                )
                return ids[0] === to && ids[1] === from
              },
              [dragged, over],
              { timeout: 5_000 },
            ),
          )
          yield* seeText(page, '[data-part="account-sort"]', 'My order')
          yield* seeText(page, '[data-part="account-sort"]', 'Most left first')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="account-sort"]').getAttribute('aria-live')), 'polite')
          const prefs = yield* savedChips(home, `"order":["${over}","${dragged}"`)
          assert.include(prefs.replace(/\s+/gu, ''), `"order":${JSON.stringify([over, dragged, ...beforeDrag.slice(2)])}`)
          assert.include(prefs.replace(/\s+/gu, ''), '"sort":"mine"', 'the drag switches the stored order to My order')
          const nextAfter = yield* nextAccountOf(invoke, thread)
          assert.strictEqual(nextAfter, nextBefore, 'the drag does not change which account the next turn uses')
          const afterDrag = yield* cardIds(page)
          yield* Effect.promise(() => page.reload())
          yield* waitFor(page, `[data-account-chip="${dragged}"]`, 'visible', 20_000)
          yield* Effect.promise(() => page.locator(`[data-account-chip="${dragged}"]`).click())
          yield* waitFor(page, '[data-account-card]')
          assert.deepStrictEqual(yield* cardIds(page), afterDrag, 'the dragged order is still there after a reload')

          // 9. Escape during a drag: the drag ends, nothing is saved, and the popover stays open.
          const beforeEscape = yield* cardIds(page)
          const escapeId = beforeEscape[0] ?? ''
          const escapeOver = beforeEscape[1] ?? ''
          const escapeGrip = yield* boxOf(page, `[data-account-card="${escapeId}"] [data-account-grip="${escapeId}"]`)
          const escapeTarget = yield* boxOf(page, `[data-account-card="${escapeOver}"]`)
          yield* Effect.promise(async () => {
            await page.mouse.move(escapeGrip.x + escapeGrip.width / 2, escapeGrip.y + escapeGrip.height / 2)
            await page.mouse.down()
            await page.mouse.move(escapeTarget.x + escapeTarget.width / 2, escapeTarget.y + escapeTarget.height * 0.75, {
              steps: 8,
            })
          })
          yield* Effect.promise(() =>
            page.waitForFunction(id => document.querySelector(`[data-account-card="${id}"]`)?.hasAttribute('data-dragging') === true, escapeId, {
              timeout: 5_000,
            }),
          )
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector('[data-account-card][data-dragging]') === null, undefined, {
              timeout: 5_000,
            }),
          )
          assert.isTrue(yield* Effect.promise(() => page.locator('[data-part="account-cards"]').isVisible()), 'Escape during a drag leaves the popover open')
          yield* Effect.promise(() => page.mouse.up())
          yield* Effect.promise(() => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
          assert.deepStrictEqual(yield* cardIds(page), beforeEscape, 'a cancelled drag saves nothing')

          // 10. Alt+ArrowDown on a card's ⋯ button moves it, and the same button keeps the focus for a second press.
          const moving = beforeEscape[0] ?? ''
          const menuId = `account-card-menu-${moving}`
          yield* Effect.promise(() => page.locator(`[data-account-card-menu="${moving}"]`).focus())
          yield* Effect.promise(() => page.keyboard.press('Alt+ArrowDown'))
          yield* Effect.promise(() =>
            page.waitForFunction(
              id => {
                const ids = Array.from(document.querySelectorAll('[data-part="account-cards-grid"] [data-account-card]')).map(
                  card => card.getAttribute('data-account-card') ?? '',
                )
                return ids.indexOf(id) === 1
              },
              moving,
              { timeout: 5_000 },
            ),
          )
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => document.activeElement?.id ?? '')), menuId, 'the moved card button keeps focus')
          yield* Effect.promise(() => page.keyboard.press('Alt+ArrowDown'))
          yield* Effect.promise(() =>
            page.waitForFunction(
              id => {
                const ids = Array.from(document.querySelectorAll('[data-part="account-cards-grid"] [data-account-card]')).map(
                  card => card.getAttribute('data-account-card') ?? '',
                )
                return ids.indexOf(id) === 2
              },
              moving,
              { timeout: 5_000 },
            ),
          )
          assert.strictEqual(
            yield* Effect.promise(() => page.evaluate(() => document.activeElement?.id ?? '')),
            menuId,
            'the second Alt+ArrowDown keeps the same focus',
          )
          // The order is saved asynchronously; a later test saves its own preferences from the same page, so wait until this one has landed.
          const finalIds = yield* cardIds(page)
          yield* savedChips(home, `"order":["${finalIds[0]}","${finalIds[1]}"`)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev server, one browser page, the real CLI twice and the card menu at desktop size.
      120_000,
    )

    it.effect(
      'desktop: a card that can be dragged keeps its icon and name where a pinned card has them; its grip takes the icon’s place on hover',
      () =>
        Effect.gen(function* () {
          const { pageErrors, invoke } = yield* DevSession
          const thread = yield* ensureAccounts
          // claude-side is pinned: no other card may change places with it, so it draws no grip; the other two can.
          const unpinned = { order: [], pinned: [], hidden: [], shortNames: true }
          yield* invoke('config.set', { key: 'web.statusChips', value: { order: [], pinned: ['claude-side'], hidden: [], shortNames: true } })
          yield* Effect.addFinalizer(() => invoke('config.set', { key: 'web.statusChips', value: unpinned }).pipe(Effect.ignore))
          const page = yield* openOnThread(desktop, thread)
          yield* waitFor(page, '[data-account-chip="claude-work"]', 'visible', 20_000)
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-work"]').click({ timeout: 20_000 }))
          yield* waitFor(page, '[data-part="account-cards"]')
          yield* waitFor(page, '[data-account-card="claude-work"]')
          // The pinned card is measured only once it is drawn without a grip: wait for that state, not for a card to exist.
          yield* Effect.promise(() =>
            page
              .waitForFunction(
                () => {
                  const pinnedCard = document.querySelector('[data-account-card="claude-side"]')
                  return pinnedCard !== null && pinnedCard.querySelector('[data-account-grip]') === null
                },
                undefined,
                { timeout: 10_000 },
              )
              .catch(async error => {
                // What the page shows instead, so a red names the product's state.
                const shown = await page.evaluate(() => ({
                  cards: Array.from(document.querySelectorAll('[data-part="account-cards-grid"] [data-account-card]')).map(card => ({
                    id: card.getAttribute('data-account-card'),
                    grip: card.querySelector('[data-account-grip]') !== null,
                    movable: card.hasAttribute('data-movable'),
                  })),
                  chips: Array.from(document.querySelectorAll('[data-account-chip]')).map(chip => chip.getAttribute('data-account-chip')),
                }))
                // The failure names the value the server holds for the chip preferences, so a red says what was stored.
                const stored = await Effect.runPromise(invoke('config.get', { key: 'web.statusChips' }).pipe(Effect.orElseSucceed(() => 'unreadable')))
                throw new Error(`the pinned card is never drawn without a grip: ${JSON.stringify({ shown, stored })} (${String(error)})`)
              }),
          )

          // At rest: every card's icon and name stand at one x, every head is as tall as the others, and a card with a
          // grip draws no room for it (the grip sits over the icon's place, invisible until hover or focus).
          const atRest = yield* cardGeometry(page)
          const pinned = atRest.filter(card => !card.hasGrip)
          const movable = atRest.filter(card => card.hasGrip)
          assert.isAtLeast(pinned.length, 1, 'a pinned card to compare with')
          assert.isAtLeast(movable.length, 1, 'a card that can be dragged to compare with')
          const reference = pinned[0] ?? { markX: 0, nameX: 0, headHeight: 0 }
          for (const card of atRest) {
            assert.approximately(card.markX, reference.markX, 0.5, `${card.id} icon stands where the pinned icon does, at rest`)
            assert.approximately(card.nameX, reference.nameX, 0.5, `${card.id} name stands where the pinned name does, at rest`)
            assert.approximately(card.headHeight, reference.headHeight, 0.5, `${card.id} head is as tall as the pinned head`)
            if (card.hasGrip) assert.strictEqual(card.gripOpacity, '0', `${card.id} grip is invisible at rest`)
          }

          // On hover the movable card's grip takes the icon's place: the icon fades, nothing moves.
          const hovered = movable[0]?.id ?? ''
          yield* Effect.promise(() => page.locator(`[data-account-card="${hovered}"]`).hover())
          yield* Effect.promise(() =>
            page.waitForFunction(
              id => {
                const grip = document.querySelector(`[data-account-card="${id}"] [data-account-grip="${id}"]`)
                return grip !== null && getComputedStyle(grip).opacity === '1'
              },
              hovered,
              { timeout: 5_000 },
            ),
          )
          const hovering = (yield* cardGeometry(page)).find(card => card.id === hovered)
          assert.isDefined(hovering, 'the hovered card is drawn')
          assert.approximately(hovering?.markX ?? -1, reference.markX, 0.5, 'the icon does not move on hover')
          assert.approximately(hovering?.nameX ?? -1, reference.nameX, 0.5, 'the name does not move on hover')
          assert.approximately(hovering?.gripX ?? -1, reference.markX, 0.5, 'the grip takes the icon’s place on hover')
          assert.strictEqual(hovering?.markOpacity, '0', 'the icon fades on hover')
          assert.strictEqual(hovering?.gripOpacity, '1', 'the grip shows on hover')
          // The press lands on the grip, not on the icon the grip covers.
          const topOnGrip = yield* Effect.promise(() =>
            page.locator(`[data-account-card="${hovered}"] [data-account-grip]`).evaluate(grip => {
              const box = grip.getBoundingClientRect()
              const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)

              return top?.closest('[data-account-grip]') === grip
            }),
          )
          assert.isTrue(topOnGrip, 'the grip is the element a press lands on while hovered')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev server, one browser page and the cards of the usage popover at desktop size.
      120_000,
    )

    it.effect(
      'phone: the card’s ⋯ is a 44 px target, a long press opens the menu, and Hide’s toast stays above the cards',
      () =>
        Effect.gen(function* () {
          const { home, paths, pageErrors } = yield* DevSession
          const thread = yield* ensureAccounts
          const page = yield* openOnThread(phone, thread)
          yield* waitFor(page, '#phone-nav-search')
          yield* Effect.promise(() => page.locator('#phone-nav-search').first().click({ timeout: 15_000 }))
          yield* waitFor(page, '#search-screen')
          yield* waitFor(page, '[data-account-chip="claude-side"]', 'visible', 20_000)
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-side"]').tap())
          yield* waitFor(page, '[data-account-card="claude-side"]')
          yield* waitFor(page, '[data-part="account-cards"]')

          // Before the long press: a finger on the name is not a press on the grip (the grip's touch area stays on its own room).
          const onName = yield* Effect.promise(() =>
            page.locator('[data-account-card="claude-side"] [data-part="account-card-name"]').evaluate(name => {
              const box = name.getBoundingClientRect()
              const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)

              return top?.closest('[data-account-grip]') ?? null
            }),
          )
          assert.isNull(onName, 'a press on the name is not a press on the grip')

          // 1. The ⋯ is visible without hover and is a 44 px target.
          const target = yield* Effect.promise(() =>
            page.locator('[data-account-card-menu="claude-side"]').evaluate(element => {
              const style = getComputedStyle(element)
              const box = element.getBoundingClientRect()

              return { opacity: style.opacity, width: box.width, height: box.height }
            }),
          )
          assert.strictEqual(target.opacity, '1', '⋯ is shown without hover on a phone')
          assert.isAtLeast(target.width, 44, '⋯ is 44 px wide')
          assert.isAtLeast(target.height, 44, '⋯ is 44 px tall')
          yield* paths.shoot(page, 'card-menu/phone-cards.png')

          // 2. A long press opens the menu; every row is 44 px high and the menu fits in 390 px.
          yield* longPress(page, '[data-account-card="claude-side"]')
          const rows = yield* Effect.promise(() =>
            page
              .locator('[data-account-card-menu-for="claude-side"] [data-menu-item]')
              .evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height)),
          )
          assert.isAtLeast(rows.length, 7, 'every entry of the account menu is drawn')
          for (const height of rows) assert.isAtLeast(height, 44, `a menu row is 44 px high (${height} px)`)
          const menuBox = yield* boxOf(page, '[data-account-card-menu-for="claude-side"]')
          assert.isAtLeast(menuBox.x, 0, 'the menu fits the phone width')
          assert.isAtMost(menuBox.x + menuBox.width, phone.width, 'the menu fits the phone width')
          yield* paths.shoot(page, 'card-menu/phone-menu.png')

          // 3. Hide: the toast draws above the cards with its Undo, the focus stays in the cards, and Undo brings it back.
          yield* Effect.promise(() => page.locator('[data-account-card-menu-for="claude-side"] [data-menu-item="hide"]').tap())
          yield* waitFor(page, '[data-account-card="claude-side"]', 'detached')
          yield* seeText(page, '#toast', 'Claude Side is hidden from this list. It stays on.')
          yield* seeVisible(page, '#toast-undo')
          assert.isTrue(
            yield* Effect.promise(() => page.locator('#toast').evaluate(element => element.matches(':popover-open'))),
            'the toast draws above the cards on a phone',
          )
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.activeElement?.matches('[data-part="account-hidden-list"] button') === true, undefined, { timeout: 5_000 }),
          )
          assert.isTrue(
            yield* Effect.promise(() => page.evaluate(() => document.querySelector(':popover-open[role="tooltip"]') === null)),
            'no tooltip stays open after Hide',
          )
          yield* paths.shoot(page, 'card-menu/phone-hidden.png')
          yield* Effect.promise(() => page.locator('#toast-undo').tap())
          yield* waitFor(page, '#toast', 'detached')
          yield* waitFor(page, '[data-part="account-cards"]', 'hidden')
          if (!(yield* Effect.promise(() => page.locator('[data-account-chip="claude-side"]').isVisible())))
            yield* Effect.promise(() => page.locator('#phone-nav-search').first().click({ timeout: 15_000 }))
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-side"]').tap())
          yield* waitFor(page, '[data-account-card="claude-side"]', 'visible', 10_000)
          assert.deepStrictEqual((yield* readUsageHidden(home)).value, [], 'Undo empties the setting')

          // Hiding a second account while one is already hidden keeps the focus on the "2 hidden" line.
          yield* Effect.promise(() => page.locator('[data-account-card-menu="claude-side"]').tap())
          yield* waitFor(page, '[data-account-card-menu-for="claude-side"]')
          yield* Effect.promise(() => page.locator('[data-account-card-menu-for="claude-side"] [data-menu-item="hide"]').tap())
          yield* waitFor(page, '[data-account-card="claude-side"]', 'detached')
          yield* seeText(page, '[data-part="account-hidden-list"]', '1 hidden')
          yield* Effect.promise(() => page.locator('[data-account-card-menu="claude-work"]').tap())
          yield* waitFor(page, '[data-account-card-menu-for="claude-work"]')
          yield* Effect.promise(() => page.locator('[data-account-card-menu-for="claude-work"] [data-menu-item="hide"]').tap())
          yield* waitFor(page, '[data-account-card="claude-work"]', 'detached')
          yield* seeText(page, '[data-part="account-hidden-list"]', '2 hidden')
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.activeElement?.matches('[data-part="account-hidden-list"] button') === true, undefined, { timeout: 5_000 }),
          )
          assert.isTrue(
            yield* Effect.promise(() => page.evaluate(() => document.querySelector(':popover-open[role="tooltip"]') === null)),
            'no tooltip is open after a second Hide',
          )
          yield* Effect.promise(() => page.locator('[data-part="account-hidden-list"] button').first().tap())
          yield* waitFor(page, '[data-part="account-show-all"]')
          yield* Effect.promise(() => page.locator('[data-part="account-show-all"]').tap())
          yield* waitFor(page, '[data-part="account-hidden-list"]', 'detached', 10_000)
          yield* waitFor(page, '[data-account-card="claude-side"]', 'visible', 10_000)

          // A touch held on the grip carries the card with no menu; a hold elsewhere on the card opened its menu above.
          const touchIds = yield* cardIds(page)
          assert.isAtLeast(touchIds.length, 2, 'at least two cards to reorder by touch')
          const touchFrom = touchIds[0] ?? ''
          const touchTo = touchIds[1] ?? ''
          const touchGrip = yield* boxOf(page, `[data-account-card="${touchFrom}"] [data-account-grip="${touchFrom}"]`)
          const touchTarget = yield* boxOf(page, `[data-account-card="${touchTo}"]`)
          const start = { x: touchGrip.x + touchGrip.width / 2, y: touchGrip.y + touchGrip.height / 2 }
          const finish = { x: touchTarget.x + touchTarget.width / 2, y: touchTarget.y + touchTarget.height * 0.75 }
          yield* Effect.promise(() =>
            page.evaluate(() => {
              document.body.dataset['contextMenuSeen'] = '0'
              document.addEventListener(
                'contextmenu',
                () => {
                  document.body.dataset['contextMenuSeen'] = '1'
                },
                { capture: true },
              )
            }),
          )
          const cdp = yield* Effect.acquireRelease(
            Effect.promise(() => page.context().newCDPSession(page)),
            session => Effect.promise(() => session.detach()),
          )
          yield* Effect.promise(() => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] }))
          yield* Effect.promise(() =>
            page.waitForFunction(id => document.querySelector(`[data-account-card="${id}"]`)?.hasAttribute('data-dragging') === true, touchFrom, {
              timeout: 5_000,
            }),
          )
          // Holding still on the grip lets the browser's long press run: it must carry the card, never open a menu.
          yield* Effect.promise(() => page.waitForFunction(() => document.body.dataset['contextMenuSeen'] === '1', undefined, { timeout: 5_000 }))
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-account-card-menu-for]:visible').count()),
            0,
            'a hold on the grip opens no card menu',
          )
          for (let step = 1; step <= 6; step += 1) {
            const at = {
              x: start.x + ((finish.x - start.x) * step) / 6,
              y: start.y + ((finish.y - start.y) * step) / 6,
            }
            yield* Effect.promise(() => cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [at] }))
          }
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector('[data-account-card][data-drop-edge]') !== null, undefined, {
              timeout: 5_000,
            }),
          )
          yield* Effect.promise(() => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }))
          yield* Effect.promise(() =>
            page.waitForFunction(
              ([from, to]) => {
                const ids = Array.from(document.querySelectorAll('[data-part="account-cards-grid"] [data-account-card]')).map(
                  card => card.getAttribute('data-account-card') ?? '',
                )
                return ids[0] === to && ids[1] === from
              },
              [touchFrom, touchTo],
              { timeout: 5_000 },
            ),
          )
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-account-card-menu-for]:visible').count()),
            0,
            'the grip drag opens no card menu after the drop',
          )
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev server, one page of a real browser with a held finger and the card menu at phone size.
      120_000,
    )
  })
})
