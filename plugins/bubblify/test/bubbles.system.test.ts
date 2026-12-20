import { assert, describe, it } from '@effect/vitest'
import { desktop, notreCli, openSession, phone, platform, runPageCommand, seeAttached, seeText, seeVisible, shootInto } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * The project bubbles on the real dev app (views-and-projects VP8, VP11, VP12, VP18, VP20), the bubblify plugin on and
 * the layout scoping a project, on a scratch home and an ephemeral port.
 *
 * What the browser proves: the layout carries its bubbles, so a saved layout brings back which projects show and their
 * order (a "view" is a saved layout, VP18); on a wide page the project's apps are a second 60 px column beside the rail,
 * on the scoped project's tint; on a phone the thread's bar carries the project chip (All, VP12), and the More sheet holds the
 * bubbles' row above its list, with no project apps (VP20). A view that can be filtered by project (Secrets), opened after
 * a bubble is chosen, opens on that project, on both (VP21).
 *
 * Evidence: `plugins/bubblify/artifacts/`, refreshed with `NOTRECODE_SCREENSHOTS=1`.
 */

/** What `notre docklayout presets get --json` prints, as far as the bubbles go. */
const SavedBubbles = Schema.fromJsonString(
  Schema.Struct({ document: Schema.Struct({ layout: Schema.Struct({ projects: Schema.optionalKey(Schema.Array(Schema.String)) }) }) }),
)

/** Waits until the rail's bubbles are `expected`, in order (`''` is All). */
const seeBubbles = (page: Page, expected: ReadonlyArray<string>) =>
  Effect.promise(() =>
    page.waitForFunction(
      want =>
        JSON.stringify([...document.querySelectorAll('[data-bubblify="rail"] [data-project-bubble]')].map(node => node.getAttribute('data-project-bubble'))) ===
        JSON.stringify(want),
      [...expected],
      { timeout: 30_000 },
    ),
  )

const box = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).first().boundingBox()).pipe(
    Effect.flatMap(found => (found === null ? Effect.die(new Error(`${selector} has no box`)) : Effect.succeed(found))),
  )

/**
 * Hides the WebMCP pairing strip the dev page pairs itself with ("An agent can drive this page"), so the screenshots show
 * the bubbles and the columns, not the pairing. A page that never paired has none to hide.
 */
