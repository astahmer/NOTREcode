import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema, Schedule } from 'effect'
import { fill, notreCli, openSession, platform, pressKey, runPageCommand, seeAttached, seeGone, seeVisible, type Viewport } from '@notrecode/web-testing'
import { door, makeProject } from './fixtures/boxes.ts'

/**
 * Rail round 31 (owner, 2026-12-05): the rail's icons as dense as DSH's and VS Code's activity bar, desktop and phone
 * screenshots of the rail and its Organize panel.
 *
 * A folded rail also keeps the threads that run or need the person over its views (`shell.rail-threads`): the last block
 * takes the pictures the owner reviews — 1280 × 800, light and dark, none, three (one asks, one failed, one works) and
 * twelve such threads, and the tip open on a tile — with the same threads and the same page on a checkout before that
 * section existed, where the same frames are the before pictures and nothing asserts what that checkout cannot draw.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }

const railItems = '[data-wb-rail="left"] [data-wb-rail-group] > [data-wb-rail-item]'
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const centerOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    if (box === null) throw new Error(`${selector} is not drawn`)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width }
  })

/** Press, move past the threshold, hold over `to` until `shown` is attached, run `during`, release. */
const drag = <E, R>(
  page: Page,
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
  shown: string,
  during: Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    yield* Effect.promise(async () => {
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      await page.mouse.move(from.x + 8, from.y + 4, { steps: 4 })
      await page.mouse.move(to.x, to.y, { steps: 12 })
      await page.locator(shown).first().waitFor({ state: 'attached', timeout: 10_000 })
    })
    yield* during
    yield* Effect.promise(() => page.mouse.up())
  })

/**
 * A crowded rail (owner, 2026-12-18): only its views scroll, the foot (Settings, Notifications…) stays in view, as VS
 * Code's activity bar keeps Accounts and Manage at its bottom while its view icons overflow.
 */
const railGeometry = (page: Page, side: 'left' | 'right') =>
  Effect.promise(() =>
    page.evaluate(side => {
      const items = document.querySelector(`[data-wb-rail="${side}"] [data-wb-rail-group]`)
      const foot = document.querySelector(`[data-wb-rail-foot-zone="${side}"]`)
      if (items === null || foot === null) return undefined
      return { items: items.getBoundingClientRect().height, foot: foot.getBoundingClientRect().toJSON(), viewport: window.innerHeight }
    }, side),
  )

/**
 * The rail once its items stop arriving: the page reads its height twice, 250 ms apart, and the two agree. A plugin's view
 * can land after the page's first draw on a loaded host, and one more item moves the foot: the 2026-12-27 red measured the
 * foot 151 px tall and, one read later, 181 px with its bottom in the same place, so nothing had scrolled.
 */
const steadyRail = (page: Page, side: 'left' | 'right') =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      page.waitForFunction(
        side => {
          const group = document.querySelector(`[data-wb-rail="${side}"] [data-wb-rail-group]`)
          // A side with no rail answers at once: the caller reads nothing there, as before.
          if (group === null) return true
          const height = String(group.getBoundingClientRect().height)
          const held = `data-rail-held-${side}`
          const previous = document.body.getAttribute(held)
          document.body.setAttribute(held, height)
          return previous === height
        },
        side,
        { polling: 250, timeout: 30_000 },
      ),
    )
    return yield* railGeometry(page, side)
  })

/**
 * Scrolls the rail's views to its last one, in the rail's own scroller: `scrollIntoView` may scroll the window on a short
 * one instead, and then every box of the rail moves with it.
 */
const scrollToLastView = (page: Page, side: 'left' | 'right') =>
  Effect.promise(() =>
    page.evaluate(side => {
      const scroll = document.querySelector(`[data-wb-rail="${side}"] [data-wb-rail-scroll]`)
      if (scroll !== null) scroll.scrollTop = scroll.scrollHeight
    }, side),
  )

const organize = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* fill(page, '#palette-input', 'Organize rail')
    const row = '#palette-list [role="option"]'
    yield* Effect.promise(() => page.locator(row, { hasText: 'Organize rail' }).first().waitFor({ state: 'visible', timeout: 30_000 }))
    yield* Effect.promise(() => page.locator(row, { hasText: 'Organize rail' }).first().click())
    yield* seeVisible(page, '[data-rail-organize="left"]', 30_000)
  })

