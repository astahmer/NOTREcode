import { assert, describe, it } from '@effect/vitest'
import { desktop, liveTimeout, notreCli, openLiveSession, platform, runPageCommand, seeAttached, seeGone, seeVisible } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The bubblify plugin off and on (views-and-projects VP1, VP2, golden rule 1): off (a fresh install), today's shell
 * with no bubble; on, the bubbles once the layout scopes a project; off again, today's shell back. Each is a page booted
 * fresh on one scratch home and an ephemeral port, after the plugin was switched with `notre plugins enable|disable` as
 * a person does.
 */

/** The page's plugin contributions are read: a composer's model picker is drawn from them, whatever else is on. */
const settled = (page: Page) => seeAttached(page, '[data-ui-item="models.picker"]')

/** Bubblify's parts: the bubble column, the project's apps and the phone chip. */
const scopeItems = '[data-ui-item^="bubblify."]'

const drawnCount = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

describe('web: project bubbles, the plugin off and on', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'boots without the plugin, with it, and without it again, showing the bubbles only while it is on',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, home } = yield* openLiveSession('[]')
          const project = path.join(home, '..', 'combos-app')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* notreCli(home, ['projects', 'add', project])

          // Off (VP2, a fresh install): today's shell, no bubbles.
          const off = yield* open(desktop)
          yield* settled(off)
          yield* seeGone(off, scopeItems)
          assert.strictEqual(yield* drawnCount(off, '[data-project-bubble]'), 0, 'off: no bubble')

          // On: the bubbles once the layout scopes a project (scope off keeps today's rail).
          yield* notreCli(home, ['plugins', 'enable', 'bubblify'])
          const on = yield* open(desktop)
          yield* settled(on)
          yield* runPageCommand({ page: on, command: 'page.layout.projectscope', input: { on: true } })
          yield* seeAttached(on, '[data-ui-item="bubblify.bubbles"]')
          yield* seeVisible(on, `[data-project-bubble="${project}"]`, 30_000)

          // Off again: the layout still scopes a project, but nothing draws the bubbles and the page boots as today's.
          yield* notreCli(home, ['plugins', 'disable', 'bubblify'])
          const again = yield* open(desktop)
          yield* settled(again)
          yield* seeGone(again, scopeItems)
          assert.strictEqual(yield* drawnCount(again, '[data-project-bubble]'), 0, 'off again: no bubble')
          assert.isFalse(
            yield* Effect.promise(() => again.evaluate(() => document.documentElement.hasAttribute('data-scoped-project'))),
            'no view follows a scoped project the page cannot show',
          )

          assert.deepStrictEqual(pageErrors, [])
        }),
      liveTimeout,
    )
  })
})
