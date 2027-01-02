import type { Locator, Page } from '@playwright/test'
import { Effect } from 'effect'
import { attachedWithin, seeAttached, visibleWithin, waitStep } from './see.ts'
import { isPhone, type Viewport } from './viewports.ts'

/**
 * Reloads a page the dev server built so it talks to another server (a `notre serve`): only the transport's meta tag
 * changes, so the app under test is the real one. Open the page with `openAt(…, { serviceWorkers: 'block' })`: a
 * worker answers navigations before a Playwright route (playwright#1090).
 */
export const pointAtServer = Effect.fn('page server point')(function* (page: Page, wsUrl: string) {
  const devUrl = page.url()
  yield* Effect.promise(async () => {
    await page.route('**/*', async route => {
      if (route.request().resourceType() !== 'document') return route.continue()
      const response = await route.fetch()
      const body = (await response.text()).replace(/(<meta name="notrecode-ws" content=")[^"]*(")/u, `$1${wsUrl}$2`)
      await route.fulfill({ response, body })
    })
    await page.goto('about:blank')
    await page.goto(devUrl)
  })
  // The wide layout shows the connection dot; a phone hides it until its drawer opens, so wait on presence.
  yield* seeAttached(page, '#connection[data-status="connected"]')
  const served = yield* Effect.promise(() => page.locator('meta[name="notrecode-ws"]').getAttribute('content'))
  if (served !== wsUrl) return yield* Effect.die(new Error(`the page talks to ${String(served)}, not this notre serve at ${wsUrl}`))
})

/**
 * Folds the context column on this device, then reloads so the shell reads it: the state lives in this browser
 * (`notrecode.context-column`, `plugins/docklayout`'s device store), so a page whose first paint raced a card's read
 * would otherwise put the header's items either side of the column depending on the host's load. A test of the header's
 * own bar draws it the way a device with the column folded does, instead of reading whatever a restore left.
 */
export const foldContextColumn = Effect.fn('page context column fold')(function* (page: Page) {
  yield* Effect.promise(() =>
    page.evaluate(() => globalThis.localStorage.setItem('notrecode.context-column', JSON.stringify({ open: false, cards: {}, width: null }))),
  )
  yield* Effect.promise(() => page.reload({ waitUntil: 'domcontentloaded' }))
  // The shell marks a page whose plugins answered and whose layout is saved: the state this reload restored is read.
  yield* seeAttached(page, '[data-wb-root][data-wb-saved="true"]')
})

/** Quarter seconds `openStatus` gives the open bands: 30 s. */
const openStatusTries = 120

/**
 * Shows the bands folded into the thread's one line (goal, automations, queue…) with the composer's Status button, the
 * way a person does; a panel that shows them already is left alone. `within` names the panel when the page has several.
 * A page just opened by a link draws its last layout, then the stored one, whose panel starts folded, so a press that went
 * to the first panel is made again on the second. `shows` is what the open bands must show.
 */
export const openStatus = Effect.fn('page thread status open')(function* (page: Page, within = '', shows = '') {
  // A page starts on a panel of its own and swaps in the saved layout's: a press before that opens a panel that goes away.
  yield* seeAttached(page, '#thread-view [data-wb-root][data-wb-restored]')
  const button = page.locator(`${within} [data-ui-item="core:status"] button`.trim()).first()
  yield* waitStep({ page, step: 'open Status', locator: button, state: 'attached' })
  yield* Effect.promise(async () => {
    if ((await button.getAttribute('aria-expanded')) === 'true') return
    // A phone's row has no room for it while a turn runs: it is an entry of the composer's ⋯ then.
    if (await button.isVisible()) return button.click()
    await page.locator(`${within} [data-ui-item="core:more"] button`.trim()).first().click()
    // The turn may end meanwhile: Status is then back in the row, and not in the menu.
    const entry = page.getByRole('menuitem', { name: 'Status', exact: true })
    await entry.or(button).filter({ visible: true }).first().waitFor()
    if (await entry.isVisible()) return entry.click()
    await page.keyboard.press('Escape')
  })
  const press = `${within} [data-ui-item="core:status"] button`.trim()
  const wanted = `${within} ${shows === '' ? '[data-part="thread-status"][data-open]' : shows}`.trim()
  // The page answers what is drawn, so a page without layout can answer it too; a panel swapped in meanwhile is pressed.
  const drawn = page.locator(wanted).first()
  for (let left = openStatusTries; left > 1; left--) {
    if (yield* visibleWithin(drawn, 250)) return
    yield* Effect.promise(() =>
      page.evaluate(selector => {
        const status = document.querySelector<HTMLButtonElement>(selector)
        if (status?.getAttribute('aria-expanded') === 'false') status.click()
      }, press),
    )
  }
  yield* waitStep({ page, step: `Status shows ${wanted}`, locator: drawn, timeout: 250 })
})

/** Opens Status and, in it, the queue's row, which stands folded to its first message until a person opens it. */
export const openQueue = Effect.fn('page thread queue open')(function* (page: Page, within = '') {
  const header = `${within} [data-part="queue-header"]`.trim()
  yield* openStatus(page, within, header)
  yield* Effect.promise(async () => {
    if ((await page.locator(header).getAttribute('aria-expanded')) === 'false') await page.locator(header).click()
  })
  yield* seeAttached(page, `${header}[aria-expanded="true"]`)
})

/** Closes a phone's Status sheet by its own button: the sheet lies over the composer and the end of the messages. */
export const closeStatus = Effect.fn('page thread status close')(function* (page: Page, within = '') {
  const open = `${within} [data-part="thread-status"][data-open]`.trim()
  yield* Effect.promise(() => page.locator(`${open} [aria-label="Close Status"]`).click())
  yield* waitStep({ page, step: 'Status closes', locator: page.locator(open), state: 'detached' })
})

/** Fills a field once it is drawn; a field that never comes fails naming it, with the page's state. */
export const fill = (page: Page, selector: string, value: string) =>
  waitStep({ page, step: `fill ${selector}`, locator: page.locator(selector) }).pipe(Effect.andThen(Effect.promise(() => page.fill(selector, value))))

/**
 * The composer's draft, as the page's draft readers see it: the editor's `value` (`composer-editor.ts`), each reference
 * as its token. A contenteditable field has no `inputValue`.
 */
export const composerValue = (locator: Locator): Promise<string> => locator.evaluate(node => ('value' in node ? String(node.value) : ''))

export const click = (page: Page, role: 'button' | 'tab', name: string) => Effect.promise(() => page.getByRole(role, { name, exact: true }).click())

export const press = (page: Page, selector: string, key: string) => Effect.promise(() => page.press(selector, key))

/** A key pressed at the page level, where the shell answers shortcuts. */
export const pressKey = (page: Page, key: string) => Effect.promise(() => page.keyboard.press(key))

/** The layout's main-area groups: each side dock is a group too, with its own menu, body and a rail of tabs. */
export const centerGroup = '[data-wb-center] [data-wb-group]'

/**
 * Picks an entry of the thread list's View or Display menu, as a person does: `filter:archived`, `sort:title`, `group:project`,
 * `project:<path>`, `display:dense` or `select`. Sort, Group and Project are submenus, opened first from their row. An
 * order, a grouping or a display switch keeps the menu open, so it is closed after (Escape closes one level at a time).
 */
export const listOption = (page: Page, value: string) =>
  Effect.promise(async () => {
    // Select threads is a head button of its own, not a menu row.
    if (value === 'select') return page.locator('#thread-select-start').click()
    const kind = value.slice(0, value.indexOf(':'))
    // The order, the grouping and the switches are Display's; what is shown is the View menu's.
    const display = kind === 'sort' || kind === 'group' || kind === 'display'
    const menu = display ? '#thread-display-menu' : '#thread-filters-menu'
    await page.locator(display ? '#thread-display' : '#thread-filters').click()
    if (kind === 'sort' || kind === 'group' || kind === 'project') await page.locator(`[data-list-option="view:${kind}"]`).click()
    if (kind === 'filter' && ['idle', 'done', 'settled', 'archived'].includes(value.slice('filter:'.length)))
      await page.locator('[data-list-option="view:states"]').click()
    await page.locator(`[data-list-option="${value}"]`).click()
    // The pointer leaves first: resting on a submenu's row would open that submenu again once Escape closed it.
    await page.mouse.move(0, 0)
    // One Escape a level, each after the level before it is gone and no longer has the focus: a submenu that still closes
    // keeps the focus for a moment and swallows the key.
    const levels = page.locator(`${menu}[data-open], ${menu} [data-menu-popup][data-open]`)
    for (let open = await levels.count(); open > 0; open--) {
      await page.keyboard.press('Escape')
      await levels.nth(open - 1).waitFor({ state: 'hidden', timeout: 5_000 })
      await page.locator('[data-menu-popup]:not([data-open]):focus, [data-menu-popup]:not([data-open]) :focus').waitFor({ state: 'detached', timeout: 5_000 })
    }
    await page.locator(menu).waitFor({ state: 'hidden', timeout: 5_000 })
  })

/** Picks `value` in the SelectField whose trigger is `#id`, as a person does: open it, click the option, see it close. */
export const pickOption = (page: Page, id: string, value: string): Effect.Effect<void> =>
  Effect.promise(async () => {
    await page.locator(`#${id}`).click()
    const option = page.locator(`[data-select-option="${id}"][data-value="${value}"]`)
    await option.click()
    await option.waitFor({ state: 'hidden', timeout: 5_000 })
  })

/** A panel's exact title, as a locator's text filter: the sheet's rows match whole titles, not substrings. */
const title = (name: string): RegExp => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u')

/**
 * A phone's panel by its title: Threads is the bottom bar's own; any other is a tile of the Search screen the bar's Search
 * opens (a pinned view or a view to open) or a row of its open pages, which puts the screen away.
 */
export const openPhonePanel = (page: Page, viewport: Viewport, name: string) =>
  isPhone(viewport)
    ? Effect.promise(async () => {
        // The bar steps aside while a field in the thread has the caret (the keyboard is up): put it down first, as a
        // tap outside the field does.
        await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
        if (name === 'Threads') return page.locator('#phone-nav-threads').click()
        if ((await page.locator('#search-screen').count()) === 0) await page.locator('#phone-nav-search').click()
        const openRow = page.locator('#search-screen [data-wb-tab-list-item]', { hasText: title(name) })
        const fold = page.locator('#search-screen [data-wb-open-fold]:not([open]) > summary')
        if ((await openRow.count()) > 0 && (await fold.count()) > 0) await fold.click()
        await page
          .locator('#search-screen :is([data-wb-tab-list-item], [data-wb-tile])', { hasText: title(name) })
          .first()
          .click()
      })
    : Effect.void

/** The thread list: a phone shows it from its bottom bar's Threads; a wide screen docks it on the left already. */
export const openThreads = (page: Page, viewport: Viewport) => openPhonePanel(page, viewport, 'Threads')
/** The app's controls (Board, Settings, theme): the App group of a phone's Search screen, a wide screen's rail foot (nothing to open). */
export const openMenu = (page: Page, viewport: Viewport) =>
  isPhone(viewport)
    ? Effect.promise(async () => {
        // The bottom bar steps aside while a thread field holds the caret (the software keyboard's room): a person taps
        // away from the draft first, so the bar comes back.
        const caret = page.locator('#thread-view :focus')
        if ((await caret.count()) > 0) await caret.first().blur()
        if ((await page.locator('#search-screen').count()) === 0) await page.locator('#phone-nav-search').click()
        await page.locator('#search-screen [data-wb-tile-group="app"]').scrollIntoViewIfNeeded()
      })
    : Effect.void

/** How a page without a screen holds a finger on an element (`live/session.ts`); a browser's page takes a real touch. */
export const touchHolds = new WeakMap<Page, (element: Element) => () => void>()

/**
 * Opens a thread row's menu as a person does on this viewport: its `⋯` on a wide page (hovered first), a finger held on the row on a phone
 * (the row draws no `⋯` there; the shell's `row-press.ts` asks the row for its menu after 500 ms).
 */
export const openRowMenu = (page: Page, row: Locator) =>
  Effect.promise(async () => {
    // A wide page shows the row's `⋯` over its logo and age once a mouse is over the row.
    if ((page.viewportSize()?.width ?? 1280) >= 768) {
      await row.hover()
      return row.locator('[data-row-actions]').click()
    }
    const title = row.locator('[data-part="row-title"]').first()
    const hold = touchHolds.get(page)
    if (hold !== undefined) {
      const lift = await title.evaluate(hold)
      await page.locator('#thread-row-menu [data-row-menu-item]').first().waitFor({ state: 'visible', timeout: 5_000 })
      return lift()
    }
    // A row can be drawn again as the list settles: its title is measured once it is on screen.
    await title.waitFor({ state: 'visible', timeout: 5_000 })
    // A list that still slides in or draws itself again gives no box, or one the finger misses: it stands still first.
    await title.scrollIntoViewIfNeeded()
    const box = await title.boundingBox()
    if (box === null) throw new Error('the row has no title on screen to hold')
    const point = { x: box.x + Math.min(24, box.width / 2), y: box.y + box.height / 2 }
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await page.locator('#thread-row-menu [data-row-menu-item]').first().waitFor({ state: 'visible', timeout: 5_000 })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await cdp.detach()
    // The menu settles where it opens before a tap lands on it: its entrance runs to its end.
    await page.waitForFunction(
      () => (document.querySelector('#thread-row-menu')?.getAnimations({ subtree: true }) ?? []).every(animation => animation.playState === 'finished'),
      null,
      { timeout: 5_000 },
    )
  })

/**
 * The Settings dialog, from the app's controls. The strip those controls live in re-renders as the plugin list and the
 * install prompt arrive (`Board`, `Install`, `Notifications`, `Pair WebMCP` appear and push `Settings` sideways), so a
 * click meant for `Settings` can land on the control next door and open nothing. The control itself says whether the
 * press reached the shell: `aria-busy` while the dialog's code loads on its first open, `aria-expanded` once it is open.
 * Only a press the control never saw is repeated; a reached one waits for the dialog, however long its code takes.
 */
export const openSettings = Effect.fn('settings open')(function* (page: Page, viewport: Viewport) {
  // The session asks for the dialog (`NOTRECODE_WEB_SETTINGS_OPENS_IN=overlay`); a press before the page read it opens a tab.
  yield* waitStep({ page, step: 'Settings opens as a dialog', locator: page.locator('#open-settings[data-opens-in="overlay"]').first(), state: 'attached' })
  const pressed = page.locator('#open-settings[aria-busy="true"], #open-settings[aria-expanded="true"]').first()
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // A press that missed may have closed the phone's menu: open it again, never toggle it shut.
    if (isPhone(viewport) && (yield* Effect.promise(() => page.locator('#open-settings:visible').count())) === 0) yield* openMenu(page, viewport)
    yield* Effect.promise(() =>
      page
        .locator('#open-settings:visible')
        .click({ timeout: 5_000 })
        .catch(() => undefined),
    )
    if (yield* attachedWithin(pressed, 5_000)) break
  }
  yield* waitStep({ page, step: 'the Settings dialog draws', locator: page.getByRole('dialog') })
})

/** Every folded group of a phone's section list opened; a wide list has none. */
export const unfoldSettings = async (page: Page) => {
  const folded = page.locator('[data-settings-group-toggle][aria-expanded="false"]')
  while ((await folded.count()) > 0) await folded.first().click()
}

/** The groups opened until `row` is drawn: the list grows as each plugin's section arrives, in a group of its own at times. */
export const unfoldSettingsTo = async (page: Page, row: ReturnType<Page['locator']>) => {
  const end = performance.now() + 30_000
  const folded = page.locator('[data-settings-group-toggle][aria-expanded="false"]:visible').first()
  while (!(await row.isVisible())) {
    const timeout = Math.max(1, end - performance.now())
    await row.filter({ visible: true }).or(folded).first().waitFor({ state: 'visible', timeout })
    if (!(await row.isVisible())) await folded.click({ timeout })
  }
}

/** A Settings section, scoped to the dialog: `Usage` and `Traces` also name the rail's tabs behind it. */
export const settingsTab = (page: Page, name: string) =>
  Effect.promise(async () => {
    const dialog = page.getByRole('dialog')
    // A phone shows the list and the section one at a time: Back returns to the list before the next section is chosen.
    // The pushed state says so, not a glance at Back: a section on the shared panel page (ed2b57d75) redraws its Back
    // row as it loads, and a glance in that moment skipped it and waited on a list row behind the section.
    if ((await dialog.locator('#settings-sections-island[data-pushed="true"]').count()) > 0) await dialog.locator('#settings-section-back').click()
    // The list grows as each plugin island and plugin section arrives: click once the row is drawn, not before.
    const row = dialog.getByRole('tab', { name, exact: true })
    await unfoldSettingsTo(page, row)
    await row.waitFor({ state: 'visible', timeout: 30_000 })
    await row.click()
  })