/**
 * Organize rail with room for two columns (owner, 2026-12-18): the right rail's list sits beside the left one instead of
 * under it, as VS Code's Customize Layout sets its primary and secondary side bar side by side; a phone keeps one column.
 */
const organizeTops = (page: Page) =>
  Effect.gen(function* () {
    yield* runPageCommand({ page, command: 'page.rail.organize' })
    yield* seeVisible(page, '[data-rail-organize="right"]', 30_000)
    return yield* Effect.promise(() =>
      page.evaluate(() =>
        ['left', 'right'].map(side => Math.round(document.querySelector(`[data-rail-organize="${side}"]`)?.getBoundingClientRect().top ?? -1)),
      ),
    )
  })

/** The two pages a folded rail is compared on: 1280 × 800, light and dark. */
const folded = (scheme: 'light' | 'dark'): Viewport => ({ name: `folded-${scheme}`, width: 1280, height: 800, colorScheme: scheme })

/** The sidebar head's hide/show control, the one a person presses to fold the left sidebar away and back. */
const sidebarToggle = (page: Page) => page.locator('#sidebar-toggle')

/** Opens the left sidebar again, where the thread list draws what runs. */
const openSidebar = (page: Page) =>
  Effect.gen(function* () {
    if ((yield* Effect.promise(() => sidebarToggle(page).getAttribute('aria-expanded'))) !== 'true') {
      yield* Effect.promise(() => sidebarToggle(page).click())
    }
    yield* Effect.promise(() => page.locator('#sidebar-toggle[aria-expanded="true"]').waitFor({ state: 'attached', timeout: 40_000 }))
    yield* Effect.promise(() => page.locator('[data-wb-dock="left"] #thread-search').waitFor({ state: 'attached', timeout: 40_000 }))
  })

/** Folds the left sidebar away, as a person does. */
const foldAway = (page: Page) =>
  Effect.gen(function* () {
    // The device keeps the arrangement a page leaves behind, this case's own page included: open the list if it is folded.
    if ((yield* Effect.promise(() => sidebarToggle(page).getAttribute('aria-expanded'))) !== 'true') yield* openSidebar(page)
    yield* Effect.promise(() => sidebarToggle(page).click())
    yield* Effect.promise(() => page.locator('#sidebar-toggle[aria-expanded="false"]').waitFor({ state: 'attached', timeout: 40_000 }))
    // Off the button: its tip covers the first row the folded rail keeps in sight, and the pictures show that row.
    yield* Effect.promise(() => page.mouse.move(1, 1))
  })

/** How the rail laid its section out: its box, the tiles in it, and the count that ends them. */
interface FoldedRail {
  readonly drawn: boolean
  readonly height: number
  readonly bottom: number
  readonly line: string
  readonly tiles: ReadonlyArray<string>
  readonly more: string | null
  readonly lastBottom: number
}

const foldedRail = (page: Page) =>
  Effect.promise(() =>
    page.evaluate((): FoldedRail => {
      const box = document.querySelector('[data-wb-rail-below]')
      const tiles = [...document.querySelectorAll('[data-rail-thread]')]
      const more = document.querySelector('[data-rail-threads-more]')
      const last = more ?? tiles[tiles.length - 1] ?? null
      const bounds = box?.getBoundingClientRect()
      return {
        drawn: box !== null,
        height: bounds?.height ?? 0,
        bottom: bounds?.bottom ?? 0,
        line: box === null ? 'none' : getComputedStyle(box).borderBottomWidth,
        tiles: tiles.map(tile => tile.getAttribute('data-rail-thread') ?? ''),
        more: more?.textContent ?? null,
        lastBottom: last === null ? 0 : last.getBoundingClientRect().bottom,
      }
    }),
  )

/** The threads the pictures show: two whose write waits for the person, five whose turn failed, five at work. */
const asks = ['Ask me 1', 'Ask me 2'] as const
const breaks = ['Break 1', 'Break 2', 'Break 3', 'Break 4', 'Break 5'] as const
const works = ['Work 1', 'Work 2', 'Work 3', 'Work 4', 'Work 5'] as const
const asking: ReadonlySet<string> = new Set(asks)
const working: ReadonlySet<string> = new Set(works)

