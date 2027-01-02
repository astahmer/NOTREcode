import { assert, describe, it } from '@effect/vitest'
import { desktop, openSession, phone, platform, runPageCommand, seeAttached, seeVisible, shootInto } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * What only a real browser shows of the project bubbles and apps (views-and-projects), in one session with one project:
 * their content is `bubbles`'. On a desk: a bubble press brings Threads forward even while another app's view is shown
 * (VP25); an app dragged onto the upper half of another goes before it, the insertion line showing where while the drag is
 * over it, and the order is the layout's, so a saved layout brings it back after it was cleared (VP26); the rail keeps its
 * foot in a short window and the second column is as wide as the rail, right of it (VP8). On a phone: the chip and the
 * pairing strip start on the header title's left edge, as iOS Mail, Linear and Slack start their bar (VP22; red-first, the
 * bubble started at 4 and the glyph at 8 against a title at 16); the Search screen opens on its top whatever scroll it was
 * left on (VP23); targets are 44 px and the lit bubble's pill is a bar.
 *
 * Evidence: `plugins/bubblify/artifacts/project-apps-*`, refreshed with `NOTRECODE_SCREENSHOTS=1`.
 */

const Created = Schema.Struct({ id: Schema.String })
const title = 'Fix the login redirect'

const appsColumn = '[data-project-apps][data-placement="rail"]'
const app = (kind: string) => `${appsColumn} [data-project-app="${kind}"]`

/** Waits until the column's apps are `expected`, in order. */
const seeApps = (page: Page, expected: ReadonlyArray<string>) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        ({ selector, want }) =>
          JSON.stringify([...document.querySelectorAll(selector)].map(node => node.getAttribute('data-project-app'))) === JSON.stringify(want),
        { selector: `${appsColumn} [data-project-app]`, want: [...expected] },
        { timeout: 30_000 },
      )
      .catch(async (error: unknown) => {
        const drawn = await page.locator(`${appsColumn} [data-project-app]`).evaluateAll(nodes => nodes.map(node => node.getAttribute('data-project-app')))
        throw new Error(`the apps are ${JSON.stringify(drawn)}, not ${JSON.stringify(expected)}`, { cause: error })
      }),
  )

const boxOf = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).first().boundingBox()).pipe(
    Effect.flatMap(found => (found === null ? Effect.die(new Error(`${selector} has no box`)) : Effect.succeed(found))),
  )

/** Hides the WebMCP pairing strip the dev page pairs itself with, so the screenshots show the columns. */
const hidePairing = Effect.fn('pairing hide')(function* (page: Page) {
  const strip = page.locator('[data-webmcp-pairing]:not([data-webmcp-hidden="true"])')
  const shown = yield* Effect.promise(() =>
    strip.waitFor({ state: 'visible', timeout: 20_000 }).then(
      () => true,
      () => false,
    ),
  )
  if (!shown) return
  yield* Effect.promise(() => strip.locator('button[aria-label="Hide"]').click())
  yield* Effect.promise(() => strip.waitFor({ state: 'detached', timeout: 20_000 }))
})

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

type Shot = ReturnType<typeof shootInto>

