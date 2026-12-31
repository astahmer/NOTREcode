import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { jj } from '@notrecode/kernel-test/child'
import { Context, Effect, FileSystem, Layer, Path } from 'effect'
import { fill, openSession, platform, pressKey, seeAttached, type Viewport, waitStep } from '@notrecode/web-plugin/testing'

/**
 * The Workstreams panel's `…` menus on the real dev app, at 1280 and 390 px: a row's at the foot of the scrolled list, a
 * group's, a board lane's next to the lane the window's edge cuts, and the phone header's. Each opens whole inside the
 * window and drawn on top: they hung off their buttons in place, so the list's scroller and the lanes cut them.
 * Screenshots under `plugins/workstream/artifacts/work-menus/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const front = (lines: ReadonlyArray<string>) => ['---', ...lines, '---', ''].join('\n')

/** The workstream the sample worklist (`worklist.md`) belongs to. */
const roadmap = `${front(['work: workstream', 'id: rcjhw814'])}# NOTREcode workstream\n`

/** A jj repository holding the long sample worklist, so the list scrolls, and one plan with four items. */
const seedRepository = (project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const work = path.join(project, 'plans', 'work')
    yield* fs.makeDirectory(work, { recursive: true })
    yield* fs.writeFileString(path.join(work, 'roadmap.md'), roadmap)
    yield* fs.copyFile(path.join(import.meta.dirname, 'worklist.md'), path.join(work, 'worklist.md'))
    yield* fs.writeFileString(path.join(work, 'files.md'), `${front(['work: workstream', 'id: ws000001'])}# Files panel\n`)
    yield* fs.writeFileString(
      path.join(work, 'files-highlight.md'),
      `${front(['work: plan', 'id: pn000001', 'workstream: ws000001'])}# Highlighting\n\n- [ ] Highlighted lines stay lit ^tm000001\n- [ ] Wrap long lines ^tm000002\n- [ ] A minimap beside the scrollbar ^tm000003\n- [ ] Sticky scroll headers ^tm000004\n`,
    )
    yield* jj({ args: ['git', 'init'], cwd: project })
    yield* jj({ args: ['commit', '-m', 'docs(plans): seed the work files'], cwd: project })
    yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@-'], cwd: project })
  })

const openWork = (page: Page) =>
  Effect.gen(function* () {
    yield* waitStep({ page, step: 'the plugins loaded', locator: page.locator('[data-plugins="loaded"]') })
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Open Workstreams')
    const row = page.locator('#palette-list [role="option"]', { hasText: 'Open Workstreams' }).first()
    yield* Effect.promise(() => row.waitFor({ timeout: 15_000 }))
    yield* Effect.promise(() => row.click())
    yield* seeAttached(page, '[id^="work-panel"] [data-work-list]')
  })

/**
 * Each row of the open menu: whole inside the window, and what the page draws at its corners and centre is the row itself (a scroller or a lane that clips it, or a card drawn over it, answers something else there).
 */
const measureRows = (menu: string) =>
  [...document.querySelectorAll(`${menu} [role="menuitem"]`)].map(row => {
    const box = row.getBoundingClientRect()
    // Its four corners and its centre: a row cut half way down still answers at its centre.
    const points = [
      [box.left + 3, box.top + 3],
      [box.right - 3, box.top + 3],
      [box.left + box.width / 2, box.top + box.height / 2],
      [box.left + 3, box.bottom - 3],
      [box.right - 3, box.bottom - 3],
    ] as const
    return {
      label: row.textContent?.trim() ?? '',
      height: box.height,
      inside: box.width > 0 && box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight,
      covered: points.flatMap(([x, y]) => {
        const hit = document.elementFromPoint(x, y)
        return hit !== null && (hit === row || row.contains(hit)) ? [] : [`${Math.round(x)},${Math.round(y)}: ${hit?.tagName ?? 'nothing'}`]
      }),
    }
  })

const settleMenu = (page: Page, menu: string) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        selector => {
          const positioner = document.querySelector(selector)?.parentElement
          return positioner?.getAttribute('style')?.includes('--anchor-width') === true
        },
        menu,
        { timeout: 5_000 },
      )
      .catch(() => undefined),
  )

