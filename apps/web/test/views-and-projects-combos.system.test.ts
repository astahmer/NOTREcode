import { assert, describe, it } from '@effect/vitest'
import { desktop, notreCli, openSession, platform, runPageCommand, seeAttached, seeGone, seeVisible } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The four combinations of views and project scope (views-and-projects VP1, V7): neither plugin (today's shell), views
 * only, project scope only, both. Each is a page booted fresh on one scratch home and an ephemeral port, after the
 * plugins were switched with `notre plugins enable|disable` as a person does; each shows the parts of the plugins on and
 * none of the others. The last row turns views off again, so it also proves the shell goes back to today's bar.
 */

/** The page's plugin contributions are read: a composer's model picker is drawn from them, whatever else is on. */
const settled = (page: Page) => seeAttached(page, '[data-ui-item="models.picker"]')

/** Views' parts: the bar's region (a region nothing fills draws nothing) and its tabs. */
const viewBarRegion = '[data-ui-region="shell.view-bar"]'
const viewTab = '[data-view-bar] [data-view-tab]'
/** Project scope's parts: the bubble column and the project's apps. */
const scopeItems = '[data-ui-item^="project-scope."]'

const drawnCount = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

describe('web: views and project scope, each combination', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'boots with neither, views only, both, and project scope only, showing only the parts switched on',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, home } = yield* openSession('[]')
          const project = path.join(home, '..', 'combos-app')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* notreCli(home, ['projects', 'add', project])

          // Neither (VP2, a fresh install): today's shell, no view bar, no bubbles.
          const neither = yield* open(desktop)
          yield* settled(neither)
          yield* seeGone(neither, viewBarRegion)
          yield* seeGone(neither, scopeItems)
          assert.strictEqual(yield* drawnCount(neither, '[data-project-bubble]'), 0, 'neither: no bubble')

          // Views only: the bar shows its tabs, project scope draws nothing.
          yield* notreCli(home, ['plugins', 'enable', 'views'])
          yield* notreCli(home, ['views', 'enable'])
          const views = yield* open(desktop)
          yield* settled(views)
          yield* seeAttached(views, viewTab)
          yield* seeGone(views, scopeItems)
          assert.strictEqual(yield* drawnCount(views, '[data-project-bubble]'), 0, 'views only: no bubble')

          // Both: the bar and the bubbles.
          yield* notreCli(home, ['plugins', 'enable', 'project-scope'])
          const both = yield* open(desktop)
          yield* settled(both)
          yield* seeAttached(both, viewTab)
          yield* runPageCommand({ page: both, command: 'page.layout.projectscope', input: { on: true } })
          // The rail draws the bubbles only while the layout scopes a project (scope off keeps today's rail).
          yield* seeAttached(both, '[data-ui-item="project-scope.bubbles"]')
          yield* seeVisible(both, `[data-project-bubble="${project}"]`, 30_000)

          // Project scope only: the views plugin off, the bar's region is gone, the bubbles stay.
          yield* notreCli(home, ['plugins', 'disable', 'views'])
          const scope = yield* open(desktop)
          yield* settled(scope)
          yield* seeGone(scope, viewBarRegion)
          yield* runPageCommand({ page: scope, command: 'page.layout.projectscope', input: { on: true } })
          // The rail draws the bubbles only while the layout scopes a project (scope off keeps today's rail).
          yield* seeAttached(scope, '[data-ui-item="project-scope.bubbles"]')
          yield* seeVisible(scope, `[data-project-bubble="${project}"]`, 30_000)
          assert.strictEqual(yield* drawnCount(scope, '[data-view-tab]'), 0, 'project scope only: no view tab')

          assert.deepStrictEqual(pageErrors, [])
        }),
      300_000,
    )
  })
})
