import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, openSession, openThreads, platform, press, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A phone's one-tap filters over the thread list (idea from #136): a row of chips by the search, over the phone's bar, that filters on a
 * tap, scrolls sideways, and takes the place of the count cards, so it pushes no thread up. A wide page draws none.
 * Its scope, its All and its switch are `thread-list.effect.test.ts`'s; this holds what only a browser's layout can say.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/phone-filter-row/`; the `-off` pictures are the list with
 * the row hidden in Display, which is the list as it was before the row.
 */
const artifacts = `${import.meta.dirname}/../artifacts`
const phone = (colorScheme: 'light' | 'dark'): Viewport => ({ name: `phone-${colorScheme}`, width: 390, height: 844, colorScheme, touch: true })
const desktop = (colorScheme: 'light' | 'dark'): Viewport => ({ name: `desktop-${colorScheme}`, width: 1280, height: 800, colorScheme })
const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const script = JSON.stringify([{ text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] }])

/** Where the first thread starts, read in one step: a row the list redraws between two calls has no box to read. */
const firstRowTop = (page: Page) =>
  Effect.promise(async () => {
    const top = await page.waitForFunction(() => {
      const row = [...document.querySelectorAll('#thread-list [data-thread]')].find(each => each.getBoundingClientRect().height > 0)
      return row === undefined ? false : { y: row.getBoundingClientRect().y }
    })
    const at = await top.jsonValue()
    return at === false ? Number.NaN : at.y
  })

/** The list with the row off or on, as Display keeps it on this device. */
const withRow = (page: Page, viewport: Viewport, on: boolean, earlier = 6) =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      page.evaluate(filterRow => {
        const kept = { dense: true, modelNames: false, expandSubagents: true, filterRow }
        globalThis.localStorage.setItem('notrecode.thread-list.display', JSON.stringify(kept))
      }, on),
    )
    yield* Effect.promise(() => page.reload())
    yield* openThreads(page, viewport)
    yield* seeText(page, '[data-section="needs-you"]', 'Fix the login redirect')
    if (earlier === 6) yield* seeText(page, '#thread-list', 'Draft the release notes')
    // The count cards come after the rows, once the server has answered, and push them down: measured before, the rows lie. A wide
    // page holds them too, and hides them.
    // A phone's filter row offers the same states, so the cards leave with it on: the archive's count says the server answered.
    if (on && viewport.touch === true) return yield* seeText(page, '#thread-archived', 'Archived · 1')
    yield* seeAttached(page, '[data-summary="needs-you"][data-count="1"]')
    yield* seeAttached(page, `[data-summary="earlier"][data-count="${earlier}"]`)
  })

describe('web: a phone filters its threads in one tap', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'holds the line being read when a page loads above it and when a thread arrives below it',
      () =>
        Effect.gen(function* () {
          const session = yield* openSession('[]')
          const view = { ...phone('light'), height: 540 }
          const page = yield* session.open(view)
          const create = (title: string) => session.invoke('threads.create', { title, message: 'Tidy up.' })
          yield* Effect.forEach(
            Array.from({ length: 51 }, (_, index) => index),
            index => create(`Chore ${index}`),
            { concurrency: 5 },
          )
          yield* Effect.promise(() => page.reload())
          yield* openThreads(page, view)
          const selector = '[data-section="earlier"] [data-thread]'
          const rows = page.locator(selector)
          yield* Effect.promise(() => rows.nth(29).waitFor())
          const read = (older: boolean) =>
            Effect.promise(() =>
              page.locator('[data-list-rows]').evaluate(async (list, older) => {
                list.style.overflowAnchor = 'none'
                const reversed = getComputedStyle(list).flexDirection === 'column-reverse'
                list.scrollTop = older ? (reversed ? -list.scrollHeight : 0) : (reversed ? 0 : list.scrollHeight - list.clientHeight) - 400
                const bounds = list.getBoundingClientRect()
                const items = [...list.querySelectorAll('[data-section="earlier"] [data-thread]')]
                const line = items.find(row => {
                  const rect = row.getBoundingClientRect()
                  return rect.top >= bounds.top + 52 && rect.bottom < bounds.bottom
                })
                if (!line) throw new Error('Expected a complete row under the sticky heading')
                return { id: line.getAttribute('data-thread'), y: line.getBoundingClientRect().top, count: items.length }
              }, older),
            )
          const check = (line: { id: string | null; y: number }, reason: string) =>
            Effect.gen(function* () {
              const y = yield* Effect.promise(() =>
                page
                  .locator(`[data-thread="${line.id}"]`)
                  .first()
                  .evaluate(node => node.getBoundingClientRect().top),
              )
              assert.closeTo(y, line.y, 1, reason)
            })
          const initial = yield* read(true)
          assert.strictEqual(initial.count, 30)
          yield* Effect.promise(() => rows.nth(50).waitFor())
          yield* check(initial, 'loading older rows')
          const middle = yield* read(false)
          yield* create('Fresh arrival')
          yield* seeText(page, '#thread-list', 'Fresh arrival')
          yield* check(middle, 'a new thread arriving')
        }).pipe(Effect.scoped),
      { timeout: 90_000 }, // Start a scratch server and fill two pages of threads.
    )

    it.effect(
      'the chips take one 44 px row, filter on a tap and scroll sideways; a wide page draws none',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'phone-filter-row-' }))
          const session = yield* openSession(script, { artifacts, env: { HOME: home } })
          const light = phone('light')
          const page = yield* session.open(light)
          const server = (yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))) ?? ''
          const token = (yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))) ?? ''
          const invoke = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
          const seeded = [
            ['storefront', 'Speed up the product page'],
            ['storefront', 'Add gift cards to checkout'],
            ['mobile-app', 'Draft the release notes'],
            ['mobile-app', 'Crash when the camera is denied'],
            ['billing-service', 'Retry failed invoices'],
            ['design-system', 'Contrast of the muted text'],
          ] as const
          for (const [name, title] of seeded) {
            const project = path.join(home, 'dev', name)
            yield* fs.makeDirectory(project, { recursive: true })
            const created = yield* Effect.flatMap(invoke('threads.create', { title, project }), Schema.decodeUnknownEffect(Created))
            yield* invoke('messages.send', { thread: created.id, parts: [{ _tag: 'Text', text: title }] })
          }
          const put = yield* Effect.flatMap(invoke('threads.create', { title: 'An old idea' }), Schema.decodeUnknownEffect(Created))
          yield* invoke('threads.archive', { thread: put.id })
          yield* fill(page, '#message-draft', 'Fix the login redirect')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#approval', 'Demo write')

          yield* withRow(page, light, false)
          const before = yield* firstRowTop(page)
          yield* session.paths.shoot(page, 'phone-filter-row/list-phone-light-off.png')
          yield* withRow(page, light, true)
          yield* seeVisible(page, '#thread-filter-row')
          // The chips stand where the cards that say the same things stood, so the list gains room instead of losing it.
          const pushed = before - (yield* firstRowTop(page))
          assert.isAtMost(pushed, 0, `the chips take the cards' place and push no thread up, not ${pushed} px`)
          yield* session.paths.shoot(page, 'phone-filter-row/list-phone-light.png')

          // One hand: the newest thread is the lowest, each heading stands over its rows, and the filters, the search and
          // Archived follow down to the phone's bar, clear of New.
          const reach = (height: number) =>
            Effect.promise(async () => {
              await page.setViewportSize({ width: light.width, height })
              return page.evaluate(() => {
                const box = (selector: string) => {
                  const found = document.querySelector(selector)?.getBoundingClientRect()
                  return { top: found?.top ?? Number.NaN, bottom: found?.bottom ?? Number.NaN, right: found?.right ?? Number.NaN }
                }
                const rows = [...document.querySelectorAll('#thread-list [data-section="earlier"] [data-thread]')].map(each => each.getBoundingClientRect().top)
                return {
                  title: box('#thread-list-toolbar'),
                  rows: box('[data-list-rows]'),
                  needsYou: box('[data-section="needs-you"]'),
                  needsYouHead: box('#section-needs-you'),
                  needsYouRow: box('[data-section="needs-you"] [data-thread]'),
                  earlier: box('[data-section="earlier"]'),
                  rising: rows.every((top, at) => at === 0 || top < (rows[at - 1] ?? 0)),
                  chips: box('#thread-filter-row'),
                  divider: box('[data-list-bar]'),
                  search: box('#thread-search'),
                  archived: box('#thread-archived'),
                  nav: box('#phone-nav'),
                  fab: { left: document.querySelector('#phone-nav-new')?.getBoundingClientRect().left ?? Number.NaN, top: box('#phone-nav-new').top },
                  chipsRight: document.querySelector('#thread-filter-row')?.getBoundingClientRect().right ?? Number.NaN,
                }
              })
            })
          const held = (height: number, afloat: boolean) =>
            Effect.gen(function* () {
              const at = yield* reach(height)
              const said = `${height} px${afloat ? ', New afloat' : ''}: ${JSON.stringify(at)}`
              assert.isAtMost(at.title.bottom, at.rows.top + 1, `the title stays over the rows at ${said}`)
              assert.isAtMost(at.earlier.bottom, at.needsYou.top + 2, `what waits on the person is under what is done at ${said}`)
              assert.isAtMost(at.needsYouHead.bottom, at.needsYouRow.top + 1, `a heading stands over its rows at ${said}`)
              assert.isTrue(at.rising, `the newest row is the lowest at ${said}`)
              assert.isAtLeast(at.divider.top - at.needsYouRow.bottom, 8, `the last row leaves room above the divider at ${said}`)
              assert.isAtMost(at.chips.bottom, at.search.top + 1, `the search is under the filters at ${said}`)
              assert.isAtMost(at.search.bottom, at.archived.top + 1, `Archived is under the search at ${said}`)
              assert.isAtMost(at.archived.bottom, at.nav.top + 1, `all of it is over the phone's bar at ${said}`)
              if (afloat) assert.isTrue(at.search.right <= at.fab.left || at.search.bottom <= at.fab.top, `New covers no search at ${said}`)
              // Without an Archived line the bar sits lower and New stands beside the chips: the bar ends before it either way.
              if (afloat) assert.isAtMost(at.chipsRight, at.fab.left, `the chips end before New at ${said}`)
            })
          for (const height of [480, 844]) yield* held(height, true)

          // Newest at the bottom off: the newest thread is the highest row again and the keys walk down from it; the
          // filters, the search and Archived stay by the thumb.
          yield* invoke('config.set', { key: 'web.newestAtBottom', value: false })
          yield* Effect.promise(() => page.locator('[data-list-rows]:not([data-bottom])').waitFor({ state: 'attached' }))
          const top = yield* reach(844)
          const topSaid = JSON.stringify(top)
          assert.isFalse(top.rising, `the newest row is the highest: ${topSaid}`)
          assert.isAtMost(top.needsYou.bottom, top.earlier.top + 2, `what waits on the person is over what is done: ${topSaid}`)
          assert.isAtMost(top.needsYouHead.bottom, top.needsYouRow.top + 1, `a heading stands over its rows: ${topSaid}`)
          assert.isAtMost(top.archived.bottom, top.nav.top + 1, `the bar stays over the phone's bar: ${topSaid}`)
          // The list reads again after a setting is written: the keys are pressed once its rows are back.
          const walked = (key: 'ArrowDown' | 'ArrowUp') =>
            Effect.promise(async () => {
              await page.waitForLoadState('networkidle')
              await page.locator('#thread-search').focus()
              await page.keyboard.press(key)
              const focused = await page.waitForFunction(() => document.activeElement?.closest('[data-thread]')?.getAttribute('data-thread') ?? false)
              return focused.jsonValue()
            })
          const newest = yield* Effect.promise(() => page.locator('#thread-list [data-thread]').first().getAttribute('data-thread'))
          assert.strictEqual(yield* walked('ArrowDown'), newest, 'ArrowDown from the search reaches the highest row, the newest')
          yield* invoke('config.unset', { key: 'web.newestAtBottom' })
          yield* Effect.promise(() => page.locator('[data-list-rows][data-bottom]').waitFor({ state: 'attached' }))
          assert.strictEqual(yield* walked('ArrowUp'), newest, 'with Newest at the bottom ArrowUp from the search reaches the lowest row, the newest')
          yield* held(844, true)

          const row = page.locator('#thread-filter-row')
          const sizes = yield* Effect.promise(() =>
            row.locator('button').evaluateAll(all => all.map(each => ({ label: each.textContent, box: each.getBoundingClientRect() }))),
          )
          for (const { label, box } of sizes) assert.isTrue(box.width >= 44 && box.height >= 44, `${label} is ${box.width} × ${box.height}`)
          const cut = sizes.filter(({ box }) => box.left < light.width - 12 && box.right > light.width)
          assert.lengthOf(cut, 1, 'the screen’s edge cuts one chip, which says that more follow')
          assert.isTrue(yield* Effect.promise(() => row.evaluate(each => each.scrollWidth > each.clientWidth)), 'the row scrolls sideways')
          assert.isTrue(yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth <= globalThis.innerWidth)), 'the page does not')

          yield* Effect.promise(() => row.locator('[data-filter-chip="needs-you"]').tap())
          yield* Effect.promise(() => page.locator('#thread-list [data-thread]', { hasText: 'Draft the release notes' }).waitFor({ state: 'detached' }))
          yield* seeText(page, '#thread-list', 'Fix the login redirect')
          yield* session.paths.shoot(page, 'phone-filter-row/list-phone-light-needs-you.png')
          yield* Effect.promise(() => row.locator('[data-filter-chip="all"]').tap())
          const mobile = row.locator(`[data-filter-chip="project:${path.join(home, 'dev', 'mobile-app')}"]`)
          yield* Effect.promise(() => mobile.tap())
          yield* seeText(page, '#thread-list', 'Draft the release notes')
          yield* Effect.promise(() => page.locator('#thread-list [data-thread]', { hasText: 'Retry failed invoices' }).waitFor({ state: 'detached' }))
          // The server's counts of that project follow the rows: its section with nothing in it leaves then.
          yield* Effect.promise(() => page.locator('[data-section="needs-you"]').waitFor({ state: 'detached' }))
          yield* session.paths.shoot(page, 'phone-filter-row/list-phone-light-project.png')
          // The keyboard reaches and presses a chip as it does any button.
          yield* Effect.promise(async () => {
            await mobile.focus()
            await page.keyboard.press('Space')
          })
          yield* seeText(page, '#thread-list', 'Retry failed invoices')

          const night = phone('dark')
          const dark = yield* session.open(night)
          yield* withRow(dark, night, false)
          yield* session.paths.shoot(dark, 'phone-filter-row/list-phone-dark-off.png')
          yield* withRow(dark, night, true)
          yield* session.paths.shoot(dark, 'phone-filter-row/list-phone-dark.png')

          for (const scheme of ['light', 'dark'] as const) {
            const view = desktop(scheme)
            const wide = yield* session.open(view)
            yield* withRow(wide, view, true)
            assert.isFalse(yield* Effect.promise(() => wide.locator('#thread-filter-row').isVisible()), 'a wide page draws no chips')
            yield* Effect.promise(() => wide.locator('#thread-display').click())
            yield* seeVisible(wide, '[data-list-option="display:dense"]')
            assert.strictEqual(yield* Effect.promise(() => wide.locator('[data-list-option="display:filterRow"]').count()), 0, 'nor offers to hide them')
            yield* Effect.promise(() => wide.keyboard.press('Escape'))
            yield* session.paths.shoot(wide, `phone-filter-row/list-desktop-${scheme}.png`)
          }
          // More threads than one page: the list opens on the newest, reads older ones as it is scrolled up, keeps the heading
          // of the rows in view, and a card takes it back to the newest of its section.
          yield* Effect.forEach(
            Array.from({ length: 45 }, (_, index) => index),
            index => invoke('threads.create', { title: `Older chore ${index}`, message: 'Tidy up.' }),
            { concurrency: 5 },
          )
          yield* withRow(page, light, false, 51)
          const place = () =>
            Effect.promise(() =>
              page.evaluate(() => {
                const top = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().top ?? Number.NaN
                const inView = document.querySelector('[data-list-rows]')?.getBoundingClientRect()
                const newest = document.querySelector('[data-section="earlier"] [data-thread]')?.getBoundingClientRect()
                return {
                  rows: document.querySelectorAll('[data-section="earlier"] [data-thread]').length,
                  head: top('#section-earlier') - top('[data-list-rows]'),
                  newest: inView !== undefined && newest !== undefined && newest.top >= inView.top && newest.bottom <= inView.bottom + 1,
                }
              }),
            )
          const opened = yield* place()
          assert.isTrue(opened.newest, `the list opens on its newest threads: ${JSON.stringify(opened)}`)
          assert.closeTo(opened.head, 0, 1, 'the heading of the rows in view stays at the top')
          yield* session.paths.shoot(page, 'phone-filter-row/list-phone-light-long.png')
          yield* Effect.promise(() =>
            page.waitForFunction(() => {
              const list = document.querySelector('[data-list-rows]')
              list?.scrollTo({ top: -list.scrollHeight })
              return document.querySelectorAll('[data-section="earlier"] [data-thread]').length === 51
            }),
          )
          const far = yield* place()
          assert.isFalse(far.newest, `the oldest are at the top: ${JSON.stringify(far)}`)
          yield* Effect.promise(() => page.locator('[data-list-rows]').evaluate(list => list.scrollTo({ top: 0 })))
          yield* Effect.promise(() => page.locator('[data-summary="earlier"]').tap())
          yield* Effect.promise(() =>
            page.waitForFunction(() => {
              const rows = document.querySelector('[data-list-rows]')?.getBoundingClientRect()
              const newest = document.querySelector('[data-section="earlier"] [data-thread]')?.getBoundingClientRect()
              return rows !== undefined && newest !== undefined && Math.abs(newest.bottom - rows.bottom) <= 2
            }),
          )
          assert.closeTo((yield* place()).head, 0, 1)
          yield* withRow(page, light, true, 51)

          yield* invoke('config.set', { key: 'web.phoneBar', value: { places: ['threads', 'inbox', 'search'] } })
          yield* seeAttached(page, '#phone-nav[data-phone-bar-set]')
          // The list reads again after a setting is written: its rows are measured once they are back.
          yield* Effect.promise(() => page.waitForLoadState('networkidle'))
          yield* seeAttached(page, '[data-section="needs-you"] [data-thread]')
          for (const height of [480, 844]) yield* held(height, true)
          yield* session.paths.shoot(page, 'phone-filter-row/list-phone-light-new-afloat.png')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      { timeout: 180_000 },
    )
  })
})