const assertMenuWhole = (page: Page, viewport: Viewport, menu: string) =>
  Effect.gen(function* () {
    yield* waitStep({ page, step: `${menu} opens`, locator: page.locator(`${menu} [role="menuitem"]`).last(), state: 'visible' })
    // The menu is placed once the positioner holds the anchor's box: until then it draws at the page's corner.
    yield* settleMenu(page, menu)
    // The same measure as an expression the page evaluates each frame: Playwright sends a function's source, not its closure.
    const settled = `((rows) => rows.length > 0 && rows.every(row => row.inside && row.covered.length === 0))((${measureRows.toString()})(${JSON.stringify(menu)}))`
    yield* Effect.promise(() => page.waitForFunction(settled, undefined, { timeout: 5_000 }).catch(() => undefined))
    const rows = yield* Effect.promise(() => page.evaluate(measureRows, menu))
    // A popup that never found its trigger still draws somewhere (the page's corner) and is neither clipped nor covered.
    const gap = yield* Effect.promise(() =>
      page.evaluate(selector => {
        const popup = document.querySelector(selector)
        const triggerId = popup?.getAttribute('aria-labelledby')
        const trigger = triggerId === null || triggerId === undefined ? null : document.getElementById(triggerId)
        if (popup === null || trigger === null) return null
        const a = trigger.getBoundingClientRect()
        const b = popup.getBoundingClientRect()
        return { x: Math.max(0, a.left - b.right, b.left - a.right), y: Math.max(0, a.top - b.bottom, b.top - a.bottom) }
      }, menu),
    )
    assert.isNotNull(gap, `${menu} names the trigger it opens from`)
    assert.isTrue((gap?.x ?? Infinity) <= 24 && (gap?.y ?? Infinity) <= 24, `${viewport.name}: ${menu} sits beside its trigger, not at the page's corner`)
    assert.isAtLeast(rows.length, 1, `${menu} has rows`)
    for (const row of rows) {
      assert.isTrue(row.inside, `${viewport.name}: ${menu} "${row.label}" sits inside the window`)
      assert.deepStrictEqual(row.covered, [], `${viewport.name}: ${menu} "${row.label}" is drawn whole, not clipped or covered`)
      if (viewport.touch === true) assert.isAtLeast(Math.round(row.height), 44, `${viewport.name}: ${menu} "${row.label}" is a 44 px target`)
    }
  })

const closeMenu = (page: Page, menu: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, 'Escape')
    yield* waitStep({ page, step: `${menu} closes`, locator: page.locator(menu), state: 'detached' })
  })

/** The `…` of the last row the list's scroller shows whole, the scroller scrolled part way: rows go on under its edge. */
const lastShownRowMore = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const list = document.querySelector('[data-work-list]')
      let scroller = list?.parentElement ?? null
      while (scroller !== null && !/(auto|scroll)/u.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement
      if (scroller === null) return null
      scroller.scrollTop = Math.round((scroller.scrollHeight - scroller.clientHeight) / 2)
      const edge = scroller.getBoundingClientRect().bottom
      const rows = [...document.querySelectorAll('[data-work-row]')].filter(row => row.getBoundingClientRect().bottom <= edge)
      return rows.at(-1)?.getAttribute('data-work-row') ?? null
    }),
  )

/** A scratch jj project seeded with the sample worklist, and the dev app serving it. */
const session = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-work-menus-' })
    const project = path.join(scratch, 'project')
    yield* fs.makeDirectory(project, { recursive: true })
    yield* seedRepository(project)
    const opened = yield* openSession('[]', { devArgs: ['--project', project], artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
    if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(opened.paths.artifacts, 'work-menus'), { recursive: true })

    return opened
  })

// Both cases read the same worklist. Each opens a fresh browser context for its viewport.
class MenuSession extends Context.Service<MenuSession, Effect.Success<ReturnType<typeof session>>>()('test/WorkMenuSession') {}
const menuSession = Layer.effect(MenuSession, session()).pipe(Layer.provideMerge(platform))

