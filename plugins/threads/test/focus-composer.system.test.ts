import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, openSession, platform, press, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Focus panel's one-row composer (plans/work/web-thread-ux.md RM-7) in a real browser, since a style rule alone hides
 * its controls: they go when the message box is left empty, and come back with the focus or a draft.
 * `apps/web/test/focus.system.test.ts` proves the rest of Focus panel without a browser.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/focus/{desktop,phone}-01-focus.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify([
  {
    text: [
      'The release has three parts, and only the last one can fail.',
      '\n\nThe build is the same as yesterday, so it comes from the cache. The migration adds one column and takes no lock.',
      '\n\nThe rollout is the part to watch: it moves one machine at a time and stops by itself when a health check fails twice.',
      '\n\nStart it whenever you like.',
    ],
  },
])

describe("web: focus panel's composer", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(viewports)(
      '$name: one row until it is focused or holds a draft',
      viewport =>
        Effect.gen(function* () {
          const { open, pageErrors, paths } = yield* openSession(script, { artifacts: `${import.meta.dirname}/../artifacts` })
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.makeDirectory(path.join(paths.artifacts, 'focus'), { recursive: true })
          const page = yield* open(viewport)
          yield* fill(page, '#message-draft', 'What can go wrong with the release?')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Start it whenever you like.')
          yield* seeGone(page, '#interrupt')

          const draft = page.locator('#message-draft')
          const controls = page.locator('[data-part="composer-bar"]')
          const card = page.locator('[data-part="composer-card"]')
          const cardHeight = Effect.promise(() => card.evaluate(element => element.getBoundingClientRect().height))

          // Left with nothing in it, so the height is the unfocused box's.
          yield* Effect.promise(() => draft.blur())
          const whole = yield* cardHeight
          yield* Effect.promise(() => page.keyboard.press(globalThis.process.platform === 'darwin' ? 'Meta+k' : 'Control+k'))
          yield* fill(page, '#palette-input', 'Focus panel')
          yield* seeText(page, viewport.touch === true ? '#palette-list' : '#palette', 'Focus panel')
          yield* press(page, '#palette-input', 'Enter')
          yield* seeVisible(page, '[data-wb-root][data-wb-focus]')
          // A closing palette gives the focus to the message box when nothing else had it, except on a phone (its keyboard
          // would open): the box is left again, once the focus is there.
          if (viewport.touch !== true) {
            yield* seeVisible(page, '#message-draft:focus')
            yield* Effect.promise(() => draft.blur())
          }

          yield* Effect.promise(() => controls.waitFor({ state: 'hidden' }))
          yield* seeGone(page, '[data-loading]')
          assert.isBelow(yield* cardHeight, whole, 'the message box is lower without its controls')
          yield* paths.shoot(page, `focus/${viewport.name}-01-focus.png`)

          yield* Effect.promise(() => draft.focus())
          yield* Effect.promise(() => controls.waitFor({ state: 'visible' }))
          yield* Effect.promise(() => page.keyboard.type('Half a thought'))
          yield* seeVisible(page, '[data-holds-draft]')
          yield* Effect.promise(() => draft.blur())
          assert.isTrue(yield* Effect.promise(() => controls.isVisible()), 'a draft keeps the controls that send it')

          yield* Effect.promise(() => draft.fill(''))
          yield* Effect.promise(() => draft.blur())
          yield* Effect.promise(() => controls.waitFor({ state: 'hidden' }))
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, and one scripted turn.
      120_000,
    )
  })
})
