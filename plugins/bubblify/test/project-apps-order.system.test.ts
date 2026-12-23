import { assert, describe, it } from '@effect/vitest'
import { desktop, notreCli, openSession, platform, runPageCommand, seeAttached, shootInto } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The project's apps on the real dev app (views-and-projects VP25, VP26), the bubblify plugin on and the layout scoping
 * a project, on a scratch home and an ephemeral port.
 *
 * What the browser proves: a bubble press brings Threads forward even while another app's view is shown (VP25); an app
 * dragged onto the upper half of another goes before it, the insertion line showing where while the drag is over it, and
 * the order is the layout's, so a saved layout brings it back after it was cleared (VP26).
 *
 * Evidence: `plugins/bubblify/artifacts/project-apps-*`, refreshed with `NOTRECODE_SCREENSHOTS=1`.
 */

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

const centre = (page: Page, selector: string) =>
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

describe('web: the project apps', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a bubble press shows Threads, and an app dragged before another keeps that order in the layout',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, home } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const project = path.join(home, '..', 'app')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* notreCli(home, ['projects', 'add', project])
          const created = yield* notreCli(home, ['threads', 'new', 'Fix the login redirect', '--project', project])
          yield* notreCli(home, ['threads', 'send', created.split('\n')[0]?.trim() ?? '', 'The login redirect loops on Safari.'])
          yield* notreCli(home, ['plugins', 'enable', 'bubblify'])
          const root = path.resolve(import.meta.dirname, '..', '..', '..')
          const shot = shootInto({ directory: path.join(root, 'plugins', 'bubblify', 'artifacts') })

          const wide = yield* open(desktop)
          yield* runPageCommand({ page: wide, command: 'page.layout.projectscope', input: { on: true } })
          // The registry's order: VCS history's plugin registers its kinds first.
          yield* seeApps(wide, ['vcs-history', 'threads'])
          yield* hidePairing(wide)

          // VP25: with VCS shown, a bubble press brings Threads forward.
          yield* Effect.promise(() => wide.locator(app('vcs-history')).click())
          yield* seeAttached(wide, `${app('vcs-history')}[aria-current="true"]`)
          yield* Effect.promise(() => wide.locator(`[data-project-bubble="${project}"]`).click())
          yield* seeAttached(wide, `[data-project-apps="${project}"] [data-project-app="threads"][aria-current="true"]`)
          yield* shot(wide, 'project-apps-desktop-01-bubble-shows-threads.png')

          // VP26: Threads dragged onto VCS's upper half: the line shows above VCS while over it, then Threads goes first.
          const from = yield* centre(wide, app('threads'))
          const onto = yield* centre(wide, app('vcs-history'))
          yield* Effect.promise(async () => {
            await wide.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
            await wide.mouse.down()
            await wide.mouse.move(onto.x + onto.width / 2, onto.y + onto.height / 4, { steps: 8 })
          })
          yield* seeAttached(wide, `${app('vcs-history')}[data-drop="before"]`)
          yield* shot(wide, 'project-apps-desktop-02-dragging.png')
          yield* Effect.promise(() => wide.mouse.up())
          yield* seeApps(wide, ['threads', 'vcs-history'])
          yield* shot(wide, 'project-apps-desktop-03-reordered.png')
          // The drop wrote the layout, not only the column: the shell carries the layout's order back on the page.
          yield* seeAttached(wide, 'html[data-layout-apps=\'["threads","vcs-history"]\']')

          // The order is the layout's: "Apps" is saved with it, "Plain" saved from it then clears it (the registry's order
          // again). A switch keeps the arrangement it leaves in the layout it leaves, so each keeps its own order.
          yield* runPageCommand({ page: wide, command: 'page.layout.preset.save', input: { name: 'Apps' } })
          yield* runPageCommand({ page: wide, command: 'page.layout.preset.save', input: { name: 'Plain' } })
          yield* runPageCommand({ page: wide, command: 'page.layout.apps', input: {} })
          yield* seeApps(wide, ['vcs-history', 'threads'])
          yield* runPageCommand({ page: wide, command: 'page.layout.preset.apply', input: { name: 'Apps' } })
          yield* seeApps(wide, ['threads', 'vcs-history'])
          yield* runPageCommand({ page: wide, command: 'page.layout.preset.apply', input: { name: 'Plain' } })
          yield* seeApps(wide, ['vcs-history', 'threads'])
          assert.deepStrictEqual(pageErrors, [])
        }),
      300_000,
    )
  })
})