describe('web: the Workstreams panel’s menus', () => {
  it.layer(menuSession, { excludeTestServices: true, timeout: '90 seconds' })(it => {
    it.effect(
      'a row’s and a group’s menu at the list’s end, and a lane’s at the board’s edge, open whole inside the window',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* MenuSession
          const page = yield* open(desktop)
          yield* openWork(page)
          // A row's `…` at the foot of the scrolled list: its menu opens where the list's scroller ends.
          const last = yield* lastShownRowMore(page)
          assert.isNotNull(last, 'the list shows a row after scrolling to its end')
          yield* Effect.promise(() =>
            page
              .locator(`[data-work-row="${last ?? ''}"]`)
              .first()
              .hover(),
          )
          yield* Effect.promise(() =>
            page
              .locator(`[data-work-row-more="${last ?? ''}"]`)
              .first()
              .click(),
          )
          // The shot comes before the verdict: a run on an unfixed tree still leaves the clipped menu on disk.
          yield* waitStep({ page, step: 'the row menu opens', locator: page.locator('[data-work-row-menu] [role="menuitem"]').last(), state: 'visible' })
          yield* settleMenu(page, '[data-work-row-menu]')
          yield* paths.shoot(page, 'work-menus/desktop-01-row-menu.png')
          yield* assertMenuWhole(page, desktop, '[data-work-row-menu]')
          yield* closeMenu(page, '[data-work-row-menu]')
          // The last group's `…`, whose rows run to the list's end.
          const group = yield* Effect.promise(() => page.locator('[data-work-group-more]').last().getAttribute('data-work-group-more'))
          yield* Effect.promise(() => page.locator(`[data-work-group-head="${group ?? ''}"]`).hover())
          yield* Effect.promise(() => page.locator(`[data-work-group-more="${group ?? ''}"]`).click())
          yield* assertMenuWhole(page, desktop, '[data-work-group-menu]')
          yield* closeMenu(page, '[data-work-group-menu]')
          // The board: the lanes' menus, with the queued lane's cards scrolled to its end.
          yield* Effect.promise(() => page.locator('[data-work-view="board"]').first().click())
          yield* seeAttached(page, '[data-work-column="queued"] [data-work-cards]')
          yield* Effect.promise(() =>
            page.locator('[data-work-column="queued"] [data-work-cards]').evaluate(cards => cards.scrollTo({ top: cards.scrollHeight })),
          )
          const lanes = yield* Effect.promise(() =>
            page.locator('[data-work-lane-menu-button]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-work-lane-menu-button') ?? '')),
          )
          for (const lane of lanes) {
            yield* Effect.promise(() => page.locator(`[data-work-lane-menu-button="${lane}"]`).scrollIntoViewIfNeeded())
            yield* Effect.promise(() => page.locator(`[data-work-lane-menu-button="${lane}"]`).click())
            if (lane === 'queued') {
              yield* settleMenu(page, '[data-work-lane-menu]')
              yield* paths.shoot(page, 'work-menus/desktop-02-lane-menu.png')
            }
            yield* assertMenuWhole(page, desktop, '[data-work-lane-menu]')
            yield* closeMenu(page, '[data-work-lane-menu]')
          }
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process on a scratch jj repository, Chromium, one viewport.
      180_000,
    )

    it.effect(
      'the phone header’s menu and a lane’s menu open whole inside the window, each a 44 px target',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* MenuSession
          const small = yield* open(phone)
          yield* openWork(small)
          yield* Effect.promise(() => small.locator('[data-work-header-more]').first().click())
          yield* waitStep({
            page: small,
            step: 'the header menu opens',
            locator: small.locator('[data-work-header-menu] [role="menuitem"]').last(),
            state: 'visible',
          })
          yield* settleMenu(small, '[data-work-header-menu]')
          yield* paths.shoot(small, 'work-menus/phone-01-header-menu.png')
          yield* assertMenuWhole(small, phone, '[data-work-header-menu]')
          yield* closeMenu(small, '[data-work-header-menu]')
          yield* Effect.promise(() => small.locator('[data-work-view="board"]').first().click())
          yield* seeAttached(small, '[data-work-lane-menu-button="queued"]')
          yield* Effect.promise(() => small.locator('[data-work-lane-menu-button="queued"]').click())
          yield* settleMenu(small, '[data-work-lane-menu]')
          yield* paths.shoot(small, 'work-menus/phone-02-lane-menu.png')
          yield* assertMenuWhole(small, phone, '[data-work-lane-menu]')
          yield* Effect.promise(() => small.close())
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process on a scratch jj repository, Chromium, one phone-sized viewport.
      180_000,
    )
  })
})
