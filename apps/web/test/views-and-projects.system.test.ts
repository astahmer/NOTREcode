import { assert, describe, it } from '@effect/vitest'
import {
  desktop,
  fill,
  modKey,
  notreCli,
  openSession,
  phone,
  platform,
  pressKey,
  runPageCommand,
  seeAttached,
  seeText,
  seeVisible,
  shootInto,
} from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Views and project scope on the real dev app (views-and-projects VP8, VP11, VP12), both plugins on, two views, project
 * scope on, on a scratch home and an ephemeral port.
 *
 * What the browser proves: on a wide page the project's apps are a second 60 px column beside the rail, on the scoped
 * project's tint; on a phone the view bar is only its 6 px stripe in the active view's colour, the thread's bar carries
 * the project chip (All, VP12), and the menu holds the views as buttons, the bubbles' row and the project's apps above the
 * list.
 *
 * Evidence: `apps/web/artifacts/views-and-projects/`, refreshed with `NOTRECODE_SCREENSHOTS=1`.
 */

/** Runs a palette row by its words, as a person does: the views' own commands are a person's, not a paired tool's. */
const palette = Effect.fn('palette run')(function* (page: Page, query: string) {
  yield* pressKey(page, `${modKey}+k`)
  yield* seeVisible(page, '#palette-input', 20_000)
  yield* fill(page, '#palette-input', query)
  yield* seeVisible(page, `#palette-list [role="option"]:has-text("${query}")`, 20_000)
  yield* Effect.promise(() => page.locator(`#palette-list [role="option"]:has-text("${query}")`).first().click())
})

const box = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).first().boundingBox()).pipe(
    Effect.flatMap(found => (found === null ? Effect.die(new Error(`${selector} has no box`)) : Effect.succeed(found))),
  )

const style = (page: Page, selector: string, property: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate((node, name) => getComputedStyle(node).getPropertyValue(name), property),
  )

describe('web: views and project scope', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws column 2 beside the rail on a wide page, and the stripe, the chip and the drawer on a phone',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, home } = yield* openSession('[]')
          const project = path.join(home, '..', 'app')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* notreCli(home, ['projects', 'add', project])
          // Both plugins ship off (VP2): the running server picks the change up as any `notre plugins enable` does.
          yield* notreCli(home, ['plugins', 'enable', 'project-scope'])
          yield* notreCli(home, ['plugins', 'enable', 'views'])
          const root = path.resolve(import.meta.dirname, '..', '..', '..')
          const shot = shootInto({ directory: path.join(root, 'apps', 'web', 'artifacts', 'views-and-projects') })

          const wide = yield* open(desktop)
          // Project scope first, so both views' layouts carry it (a new view copies the active one's layout).
          yield* seeAttached(wide, '[data-ui-item="project-scope.bubbles"]')
          yield* runPageCommand({ page: wide, command: 'page.layout.projectscope', input: { on: true } })
          yield* seeText(wide, '[data-project-apps=""] [data-part="apps-name"]', 'All')
          yield* palette(wide, 'Turn views on')
          yield* seeAttached(wide, '[data-view-bar] [data-view-tab]')
          yield* Effect.promise(() => wide.locator('[data-view-add]').click())
          yield* seeAttached(wide, '[data-view-tab="view-2"][aria-selected="true"]')
          yield* seeText(wide, '[data-project-apps=""] [data-part="apps-name"]', 'All')
          // VP8: the second column sits right of the 60 px rail, as wide as it, before the list.
          const rail = yield* box(wide, '[data-wb-rail="left"]')
          const column = yield* box(wide, '[data-project-apps][data-placement="rail"]')
          assert.strictEqual(Math.round(column.width), 60, 'the second column is 60 px wide')
          assert.isAtMost(Math.abs(column.x - (rail.x + rail.width)), 1, 'it starts where the rail ends')
          yield* shot(wide, 'views-and-projects-desktop-01-columns.png')
          // A press on a project's bubble tints the column with it and names it on top.
          yield* Effect.promise(() => wide.locator(`[data-project-bubble="${project}"]`).click())
          yield* seeText(wide, `[data-project-apps="${project}"] [data-part="apps-name"]`, 'app')
          yield* shot(wide, 'views-and-projects-desktop-02-project.png')
          // Back to All, as the phone shows it (VP12).
          yield* Effect.promise(() => wide.locator('[data-project-bubble=""]').click())
          yield* seeAttached(wide, '[data-project-apps=""]')
          const stripeColor = yield* style(wide, '[data-view-stripe]', 'background-color')

          const small = yield* open(phone)
          yield* seeAttached(small, '[data-view-stripe]')
          // VP11: no tabs, only the stripe, 6 px of the active view's colour.
          assert.isFalse(yield* Effect.promise(() => small.locator('[data-view-bar] [role="tablist"]').isVisible()), 'a phone draws no view tabs')
          const stripe = yield* box(small, '[data-view-stripe]')
          assert.strictEqual(Math.round(stripe.height), 6, 'the phone stripe is 6 px')
          assert.strictEqual(yield* style(small, '[data-view-stripe]', 'background-color'), stripeColor, 'in the active view’s colour')
          // VP11, VP12: the chip under the tabs names All and opens the menu.
          yield* seeVisible(small, '[data-scope-chip=""]', 30_000)
          yield* shot(small, 'views-and-projects-phone-01-thread.png')
          yield* seeText(small, '[data-scope-chip=""] [data-part="chip-bubble"]', 'All')
          yield* Effect.promise(() => small.locator('[data-scope-chip=""]').click())
          yield* seeVisible(small, '#sidebar [data-view-drawer]', 30_000)
          yield* seeVisible(small, '#sidebar [data-project-scope="row"]')
          yield* seeVisible(small, '#sidebar [data-project-apps][data-placement="drawer"]')
          const order = yield* Effect.promise(() =>
            small.locator('#sidebar [data-drawer-part]').evaluateAll(parts => parts.map(part => part.getAttribute('data-drawer-part'))),
          )
          assert.deepStrictEqual(order, ['views', 'projects', 'apps', 'actions', 'list', 'foot'])
          const choice = yield* box(small, '#sidebar [data-view-choice]')
          assert.isAtLeast(Math.round(choice.height), 44, 'a view button is a 44 px target')
          yield* shot(small, 'views-and-projects-phone-02-drawer.png')
          assert.deepStrictEqual(pageErrors, [])
        }),
      300_000,
    )
  })
})