const appsFollowTheirDrag = (page: Page, project: string, shot: Shot) =>
  Effect.gen(function* () {
    yield* runPageCommand({ page, command: 'page.layout.projectscope', input: { on: true } })
    // The registry's order: Pull requests shows the page's project too, and its plugin registers its kinds first, Projects
    // last.
    yield* seeApps(page, ['pull-requests', 'vcs-history', 'threads', 'projects'])
    yield* hidePairing(page)

    // VP25: with VCS shown, a bubble press brings Threads forward.
    yield* Effect.promise(() => page.locator(app('vcs-history')).click())
    yield* seeAttached(page, `${app('vcs-history')}[aria-current="true"]`)
    yield* Effect.promise(() => page.locator(`[data-project-bubble="${project}"]`).click())
    yield* seeAttached(page, `[data-project-apps="${project}"] [data-project-app="threads"][aria-current="true"]`)
    yield* shot(page, 'project-apps-desktop-01-bubble-shows-threads.png')

    // VP26: Threads dragged onto VCS's upper half: the line shows above VCS while over it, then Threads goes first.
    const from = yield* boxOf(page, app('threads'))
    const onto = yield* boxOf(page, app('vcs-history'))
    yield* Effect.promise(async () => {
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
      await page.mouse.down()
      await page.mouse.move(onto.x + onto.width / 2, onto.y + onto.height / 4, { steps: 8 })
    })
    yield* seeAttached(page, `${app('vcs-history')}[data-drop="before"]`)
    yield* shot(page, 'project-apps-desktop-02-dragging.png')
    yield* Effect.promise(() => page.mouse.up())
    yield* seeApps(page, ['pull-requests', 'threads', 'vcs-history', 'projects'])
    yield* shot(page, 'project-apps-desktop-03-reordered.png')
    // The drop wrote the layout, not only the column: the shell carries the layout's order back on the page.
    yield* seeAttached(page, 'html[data-layout-apps=\'["pull-requests","threads","vcs-history","projects"]\']')

    // The order is the layout's: "Apps" is saved with it, "Plain" saved from it then clears it (the registry's order
    // again). A switch keeps the arrangement it leaves in the layout it leaves, so each keeps its own order.
    yield* runPageCommand({ page, command: 'page.layout.preset.save', input: { name: 'Apps' } })
    yield* runPageCommand({ page, command: 'page.layout.preset.save', input: { name: 'Plain' } })
    yield* runPageCommand({ page, command: 'page.layout.apps', input: {} })
    yield* seeApps(page, ['pull-requests', 'vcs-history', 'threads', 'projects'])
    yield* runPageCommand({ page, command: 'page.layout.preset.apply', input: { name: 'Apps' } })
    yield* seeApps(page, ['pull-requests', 'threads', 'vcs-history', 'projects'])
    yield* runPageCommand({ page, command: 'page.layout.preset.apply', input: { name: 'Plain' } })
    yield* seeApps(page, ['pull-requests', 'vcs-history', 'threads', 'projects'])
  })

/** The bubbles scroll inside their half of the rail, so its foot stays in it; the second column hangs on the rail's edge. */
const railKeepsItsShape = (page: Page) =>
  Effect.gen(function* () {
    // QA 2026-12-18: 17 projects pushed the foot (Settings, plugins, the connection) off a short window.
    yield* Effect.promise(() => page.setViewportSize({ width: desktop.width, height: 400 }))
    yield* Effect.promise(() =>
      page.waitForFunction(
        () => {
          const foot = document.querySelector('[data-wb-rail="left"] [data-rail-foot]')?.getBoundingClientRect()
          const rail = document.querySelector('[data-wb-rail="left"]')?.getBoundingClientRect()
          return foot !== undefined && rail !== undefined && foot.height > 0 && foot.bottom <= rail.bottom + 1
        },
        undefined,
        { timeout: 10_000 },
      ),
    )
    yield* Effect.promise(() => page.setViewportSize({ width: desktop.width, height: desktop.height }))
    const rail = yield* boxOf(page, '[data-wb-rail="left"]')
    const column = yield* boxOf(page, appsColumn)
    assert.strictEqual(Math.round(column.width), 60, 'the second column is 60 px wide')
    assert.isAtMost(Math.abs(column.x - (rail.x + rail.width)), 1, 'it starts where the rail ends')
  })

/** The chip's bubble and the pairing glyph start where the header title does, the 16 px spacing step. */
const barSitsOnTheGutter = (page: Page, screen: string) =>
  Effect.gen(function* () {
    const left = (selector: string) => Effect.map(boxOf(page, selector), box => Math.round(box.x))
    assert.strictEqual(yield* left('#thread-title'), 16, `${screen}: the header gutter is the 16 px spacing step`)
    assert.strictEqual(yield* left('[data-scope-chip] [data-part="chip-bubble"]'), 16, `${screen}: the chip's bubble starts there`)
    assert.strictEqual(yield* left('[data-webmcp-pairing] > span:first-child'), 16, `${screen}: the pairing glyph starts there`)
    assert.isAtLeast(Math.round((yield* boxOf(page, '[data-scope-chip]')).height), 44, `${screen}: the chip is a 44 px target`)
  })