/**
 * The turn each thread needs, one per thread: a scripted turn answers one conversation, so a thread whose title has no
 * turn of its own asks a model with nothing left to say and its turn fails. A write parks on the approval the thread's own
 * mode asks for (`Asks to write a file`), a failed turn says why not, and a command stays in the foreground behind the
 * gate so its thread is at work while the pictures are taken.
 */
const foldedScript = (gate: string, folder: string) =>
  JSON.stringify(
    [...asks, ...breaks, ...works].map(title => {
      if (asking.has(title)) return { match: title, toolCalls: [{ name: 'fs_write', params: { path: 'note.txt', content: 'note\n' } }] }
      if (working.has(title))
        // `onTimeout: 'kill'` keeps the command in the foreground: a turn that ends after 30 s leaves a background job,
        // and a thread waiting for one is not the state the rail draws.
        return {
          match: title,
          toolCalls: [
            {
              name: 'shell_run',
              params: { command: `while [ ! -e ${gate} ] && [ -d ${folder} ]; do sleep 1; done`, onTimeout: 'kill', timeoutMs: 1_800_000 },
            },
          ],
        }
      return { match: title, fail: 'auth' }
    }),
  )

describe('rail round 31', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws dense rail icons; a view whose plugin is gone leaves the rail and Organize rail offers Remove',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // A project to run a command in, and the gate that ends it: a thread stays at work while the gate is shut.
          const project = yield* makeProject
          const gate = path.join(project, 'gate.open')
          yield* Effect.addFinalizer(() => fs.writeFileString(gate, '').pipe(Effect.ignore))
          const { paths, open, pageErrors, home, invoke } = yield* openSession(foldedScript(gate, path.dirname(gate)), {
            devArgs: ['--project', project],
            env: { NOTRECODE_WEB_ENABLE: 'tracing' },
          })
          const page = yield* open(desktop)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeVisible(page, `${railItems}[data-tip="Usage"]`, 30_000)
          const heights = yield* Effect.promise(() => page.locator(railItems).evaluateAll(items => items.map(item => item.getBoundingClientRect().height)))
          yield* paths.shoot(page, 'rail-r31/desktop-01-rail.png')
          const dark = yield* open({ name: 'dark', width: 1280, height: 800, colorScheme: 'dark' })
          yield* seeVisible(dark, `${railItems}[data-tip="Usage"]`, 30_000)
          yield* paths.shoot(dark, 'rail-r31/desktop-08-rail-dark.png')
          // VS Code's activity bar keeps 48 px icon-only items; DSH's labelled rail is denser than our first 48 px with a label.
          assert.isAtMost(Math.max(...heights), 42, `rail items ${heights.join(', ')} px tall`)

          const wide = yield* open({ name: 'wide', width: 1440, height: 900 })
          const [left, right] = yield* organizeTops(wide)
          assert.strictEqual(right, left, 'Organize rail starts both rails on the same line when both fit')
          yield* paths.shoot(wide, 'rail-organize-columns/desktop.png')
          const phone = yield* open({ name: 'phone', width: 390, height: 844, touch: true })
          const [phoneLeft, phoneRight] = yield* organizeTops(phone)
          assert.isAbove(phoneRight ?? 0, phoneLeft ?? 0, 'a phone stacks them')

          const short = yield* open({ name: 'short', width: 1280, height: 360 })
          yield* seeVisible(short, '[data-wb-rail-foot-zone="left"]', 30_000)
          for (const side of ['left', 'right'] as const) {
            // On a loaded host a plugin's view lands after the page's first draw, and one more item moves the foot: the
            // rail is measured once its items hold still.
            const before = yield* steadyRail(short, side)
            if (before === undefined) continue
            assert.isAbove(before.items + before.foot.height, before.viewport, `${side}: the views overflow the rail`)
            assert.isAtMost(before.foot.bottom, before.viewport, `${side}: the foot is in view`)
            yield* scrollToLastView(short, side)
            const after = yield* railGeometry(short, side)
            assert.deepStrictEqual(after?.foot, before.foot, `${side}: scrolling the views leaves the foot where it was`)
          }
          yield* paths.shoot(short, 'rail-foot-pinned/short.png')

          // Traces' plugin turned off: its view leaves the rail; Organize rail greys it with the reason and a Remove.
          yield* notreCli(home, ['plugins', 'disable', 'tracing'])
          yield* seeGone(page, `${railItems}[data-tip="Traces"]`)
          yield* organize(page)
          const gone = '[data-rail-organize="left"] [data-rail-row][data-unavailable]'
          yield* seeVisible(page, gone, 30_000)
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${gone} [role="switch"]`).getAttribute('aria-checked')), 'false')
          assert.isTrue(yield* Effect.promise(() => page.locator(`${gone} [role="switch"]`).isDisabled()))
          assert.isTrue(yield* Effect.promise(() => page.locator('[data-rail-reset="left"]').isDisabled()), 'nothing to reset yet')
          yield* paths.shoot(page, 'rail-r31/desktop-02-organize-unavailable.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* seeVisible(page, gone, 30_000)
          yield* paths.shoot(page, 'rail-r31/phone-01-organize-unavailable.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 800 }))
          yield* Effect.promise(() => page.locator(`${gone} [data-rail-remove]`).click())
          yield* seeGone(page, gone)

          // A folder of VCS graph and Usage, opened: dragging VCS graph past Usage inside it keeps it open and reorders.
          yield* drag(
            page,
            yield* centerOf(page, `${railItems}[data-tip="Usage"]`),
            yield* centerOf(page, `${railItems}[data-tip="VCS"]`),
            `${railItems}[data-fold-target="true"]`,
            Effect.void,
          )
          const tile = '[data-wb-rail="left"] [data-wb-rail-folder]'
          yield* seeVisible(page, tile, 10_000)
          yield* Effect.promise(() => page.locator(tile).click())
          const popover = '[data-wb-folder-popover]'
          const views = `${popover} [data-wb-folder-view]`
          yield* seeVisible(page, `${views} >> nth=1`, 30_000)
          const order = () => Effect.promise(() => page.locator(views).evaluateAll(items => items.map(item => item.textContent?.trim() ?? '')))
          assert.deepStrictEqual(yield* order(), ['VCS', 'Usage'])
          const last = yield* centerOf(page, `${views} >> nth=1`)
          yield* drag(
            page,
            yield* centerOf(page, `${views} >> nth=0`),
            { x: last.x + last.width / 2 - 4, y: last.y },
            `${views}[data-insert="after"]`,
            Effect.gen(function* () {
              yield* seeVisible(page, popover)
              yield* paths.shoot(page, 'rail-r31/desktop-03-folder-reorder-drag.png')
            }),
          )
          yield* Effect.promise(() =>
            page.waitForFunction(selector => document.querySelector(selector)?.textContent?.trim() === 'Usage', `${popover} [data-wb-folder-view]`, {
              timeout: 10_000,
            }),
          )
          yield* seeVisible(page, popover)
          assert.deepStrictEqual(yield* order(), ['Usage', 'VCS'])
          yield* paths.shoot(page, 'rail-r31/desktop-04-folder-reordered.png')

          // Its own icon and name (Arc's and Notion's icon picker): the tile wears the icon instead of the preview.
          yield* Effect.promise(() => page.locator(`${popover} [data-wb-folder-icon="book"]`).click())
          yield* seeVisible(page, `${tile} [data-wb-folder-glyph="book"]`, 10_000)
          yield* Effect.promise(() => page.locator(`${popover} [data-wb-folder-name]`).fill('Insights'))
          yield* Effect.promise(() => page.locator(`${popover} [data-wb-folder-name]`).press('Enter'))
          yield* seeVisible(page, `${tile}[data-tip^="Insights"]`, 10_000)
          yield* paths.shoot(page, 'rail-r31/desktop-05-folder-icon.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          // A phone draws no rail: its Search screen lists the rail's views as its Pinned tiles.
          yield* seeVisible(page, '#phone-nav-search', 30_000)
          yield* Effect.promise(() => page.locator('#phone-nav-search').click())
          yield* seeVisible(page, '#search-screen [data-wb-tile-group="pinned"] [data-wb-tile]', 30_000)
          yield* paths.shoot(page, 'rail-r31/phone-02-search-pinned.png')
          yield* pressKey(page, 'Escape')
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 800 }))

          // The rail's two sections (VS Code's activity bar foot): Threads dragged down into the foot stays there, under
          // the +; the theme switch dragged up from the foot joins the top section.
          yield* pressKey(page, 'Escape')
          const footZone = '[data-wb-rail-foot-zone="left"]'
          const footBox = yield* Effect.promise(async () => {
            const box = await page.locator(footZone).boundingBox()
            if (box === null) throw new Error('the rail foot is not drawn')
            return { x: box.x + box.width / 2, y: box.y + 40 }
          })
          yield* drag(page, yield* centerOf(page, `${railItems}[data-tip="Threads"]`), footBox, `${footZone}[data-target="true"]`, Effect.void)
          yield* seeVisible(page, `${footZone} [data-wb-rail-item][data-tip="Threads"]`, 10_000)
          yield* seeGone(page, `${railItems}[data-tip="Threads"]`)
          yield* Effect.promise(() =>
            page
              .locator(`${footZone} [data-ui-item="core:theme"] > *`)
              .first()
              .dragTo(page.locator('[data-wb-rail="left"] [data-wb-rail-group]'), { targetPosition: { x: 20, y: 4 } }),
          )
          yield* seeVisible(page, '[data-wb-rail-top-zone="left"] [data-ui-item="core:theme"]', 10_000)
          yield* paths.shoot(page, 'rail-r31/desktop-06-rail-sections.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* Effect.promise(() => page.locator('#phone-nav-search').click())
          yield* seeVisible(page, '[data-ui-region="shell.rail-foot"] [data-ui-item="core:theme"]', 10_000)
          yield* paths.shoot(page, 'rail-r31/phone-03-menu-keeps-launchers.png')

          // Organize rail lists the foot's views last, under their own Bottom group (VS Code's Accounts and Manage).
          yield* pressKey(page, 'Escape')
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 800 }))
          yield* organize(page)
          const bottom = '[data-rail-organize="left"] [data-rail-section="foot"]'
          yield* seeVisible(page, `${bottom} [data-rail-row]`, 30_000)
          assert.deepStrictEqual(
            yield* Effect.promise(() => page.locator(`${bottom} [data-rail-row]`).evaluateAll(rows => rows.map(row => row.getAttribute('aria-label')))),
            ['Threads'],
          )
          yield* paths.shoot(page, 'rail-r31/desktop-07-organize-bottom.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* seeVisible(page, `${bottom} [data-rail-row]`, 30_000)
          yield* Effect.promise(() => page.evaluate(selector => document.querySelector(selector)?.scrollIntoView({ block: 'center' }), bottom))
          yield* paths.shoot(page, 'rail-r31/phone-04-organize-bottom.png')
          // The threads a folded rail keeps in sight, at 1280 × 800 in light and dark, for the owner's review. On a
          // checkout before the section existed the same frames are its before pictures: `after` says which one this is,
          // so nothing here asserts a box that checkout does not draw.
          // The app asks before a write or a command (`ask`, the installation's mode): the agent's own tool list brings
          // `shell.run` in, and a thread a person widens runs its command without asking.
          yield* invoke('projects.add', { path: project })
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['shell.run', 'fs.write'] }] })
          const light = yield* open(folded('light'))
          const night = yield* open(folded('dark'))
          const picture = (shot: Page, name: string) => paths.shoot(shot, `collapsed-rail/${name}.png`)
          const schemePages = [
            { shot: light, scheme: 'light' },
            { shot: night, scheme: 'dark' },
          ]
          const call = yield* door(light)
          const Created = Schema.Struct({ id: Schema.String })
          const Groups = Schema.Struct({
            groups: Schema.Array(Schema.Struct({ id: Schema.String, rows: Schema.Array(Schema.Struct({ id: Schema.String, detail: Schema.String })) })),
          })
          /** Where the read behind the rail puts each thread: its group, by thread id. */
          const groupsOf = () =>
            invoke('threads.atWork', { includeFailed: true }).pipe(
              Effect.flatMap(body => Schema.decodeUnknownEffect(Groups)(body)),
              Effect.map(read => new Map(read.groups.flatMap(group => group.rows.map(row => [row.id, `${group.id}: ${row.detail}`] as const)))),
            )
          /**
           * Waits until the read behind the rail holds that thread: one send settles before the next, so twelve threads do
           * not start their turns at once. A thread no group holds names where every thread stands.
           */
          const settled = (thread: string) =>
            groupsOf().pipe(
              Effect.flatMap(groups =>
                groups.has(thread) ? Effect.void : Effect.fail(new Error(`${thread} is in no group: ${JSON.stringify([...groups.entries()])}`)),
              ),
              Effect.retry({ schedule: Schedule.spaced('400 millis'), times: 75 }),
            )
          /** One thread, titled and ready to be sent; `widens` is the mode a person sets on it alone (`ask` otherwise). */
          const thread = (title: string, widens: boolean) =>
            Effect.gen(function* () {
              const { id } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title, project }))
              if (widens) yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access', scope: 'thread', thread: id })

              return { id, title }
            })
          /**
           * A person's message, then the turn the agent loop starts on it: what a send from the composer does, without
           * typing. Every mode is written before the first send: a setting written while a turn runs applies as a new
           * generation, and a command of that turn ends with it.
           */
          const send = (one: { readonly id: string; readonly title: string }) =>
            Effect.gen(function* () {
              yield* invoke('messages.send', { thread: one.id, parts: [{ _tag: 'Text', text: one.title }] })
              yield* invoke('agent.run', { threadId: one.id, agent: 'default', wait: false })
              yield* settled(one.id)
            })
          /**
           * Waits until the rail draws that many tiles, one of them a thread that waits on the person, and its last one
           * counts `more`: only a thread that needs them draws the waiting mark, and the count follows the read. A state
           * that never comes names the tiles drawn and the read behind.
           */
          const tilesAre = (count: number, more = '') =>
            Effect.forEach(
              schemePages,
              ({ shot, scheme }) =>
                Effect.gen(function* () {
                  const matched = yield* Effect.promise(() =>
                    shot
                      .waitForFunction(
                        want => {
                          const drawn = [...document.querySelectorAll('[data-rail-thread]')]
                          const counted = [...document.querySelectorAll('[data-rail-thread], [data-rail-threads-more]')].length
                          const last = document.querySelector('[data-rail-threads-more]')?.textContent ?? ''
                          return counted === want.count && last === want.more && drawn.some(tile => tile.querySelector('[data-state="waiting"]') !== null)
                        },
                        { count, more },
                        { timeout: 120_000 },
                      )
                      .then(
                        () => true,
                        () => false,
                      ),
                  )
                  if (matched) return
                  const labels = yield* Effect.promise(() =>
                    shot.locator('[data-rail-thread], [data-rail-threads-more]').evaluateAll(tiles => tiles.map(tile => tile.getAttribute('aria-label') ?? '')),
                  )
                  const answer = yield* call('threads.atWork', { includeFailed: true })
                  assert.fail(`${scheme}: ${count} tiles expected, ${labels.length} drawn: ${labels.join(' | ')} · the read: ${JSON.stringify(answer)}`)
                }),
              { discard: true },
            )
          // (d) Nothing runs and nothing waits: the section is no box at all, and the rail is the one without one.
          for (const { shot } of schemePages) yield* foldAway(shot)
          // Whether this checkout draws the section at all: the before pictures come from one that does not.
          const after = (yield* foldedRail(light)).drawn
          const phase = after ? 'after' : 'before'
          // A checkout whose plugin contributes the item and whose rail draws no box for it has broken wiring, not a before.
          const contributes = JSON.stringify(yield* call('ui.contributions', { slot: 'shell.rail-threads' })).includes('threads:rail')
          if (!after && contributes) {
            const state = yield* Effect.promise(() =>
              light.evaluate(() => ({
                expanded: document.querySelector('#sidebar-toggle')?.getAttribute('aria-expanded'),
                rail: document.querySelectorAll('[data-wb-rail="left"]').length,
                below: document.querySelectorAll('[data-wb-rail-below]').length,
                railChildren: [...(document.querySelector('[data-wb-rail="left"]')?.children ?? [])].map(child => child.tagName.toLowerCase()),
              })),
            )
            assert.fail(`the section is contributed and the rail draws no box for it: ${JSON.stringify(state)}`)
          }
          for (const { shot, scheme } of schemePages) {
            const none = yield* foldedRail(shot)
            yield* picture(shot, `rail-none-1280-${scheme}-${phase}`)
            if (!after) continue
            assert.strictEqual(none.tiles.length, 0, `${scheme}: no thread draws a tile`)
            assert.strictEqual(Math.round(none.height), 0, `${scheme}: an empty section takes no room`)
            assert.strictEqual(none.line, '0px', `${scheme}: an empty section draws no line`)
          }
          // The threads every picture below shows: two whose write waits for the person, five whose turn failed, five at
          // work behind a gate. They are made first, so the mode of each is in place before any turn starts.
          const three = [yield* thread(asks[0], false), yield* thread(breaks[0], false), yield* thread(works[0], true)]
          const rest = [yield* thread(asks[1], false)]
          for (const title of breaks.slice(1)) rest.push(yield* thread(title, false))
          for (const title of works.slice(1)) rest.push(yield* thread(title, true))
          // (a) Three threads: one asks, one failed, one works. The read behind every tile is the thread list's own.
          for (const one of three) yield* send(one)
          if (after) yield* tilesAre(3)
          for (const { shot, scheme } of schemePages) {
            const drawn = yield* foldedRail(shot)
            yield* picture(shot, `rail-three-1280-${scheme}-${phase}`)
            if (!after) continue
            assert.strictEqual(drawn.tiles.length, 3, `${scheme}: one tile per thread that runs or needs the person`)
            const labels = yield* Effect.promise(() =>
              shot.locator('[data-rail-thread]').evaluateAll(tiles => tiles.map(tile => tile.getAttribute('aria-label') ?? '')),
            )
            assert.include(labels, `${asks[0]}: Asks to write a file`, `${scheme}: the tile says what it waits for`)
            assert.include(labels, `${breaks[0]}: The last turn failed`, `${scheme}: the tile says the turn failed`)
            assert.include(labels, `${works[0]}: Running a command`, `${scheme}: the tile says what it does`)
          }
          // (b) Twelve of them: four tiles and a `+8`, the fifth tile inside the box the rail bounds. Two ask, five
          // failed and five work, so the tiles name three states rather than the first four threads of one.
          for (const one of rest) yield* send(one)
          if (after) yield* tilesAre(5, '+8')
          for (const { shot, scheme } of schemePages) {
            const listed = yield* foldedRail(shot)
            yield* picture(shot, `rail-twelve-1280-${scheme}-${phase}`)
            if (!after) continue
            assert.strictEqual(listed.tiles.length, 4, `${scheme}: four tiles and the count`)
            if (listed.more !== '+8')
              assert.fail(`${scheme}: the last tile says ${String(listed.more)}, not +8: ${JSON.stringify([...(yield* groupsOf()).entries()])}`)
            assert.isAtMost(listed.lastBottom, listed.bottom + 0.5, `${scheme}: the fifth tile sits inside the box`)
            assert.isAtMost(Math.round(listed.height), 173, `${scheme}: the box is five rows tall`)
          }
          // (c) The tip on a tile: its name and its state, which no colour says.
          if (after) {
            for (const { shot, scheme } of schemePages) {
              yield* Effect.promise(() => shot.locator('[data-rail-thread]').first().hover())
              yield* Effect.promise(() => shot.locator('[data-shell-tip]').first().waitFor({ state: 'visible', timeout: 20_000 }))
              const tip = yield* Effect.promise(() => shot.locator('[data-shell-tip]').first().innerText())
              assert.include(tip, asks[0], `${scheme}: the tip names the thread`)
              assert.include(tip, 'Asks to write a file', `${scheme}: the tip says what it waits for`)
              yield* picture(shot, `rail-tip-1280-${scheme}-${phase}`)
              yield* Effect.promise(() => shot.mouse.move(1, 1))
            }
            // A press runs the row's own command from `threads.atWork`: the thread opens.
            const tile = light.locator('[data-rail-thread]').first()
            const opened = (yield* Effect.promise(() => tile.getAttribute('data-rail-thread'))) ?? ''
            yield* Effect.promise(() => tile.click())
            yield* Effect.promise(() => light.locator(`[data-thread-panel="${opened}"]`).waitFor({ state: 'attached', timeout: 40_000 }))
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, two more pages and twelve threads whose turns it waits for.
      420_000,
    )
  })
})