const hidePairing = Effect.fn('pairing hide')(function* (page: Page) {
  // Hidden, the strip folds into the status bar's chip (`data-webmcp-hidden`): only the open strip over the page counts.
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

describe('web: project bubbles', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the bubbles in a saved layout, draws column 2 beside the rail on a wide page, and the chip and the drawer on a phone',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // The scripted provider answers each seeded thread's one message.
          const { open, pageErrors, home } = yield* openSession(JSON.stringify([{ text: ['Done.'] }, { text: ['Done.'] }]))
          const project = path.join(home, '..', 'app')
          const other = path.join(home, '..', 'lib')
          for (const folder of [project, other]) {
            yield* fs.makeDirectory(folder, { recursive: true })
            yield* notreCli(home, ['projects', 'add', folder])
          }
          // A couple of threads in the project, so the scoped list shows rows rather than an empty state. A thread nothing
          // was sent in is a draft the list folds away: each gets one message.
          for (const [title, message] of [
            ['Fix the login redirect', 'The login redirect loops on Safari.'],
            ['Release notes for 0.4', 'Draft the release notes.'],
          ] as const) {
            const created = yield* notreCli(home, ['threads', 'new', title, '--project', project])
            yield* notreCli(home, ['threads', 'send', created.split('\n')[0]?.trim() ?? '', message])
          }
          // The plugin ships off (VP2): the running server picks the change up as any `notre plugins enable` does.
          yield* notreCli(home, ['plugins', 'enable', 'bubblify'])
          const root = path.resolve(import.meta.dirname, '..', '..', '..')
          const shot = shootInto({ directory: path.join(root, 'plugins', 'bubblify', 'artifacts') })

          const wide = yield* open(desktop)
          // The rail draws the bubbles only once the layout scopes a project (scope off keeps today's rail).
          yield* runPageCommand({ page: wide, command: 'page.layout.projectscope', input: { on: true } })
          yield* seeAttached(wide, '[data-ui-item="bubblify.bubbles"]')
          yield* seeAttached(wide, '[data-project-apps=""][data-placement="rail"] [data-project-app="threads"]')

          // VP18: a layout names its bubbles and their order, and a saved layout keeps them. "Work" shows lib then app; the
          // layout saved from it as "Solo" then drops lib. Switching back to Work brings both back in Work's order, and
          // Solo kept its own change.
          yield* runPageCommand({ page: wide, command: 'page.layout.projects', input: { projects: [other, project] } })
          yield* seeBubbles(wide, ['', other, project])
          yield* runPageCommand({ page: wide, command: 'page.layout.preset.save', input: { name: 'Work' } })
          yield* runPageCommand({ page: wide, command: 'page.layout.preset.save', input: { name: 'Solo' } })
          yield* runPageCommand({ page: wide, command: 'page.layout.projects', input: { projects: [project] } })
          yield* seeBubbles(wide, ['', project])
          yield* runPageCommand({ page: wide, command: 'page.layout.preset.apply', input: { name: 'Work' } })
          yield* seeBubbles(wide, ['', other, project])
          yield* runPageCommand({ page: wide, command: 'page.layout.preset.apply', input: { name: 'Solo' } })
          yield* seeBubbles(wide, ['', project])
          const saved = Schema.decodeUnknownSync(SavedBubbles)(yield* notreCli(home, ['docklayout', 'presets', 'get', 'Work', '--json']))
          assert.deepStrictEqual(saved.document.layout.projects, [other, project], 'the saved layout holds the bubbles, as any channel reads it')
          // Back to every project for the screenshots: the list left out, the rail's order.
          yield* runPageCommand({ page: wide, command: 'page.layout.projects', input: {} })
          yield* seeBubbles(wide, ['', project, other])

          // A short window (or many projects): the bubbles scroll inside their half of the rail, and the rail's foot
          // (Settings, plugins, the connection) stays in it (QA 2026-12-18: 17 projects pushed it off the window).
          yield* Effect.promise(() => wide.setViewportSize({ width: 1280, height: 400 }))
          yield* Effect.promise(() =>
            wide.waitForFunction(
              () => {
                const foot = document.querySelector('[data-wb-rail="left"] [data-rail-foot]')?.getBoundingClientRect()
                const rail = document.querySelector('[data-wb-rail="left"]')?.getBoundingClientRect()
                return foot !== undefined && rail !== undefined && foot.height > 0 && foot.bottom <= rail.bottom + 1
              },
              undefined,
              { timeout: 10_000 },
            ),
          )
          yield* Effect.promise(() => wide.setViewportSize({ width: desktop.width, height: desktop.height }))

          // VP8 (B8): All and the projects head column 1, above its launchers.
          const firstInRail = yield* Effect.promise(() => wide.locator('[data-wb-rail="left"] > *').first().getAttribute('data-rail-projects'))
          assert.strictEqual(firstInRail, 'rail', 'the bubbles are the rail’s first item')
          // VP8: the second column sits right of the 60 px rail, as wide as it, before the list.
          const rail = yield* box(wide, '[data-wb-rail="left"]')
          const column = yield* box(wide, '[data-project-apps][data-placement="rail"]')
          assert.strictEqual(Math.round(column.width), 60, 'the second column is 60 px wide')
          assert.isAtMost(Math.abs(column.x - (rail.x + rail.width)), 1, 'it starts where the rail ends')
          yield* hidePairing(wide)
          yield* shot(wide, 'project-bubbles-desktop-01-columns.png')
          // A press on a project's bubble tints the column with it; the bubble names it, the column shows no name of its own.
          yield* Effect.promise(() => wide.locator(`[data-project-bubble="${project}"]`).click())
          yield* seeAttached(wide, `[data-project-apps="${project}"][data-placement="rail"] [data-project-app="threads"]`)
          assert.strictEqual(yield* Effect.promise(() => wide.locator('[data-project-apps] [data-part="apps-name"]').count()), 0, 'no name above column 2')
          // The project's threads are listed, and the second screenshot shows them.
          yield* seeVisible(wide, '[data-wb-root] >> text="Fix the login redirect" >> nth=0', 30_000)
          yield* shot(wide, 'project-bubbles-desktop-02-project.png')
          // VP21: a view that can be filtered by project, opened now, opens on the chosen one (Secrets reads its config layer).
          yield* runPageCommand({ page: wide, command: 'page.panel.open', input: { kind: 'secrets' } })
          yield* seeAttached(wide, '[data-select-field="secrets-project"]:has-text("app")')
          yield* shot(wide, 'project-bubbles-desktop-03-opens-filtered.png')
          // Back to All, as the phone shows it (VP12).
          yield* Effect.promise(() => wide.locator('[data-project-bubble=""]').click())
          yield* seeAttached(wide, '[data-project-apps=""]')

          const small = yield* open(phone)
          // The phone is a device of its own with its own layout: it scopes a project too (a no-op where it already does).
          yield* runPageCommand({ page: small, command: 'page.layout.projectscope', input: { on: true } })
          // VP11, VP12: the chip over the shown panel names All and opens the More sheet.
          yield* seeVisible(small, '[data-scope-chip=""]', 30_000)
          yield* shot(small, 'project-bubbles-phone-01-thread.png')
          yield* seeText(small, '[data-scope-chip=""] [data-part="chip-name"]', 'All')
          const chip = yield* box(small, '[data-scope-chip=""]')
          assert.isAtLeast(Math.round(chip.height), 44, 'the chip is a 44 px target')
          yield* Effect.promise(() => small.locator('[data-scope-chip=""]').click())
          yield* seeVisible(small, '#sidebar [data-bubblify="row"]', 30_000)
          const order = yield* Effect.promise(() =>
            small.locator('#sidebar [data-drawer-part]').evaluateAll(parts => parts.map(part => part.getAttribute('data-drawer-part'))),
          )
          // The bubbles lead the More sheet; the sheet's own rows (the App group, from the rail's foot) follow. A phone draws
          // no project apps, neither in the sheet nor beside the panel (VP20).
          assert.deepStrictEqual(order, ['projects'])
          assert.strictEqual(yield* Effect.promise(() => small.locator('[data-project-apps]').count()), 0, 'a phone draws no project apps')
          yield* seeAttached(small, '#sidebar [data-sheet-group="app"]')
          // The lit bubble's pill in the row is a bar under it, not a dot.
          const pill = yield* box(small, '#sidebar [data-bubblify="row"] [data-part="pill"]')
          assert.deepStrictEqual([Math.round(pill.width), Math.round(pill.height)], [18, 3], 'the row’s pill is an 18 × 3 bar')
          yield* shot(small, 'project-bubbles-phone-02-drawer.png')
          // VP21 on a phone: a bubble chosen in the More sheet, then a view opened opens on that project.
          yield* Effect.promise(() => small.locator(`#sidebar [data-bubblify="row"] [data-project-bubble="${other}"]`).click())
          yield* seeAttached(small, `[data-scope-chip="${other}"]`)
          yield* Effect.promise(() => small.keyboard.press('Escape'))
          yield* runPageCommand({ page: small, command: 'page.panel.open', input: { kind: 'secrets' } })
          yield* seeVisible(small, '[data-select-field="secrets-project"]:has-text("lib")')
          yield* shot(small, 'project-bubbles-phone-03-opens-filtered.png')
          assert.deepStrictEqual(pageErrors, [])
        }),
      300_000,
    )
  })
})