const sheetTop = (page: Page) => Effect.promise(() => page.locator('#search-screen').evaluate(node => Math.round(node.scrollTop)))

/** Opened with `opener`, scrolled to its end, closed and opened again, the sheet is on its top. */
const sheetOpensOnItsTop = (page: Page, opener: string, bubble: string) =>
  Effect.gen(function* () {
    yield* click(page, opener)
    yield* seeVisible(page, bubble)
    // The claim is only meaningful on a sheet that scrolls: its threads arrive after its bubbles.
    yield* Effect.promise(() =>
      page.waitForFunction(
        () => {
          const sheet = document.querySelector('#search-screen')
          sheet?.scrollTo({ top: sheet.scrollHeight })
          return sheet !== null && sheet.scrollTop > 0
        },
        undefined,
        { timeout: 10_000 },
      ),
    )
    yield* click(page, '#phone-nav-search')
    yield* seeAttached(page, 'body:not(:has(#search-screen))')
    yield* click(page, opener)
    yield* seeVisible(page, bubble)
    assert.strictEqual(yield* sheetTop(page), 0, `opened from ${opener}: on its top`)
  })

describe('web: the boxes of the project bubbles and apps', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'an app dragged before another keeps that order, the columns hold their widths, and a phone’s bar and sheet sit where they should',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, home, invoke } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const project = path.join(home, '..', 'app')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* invoke('projects.add', { path: project })
          const { id: thread } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title, project }))
          yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: 'The login redirect loops on Safari.' }] })
          yield* invoke('plugins.enable', { id: 'bubblify' })
          const shot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })

          const wide = yield* open(desktop)
          yield* appsFollowTheirDrag(wide, project, shot)
          yield* railKeepsItsShape(wide)
          yield* Effect.promise(() => wide.close())

          const small = yield* open(phone)
          yield* runPageCommand({ page: small, command: 'page.layout.projectscope', input: { on: true } })
          yield* seeVisible(small, '[data-scope-chip=""]', 30_000)
          yield* seeVisible(small, '[data-webmcp-pairing]:not([data-webmcp-hidden="true"])', 30_000)
          yield* barSitsOnTheGutter(small, 'new thread, All')
          yield* click(small, '#phone-nav-threads')
          yield* click(small, `#threads li[data-thread="${thread}"] button`)
          yield* Effect.promise(() => small.locator('#thread-title', { hasText: title }).first().waitFor({ timeout: 20_000 }))
          yield* barSitsOnTheGutter(small, 'open thread, All')

          const bubble = `#search-screen [data-project-bubble="${project}"]`
          yield* sheetOpensOnItsTop(small, '[data-scope-chip]', bubble)
          const pill = yield* boxOf(small, '#search-screen [data-bubblify="row"] [data-part="pill"]')
          assert.deepStrictEqual([Math.round(pill.width), Math.round(pill.height)], [18, 3], 'the lit bubble’s pill is an 18 × 3 bar, not a dot')
          yield* click(small, '#phone-nav-search')
          yield* seeAttached(small, 'body:not(:has(#search-screen))')
          yield* sheetOpensOnItsTop(small, '#phone-nav-search', bubble)

          yield* click(small, bubble)
          yield* seeVisible(small, `[data-scope-chip="${project}"]`, 20_000)
          yield* seeAttached(small, 'body:not(:has(#search-screen))')
          yield* barSitsOnTheGutter(small, 'open thread, project scoped')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // One dev process and Chromium, a drag and three layouts on a desk, then a phone page.
      120_000,
    )
  })
})
