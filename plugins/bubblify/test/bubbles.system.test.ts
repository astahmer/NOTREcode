import { assert, describe, it } from '@effect/vitest'
import {
  desktop,
  liveTimeout,
  openLiveSession,
  phone,
  platform,
  runPageCommand,
  seeAttached,
  seeText,
  seeVisible,
  shootInto,
} from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * The project bubbles on the real dev app (views-and-projects VP8, VP11, VP12, VP18, VP20), the bubblify plugin on and
 * the layout scoping a project, on a scratch home and an ephemeral port.
 *
 * What it proves: the layout carries its bubbles, so a saved layout brings back which projects show and their
 * order (a "view" is a saved layout, VP18); on a wide page the project's apps are a second column beside the rail,
 * on the scoped project's tint; on a phone the thread's bar carries the project chip (All, VP12), and the Search screen holds the
 * bubbles' row above its list, with no project apps (VP20), stays for a bubble's menu and goes once a project is chosen
 * (VP23). A view that can be filtered by project (Secrets), opened after a bubble is chosen, opens on that project, on
 * both (VP21). Where all this sits is `boxes`'.
 *
 * Evidence: `plugins/bubblify/artifacts/`, refreshed with `NOTRECODE_SCREENSHOTS=1`.
 */

/** What `docklayout.presets.get` answers, as far as the bubbles go. */
const SavedBubbles = Schema.Struct({ document: Schema.Struct({ layout: Schema.Struct({ projects: Schema.optionalKey(Schema.Array(Schema.String)) }) }) })
const Created = Schema.Struct({ id: Schema.String })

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

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

describe('web: project bubbles', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the bubbles in a saved layout, draws column 2 beside the rail on a wide page, and the chip and the Search screen on a phone',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // The scripted provider answers each seeded thread's one message.
          const { open, pageErrors, home, invoke } = yield* openLiveSession(JSON.stringify([{ text: ['Done.'] }, { text: ['Done.'] }]))
          const project = path.join(home, '..', 'app')
          const other = path.join(home, '..', 'lib')
          for (const folder of [project, other]) {
            yield* fs.makeDirectory(folder, { recursive: true })
            yield* invoke('projects.add', { path: folder })
          }
          // A couple of threads in the project, so the scoped list shows rows rather than an empty state. A thread nothing
          // was sent in is a draft the list folds away: each gets one message.
          for (const [title, message] of [
            ['Fix the login redirect', 'The login redirect loops on Safari.'],
            ['Release notes for 0.4', 'Draft the release notes.'],
          ] as const) {
            const { id: thread } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title, project }))
            yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: message }] })
          }
          yield* invoke('plugins.enable', { id: 'bubblify' })
          const shot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })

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
          const saved = yield* Schema.decodeUnknownEffect(SavedBubbles)(yield* invoke('docklayout.presets.get', { name: 'Work' }))
          assert.deepStrictEqual(saved.document.layout.projects, [other, project], 'the saved layout holds the bubbles, as any channel reads it')
          // Back to every project for the screenshots: the list left out, the rail's order.
          yield* runPageCommand({ page: wide, command: 'page.layout.projects', input: {} })
          yield* seeBubbles(wide, ['', project, other])

          // VP8 (B8): All and the projects head column 1, above its launchers.
          const firstInRail = yield* Effect.promise(() => wide.locator('[data-wb-rail="left"] > *').first().getAttribute('data-rail-projects'))
          assert.strictEqual(firstInRail, 'rail', 'the bubbles are the rail’s first item')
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
          // VP11, VP12: the chip over the shown panel names All and opens the Search screen.
          yield* seeVisible(small, '[data-scope-chip=""]', 30_000)
          yield* shot(small, 'project-bubbles-phone-01-thread.png')
          yield* seeText(small, '[data-scope-chip=""] [data-part="chip-name"]', 'All')
          yield* Effect.promise(() => small.locator('[data-scope-chip=""]').click())
          yield* seeVisible(small, '#search-screen [data-bubblify="row"]', 30_000)
          // The bubbles lead the Search screen; its App group follows the tiles. A phone draws no project apps, neither on
          // the screen nor beside the panel (VP20).
          yield* seeAttached(small, '#search-screen [data-rail-projects] [data-bubblify="row"]')
          assert.strictEqual(yield* Effect.promise(() => small.locator('[data-project-apps]').count()), 0, 'a phone draws no project apps')
          yield* seeAttached(small, '#search-screen [data-sheet-group="app"]')
          yield* shot(small, 'project-bubbles-phone-02-search.png')
          // VP23: a bubble's long press (its context menu) chooses nothing, so the sheet stays.
          const bubble = `#search-screen [data-bubblify="row"] [data-project-bubble="${other}"]`
          yield* Effect.promise(() => small.locator(bubble).dispatchEvent('contextmenu'))
          yield* seeAttached(small, `${bubble}[aria-expanded="true"]`)
          yield* seeAttached(small, '#search-screen')
          yield* Effect.promise(() => small.keyboard.press('Escape'))
          yield* seeAttached(small, `${bubble}[aria-expanded="false"]`)
          yield* seeVisible(small, bubble)
          // VP23, VP21: a bubble chosen on the Search screen scopes the page and puts the sheet away, as All does.
          yield* click(small, bubble)
          yield* seeAttached(small, `[data-scope-chip="${other}"]`)
          yield* seeAttached(small, 'body:not(:has(#search-screen))')
          yield* click(small, '[data-scope-chip]')
          yield* click(small, '#search-screen [data-project-bubble=""]')
          yield* seeAttached(small, '[data-scope-chip=""]')
          yield* seeAttached(small, 'body:not(:has(#search-screen))')
          yield* click(small, '[data-scope-chip]')
          yield* click(small, bubble)
          yield* seeAttached(small, `[data-scope-chip="${other}"]`)
          // A view opened now opens on that project.
          yield* runPageCommand({ page: small, command: 'page.panel.open', input: { kind: 'secrets' } })
          yield* seeVisible(small, '[data-select-field="secrets-project"]:has-text("lib")')
          yield* shot(small, 'project-bubbles-phone-03-opens-filtered.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
