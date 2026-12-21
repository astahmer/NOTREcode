import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { fill, notreCli, openSession, platform, pressKey, seeAttached, seeGone, type Viewport, waitStep } from '@notrecode/web-plugin/testing'

/**
 * Inspect (plugins/inspect) on the real page, shaped like the devtools' picker: with inspect mode on, hovering the
 * inbox's Notifications button outlines it with an `inbox · shell.rail-foot` infobar; a click pins it in the Inspect
 * panel, a tab of the right dock that pushes the page aside like docked DevTools (breadcrumbs, the page's slot tree
 * without the shell-only regions until "Show shell regions", Plugin / Contribution / Data / Settings layer / Actions),
 * arrow keys move through the tree and Escape ends the mode. Alt+click pins with the mode off and retargets the tab; Hide
 * offers Undo; Disable goes through the Plugins page and its Undo. A phone (same installation) shows the tab on a tap.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const folder = 'inspect'

const panel = '[data-part="inspect-panel"]'
const popover = '[data-part="inspect-popover"]'
const selectedNode = `${panel} [role="treeitem"][aria-selected="true"]`

const attribute = (page: Page, selector: string, name: string) => Effect.promise(() => page.locator(selector).getAttribute(name))

/** Marks the first plugin item the phone draws in view (`data-test-tap`) for a finger to tap. */
const pluginItemCenter = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const target = [...document.querySelectorAll('[data-ui-item]')]
        .filter(item => !(item.getAttribute('data-ui-item') ?? '').startsWith('core:') && item.getAttribute('data-ui-item') !== 'inspect.panel')
        .flatMap(item => [...item.querySelectorAll('*')].filter(element => element.closest('[data-ui-item]') === item))
        .find(element => {
          const box = element.getBoundingClientRect()
          if (box.width === 0 || box.height === 0 || box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth) return false
          return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
        })
      if (target === undefined) return null
      target.setAttribute('data-test-tap', '')
      return { itemId: target.closest('[data-ui-item]')?.getAttribute('data-ui-item') ?? null }
    }),
  )

/** How far the other panel groups reach past the Inspect panel's left edge: 0 when the dock pushed it aside, as docked DevTools do. */
const overlapWithPanel = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const inspect = document.querySelector('[data-part="inspect-panel"]')
      if (inspect === null) return null
      const docked = inspect.getBoundingClientRect()
      const others = [...document.querySelectorAll('[id^="wb-panel-"]')].filter(group => !group.contains(inspect))
      return Math.max(0, ...others.map(group => Math.round(group.getBoundingClientRect().right - docked.left)))
    }),
  )

const inspectUi = (page: Page, label: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    yield* fill(page, '#palette-input', label)
    yield* pressKey(page, 'Enter')
  })

const paletteKey = process.platform === 'darwin' ? 'Meta+k' : 'Control+k'

/**
 * Opens the command palette, types a query and presses the row whose value it names. Enabling a plugin redraws the shell
 * live, and a redraw landing on these keystrokes swallows the shortcut or swaps the open palette away (the field detaches
 * under the next fill), which is how this case failed 3 runs in 10. The wait is the field keeping the text before the row
 * is pressed, retried instead of a fixed pause; the assertions after it are unchanged.
 */
const paletteRun = (options: { readonly page: Page; readonly text: string; readonly value: string }) =>
  Effect.gen(function* () {
    const field = options.page.locator('#palette-input')
    const row = options.page.locator(`#palette-list [data-value="${options.value}"]`).first()
    for (let attempt = 0; attempt < 6; attempt++) {
      const done = yield* Effect.promise(async () => {
        try {
          if (!(await field.isVisible())) await options.page.keyboard.press(paletteKey)
          await field.waitFor({ state: 'visible', timeout: 8_000 })
          await field.fill(options.text)
          if ((await field.inputValue()) !== options.text) return false
          await row.waitFor({ state: 'visible', timeout: 8_000 })
          await row.click()
          return true
        } catch {
          return false
        }
      })
      if (done) return
      // A palette left open on the query stays: the next attempt types into it again rather than pressing the toggle.
      yield* Effect.promise(() =>
        field.waitFor({ state: 'detached', timeout: 2_000 }).then(
          () => undefined,
          () => undefined,
        ),
      )
    }
    yield* waitStep({ page: options.page, step: `the ${options.value} row`, locator: row })
  })

