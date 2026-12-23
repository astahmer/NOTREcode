import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { platform, pressKey, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The palette's one scope control on the running page: the chip names the list, its menu offers every scope the plugins
 * contribute (the tab strip became one chip on 2026-12-14), and a typed prefix picks a scope and Backspace returns to
 * Everything. The scopes' own contribution and the Files scope that needs a thread are covered by the palette's scenes
 * (`palette.effect.test.ts`) and by the capture run.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const menuChoices = (page: import('@playwright/test').Page) =>
  Effect.promise(() => page.locator('#palette-scope-menu [role="option"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-value'))))

describe('web: the palette’s scope chip on the running page', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'names Everything, lists the scopes its plugins contribute, and takes a typed prefix',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(desktop)
          yield* seeAttached(page, '#message-draft')
          yield* Effect.promise(() => page.locator('#sidebar-palette').click())
          yield* seeAttached(page, '#palette-input')
          yield* seeText(page, '#palette-scope', 'Everything')

          // The scopes arrive with the first read: the menu fills once it answers.
          yield* Effect.promise(() => page.evaluate(() => document.querySelector<HTMLElement>('#palette-scope')?.click()))
          yield* seeAttached(page, '#palette-scope-menu')
          yield* seeAttached(page, '#palette-scope-menu [data-value="scope-choice:threads.threads"]')
          const choices = yield* menuChoices(page)
          assert.include(choices, 'scope-choice:threads.threads')
          assert.include(choices, 'scope-choice:>')

          // Escape closes the menu before the palette; a typed prefix picks a scope without it, Backspace comes back.
          yield* pressKey(page, 'Escape')
          yield* Effect.promise(() => page.locator('#palette-scope-menu').waitFor({ state: 'detached', timeout: 5_000 }))
          yield* Effect.promise(() => page.locator('#palette-input').fill(''))
          yield* Effect.promise(() => page.keyboard.type('t:'))
          yield* seeText(page, '#palette-scope', 'Threads')
          yield* pressKey(page, 'Backspace')
          yield* seeText(page, '#palette-scope', 'Everything')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