describe('inspect', () => {
  it.live(
    'outlines the hovered item, pins it in the docked panel, walks the slot tree by key, acts with Undo, and opens a bottom sheet on a phone',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const session = yield* openSession('[]', { env: { NOTRECODE_WEB_ENABLE: 'inspect' }, artifacts: new URL('../artifacts', import.meta.url).pathname })
        yield* fs.makeDirectory(path.join(session.paths.artifacts, folder), { recursive: true })
        const shoot = (page: Page, name: string) => session.paths.shoot(page, `${folder}/${name}.png`)

        const page = yield* session.open(desktop)
        yield* seeAttached(page, '[data-inspect="off"]')
        yield* waitStep({ page, step: 'the Notifications button', locator: page.locator('#open-notifications'), state: 'visible' })

        // Hover: outline + infobar while the mode is on.
        yield* inspectUi(page, 'Inspect UI')
        yield* seeAttached(page, '[data-inspect-picking="mode"]')
        yield* Effect.promise(() => page.hover('#open-notifications'))
        yield* seeAttached(page, '[data-part="inspect-hover"]')
        yield* waitStep({
          page,
          step: 'the infobar names inbox',
          locator: page.locator('[data-part="inspect-infobar"]', { hasText: 'inbox' }),
          state: 'visible',
        })
        assert.include(yield* Effect.promise(() => page.locator('[data-part="inspect-infobar"]').innerText()), 'shell.rail-foot')
        yield* shoot(page, 'after-desktop-01-hover')

        // Click pins: the quick answer in a popover beside the item (r34), nothing opened under it; Open in panel docks it.
        yield* Effect.promise(() => page.click('#open-notifications'))
        yield* waitStep({ page, step: 'the popover names inbox', locator: page.locator(`${popover} [data-inspect-plugin="inbox"]`), state: 'visible' })
        assert.isFalse(yield* Effect.promise(() => page.locator('#inbox-panel').isVisible()), 'the pick opened nothing')
        yield* waitStep({
          page,
          step: 'the popover reads the plugin',
          locator: page.locator(`${popover} [data-inspect-fact="turned on by"]`),
          state: 'visible',
        })
        yield* shoot(page, 'after-desktop-01b-popover')
        yield* Effect.promise(() => page.click(`${popover} [data-inspect-action="open-panel"]`))
        yield* waitStep({ page, step: 'the panel names inbox', locator: page.locator(`${panel} [data-inspect-plugin="inbox"]`), state: 'visible' })
        assert.strictEqual(yield* attribute(page, panel, 'data-inspect-item'), 'open-notifications')
        assert.strictEqual(yield* attribute(page, selectedNode, 'data-inspect-node'), 'open-notifications')
        assert.strictEqual(yield* Effect.promise(() => page.locator('[data-inspect-layer="enabled"]').innerText()), 'default')
        for (const name of ['plugin', 'contribution', 'data', 'settings-layer', 'actions'])
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${panel} [data-inspect-section="${name}"]`).count()), 1, name)
        yield* seeAttached(page, '[data-part="inspect-selected"]')
        assert.strictEqual(yield* overlapWithPanel(page), 0, 'the dock pushes the page aside instead of covering it')
        const box = yield* Effect.promise(() => page.locator(panel).boundingBox())
        assert.isTrue(box !== null && box.x > 640, 'the panel is a tab of the right dock')
        const focused = yield* Effect.promise(() => page.evaluate(() => document.activeElement?.getAttribute('role') ?? null))
        assert.strictEqual(focused, 'tree', 'the tree takes the focus when an item is pinned')
        // The shell-only regions stay out of the tree until asked for.
        const regions = () => Effect.promise(() => page.locator(`${panel} [data-inspect-region]`).count())
        const fewer = yield* regions()
        yield* Effect.promise(() => page.click(`${panel} [data-inspect-action="shell"]`))
        assert.isAbove(yield* regions(), fewer, 'Show shell regions lists the regions only the shell fills')
        yield* shoot(page, 'after-desktop-02b-shell-regions')
        yield* Effect.promise(() => page.click(`${panel} [data-inspect-action="shell"]`))
        yield* Effect.promise(() => page.click(`${panel} [data-inspect-action="explain"]`))
        yield* waitStep({ page, step: 'the plan', locator: page.locator('[data-part="inspect-plan"] li', { hasText: 'inbox/ui-inbox' }), state: 'visible' })
        yield* shoot(page, 'after-desktop-02-panel')

        // Keys walk the tree; the breadcrumbs and details follow.
        yield* Effect.promise(() => page.focus('[data-part="inspect-tree"]'))
        yield* pressKey(page, 'ArrowDown')
        yield* waitStep({
          page,
          step: 'the next node',
          locator: page.locator(`${selectedNode}:not([data-inspect-node="open-notifications"])`),
          state: 'attached',
        })
        const moved = yield* attribute(page, selectedNode, 'data-inspect-node')
        yield* waitStep({
          page,
          step: 'its breadcrumb',
          locator: page.locator('[data-part="inspect-crumbs"] [aria-current]', { hasText: moved ?? '' }),
          state: 'visible',
        })
        yield* pressKey(page, 'ArrowUp')
        yield* waitStep({ page, step: 'back on the bell', locator: page.locator(`${selectedNode}[data-inspect-node="open-notifications"]`), state: 'attached' })

        // Escape ends the mode; the tab stays until it is closed like any tab.
        yield* pressKey(page, 'Escape')
        yield* seeAttached(page, '[data-inspect="off"]')
        yield* seeAttached(page, panel)

        // Alt+click with the mode off; Hide → Undo.
        yield* Effect.promise(() => page.click('#open-notifications', { modifiers: ['Alt'] }))
        yield* waitStep({ page, step: 'the panel again', locator: page.locator(`${panel} [data-inspect-plugin="inbox"]`), state: 'visible' })
        yield* Effect.promise(() => page.click(`${panel} [data-inspect-action="hide"]`))
        yield* waitStep({ page, step: 'the Undo of Hide', locator: page.locator('[data-part="inspect-hidden"]'), state: 'visible' })
        yield* seeGone(page, '#open-notifications')
        yield* waitStep({
          page,
          step: 'the settings layer reads hidden',
          locator: page.locator(`${panel} [data-inspect-section="settings-layer"]`, { hasText: 'hidden' }),
          state: 'visible',
        })
        yield* shoot(page, 'after-desktop-03-hidden-undo')
        yield* Effect.promise(() => page.click(`${panel} [data-inspect-action="undo-hide"]`))
        yield* waitStep({ page, step: 'the bell back', locator: page.locator('#open-notifications'), state: 'attached' })

        // Disable goes through the Plugins page and its Undo.
        yield* Effect.promise(() => page.click(`${panel} [data-inspect-action="disable"]`))
        yield* waitStep({ page, step: "the Plugins page's Undo", locator: page.locator('#plugin-manager #plugin-undo'), state: 'visible' })
        yield* seeGone(page, '#open-notifications')
        yield* Effect.promise(() => page.click('#plugin-undo'))
        yield* waitStep({ page, step: 'the Notifications button again', locator: page.locator('#open-notifications'), state: 'attached' })
        yield* pressKey(page, 'Escape')
        yield* waitStep({ page, step: 'Settings closed', locator: page.locator('#plugin-manager'), state: 'detached' })

        // Phone: a tap in inspect mode shows the Inspect tab. The mode is each page's own.
        const small = yield* session.open(phone)
        // A page that just opened lists the plugins' palette rows after its first paint: Enter before them runs nothing.
        yield* paletteRun({ page: small, text: 'Inspect UI', value: 'action:inspect.mode:0' })
        yield* seeAttached(small, '[data-inspect-picking="mode"]')
        const target = yield* pluginItemCenter(small)
        assert.isNotNull(target, 'the phone draws a plugin item to tap')
        if (target === null) return
        yield* Effect.promise(() => small.locator('[data-test-tap]').tap())
        // A phone shows the quick answer as a bottom sheet, edge to edge (or the Inspect tab when this device keeps it open).
        const shown = `${popover}[data-inspect-item="${target.itemId ?? ''}"], ${panel}[data-inspect-item="${target.itemId ?? ''}"]`
        yield* waitStep({ page: small, step: `the sheet after a tap on ${JSON.stringify(target)}`, locator: small.locator(shown).first(), state: 'visible' })
        const sheet = yield* Effect.promise(() => small.locator(shown).first().boundingBox())
        assert.isTrue(sheet !== null && Math.round(sheet.width) === 390, 'the sheet fills the phone')
        yield* shoot(small, 'after-phone-01-sheet')
        assert.deepStrictEqual(session.pageErrors, [])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    240_000,
  )

  /**
   * The way a person starts (r34): the Inspect panel opened on its own, from the palette, with nothing picked yet. Its
   * picker button turns the mode on, and Alt+click with the mode off pins an item into that same empty tab.
   */
  it.live(
    'starts from an empty Inspect tab: the picker turns the mode on, and Alt+click pins into it',
    () =>
      Effect.gen(function* () {
        const session = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
        const page = yield* session.open(desktop)
        yield* waitStep({ page, step: 'the Notifications button', locator: page.locator('#open-notifications'), state: 'visible' })
        // Enabled while the page is open, as Discover's Enable does: no reload.
        yield* notreCli(session.home, ['plugins', 'enable', 'inspect'])
        yield* seeAttached(page, '[data-inspect="off"]')
        yield* paletteRun({ page, text: 'Inspect', value: 'action:panel.open:inspect' })
        yield* waitStep({ page, step: 'the empty Inspect tab', locator: page.locator(panel, { hasText: 'Pick an item' }), state: 'visible' })

        // Alt+click with the mode off pins into the empty tab.
        yield* Effect.promise(() => page.click('#open-notifications', { modifiers: ['Alt'] }))
        yield* waitStep({ page, step: 'Alt+click pins the bell', locator: page.locator(`${panel} [data-inspect-plugin="inbox"]`), state: 'visible' })

        // The picker button turns the mode on: hover outlines, a click retargets.
        yield* Effect.promise(() => page.click(`${panel} [data-inspect-action="picker"]`))
        yield* seeAttached(page, '[data-inspect-picking="mode"]')
        yield* Effect.promise(() => page.hover('#open-notifications'))
        yield* seeAttached(page, '[data-part="inspect-hover"]')
        yield* pressKey(page, 'Escape')
        yield* seeAttached(page, '[data-inspect="off"]')

        // Anything on the page answers, not only the slot items: before r34, 132 of 144 sampled points sat outside every
        // slot item and a pick there did nothing. A panel's body names the panel kind and the plugin that declares it.
        yield* paletteRun({ page, text: 'Notifications', value: 'action:panel.open:notification-inbox' })
        const body = page.locator('[data-wb-kind="notification-inbox"]').first()
        yield* waitStep({ page, step: 'the Notifications panel', locator: body, state: 'visible' })
        yield* Effect.promise(() => body.click({ modifiers: ['Alt'], position: { x: 40, y: 200 } }))
        // The panel kind answers in the Inspect tab when it is still open, else in the popover.
        yield* waitStep({
          page,
          step: 'the panel kind pinned',
          locator: page.locator(
            `${panel}[data-inspect-item="notification-inbox"] [data-inspect-plugin="inbox"], ${popover}[data-inspect-item="notification-inbox"] [data-inspect-plugin="inbox"]`,
          ),
          state: 'visible',
        })
        assert.strictEqual(
          yield* Effect.promise(() => page.locator(`${panel} [data-inspect-action="hide"], ${popover} [data-inspect-action="hide"]`).count()),
          0,
          'a panel is closed, not hidden',
        )
        assert.deepStrictEqual(session.pageErrors, [])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    240_000,
  )
})
