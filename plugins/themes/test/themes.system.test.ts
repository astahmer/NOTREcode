import { assert, describe, it } from '@effect/vitest'
import { ThemeColors } from '@notrecode/design/theme'
import { themeCatalog } from '@notrecode/themes'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { openMenu, openSession, pickOption, platform, seeAttached, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Settings › Appearance's theme picker (owner round 20 item 9, dshfiles' Appearance presets and gallery): every built-in
 * and contributed theme as a card with a light | dark preview; picking one paints its colours at once, draws its
 * decoration behind the conversation, holding still until Motion is on, and a reload paints it again. Screenshots:
 * `plugins/themes/artifacts/` (`NOTRECODE_SCREENSHOTS=1`).
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const panel = '[data-settings-panel]'

/** Wait for the theme list in General’s Appearance section. */
const openThemes = (page: Page) =>
  Effect.gen(function* () {
    yield* seeVisible(page, `${panel} [data-theme-name="default"]`, 20_000)
  })

const openAppearance = <E = never, R = never>(page: Page, viewport: Viewport, folded: Effect.Effect<void, E, R> = Effect.void) =>
  Effect.gen(function* () {
    yield* openMenu(page, viewport)
    yield* Effect.promise(() => page.getByRole('button', { name: 'Settings', exact: true }).click())
    yield* seeVisible(page, `${panel} [role="tablist"][aria-label="Settings sections"]`, 20_000)
    if (viewport.touch === true) yield* Effect.promise(() => page.locator(`${panel} [data-settings-section="general"]`).click())
    yield* seeVisible(page, `${panel} [data-theme-name="default"]`, 20_000)
    yield* Effect.promise(() => page.locator(`${panel} [data-theme-name="default"]`).evaluate(fold => fold.scrollIntoView({ block: 'center' })))
    yield* folded
    yield* openThemes(page)
  })

const pick = (page: Page, name: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator(`${panel} [data-theme-name="${name}"]`).click())
    yield* seeAttached(page, `${panel} [data-theme-name="${name}"][aria-checked="true"]`)
    yield* Effect.promise(() => page.waitForFunction(id => document.documentElement.dataset['theme'] === id, name))
  })

/** Waits until `<html>` paints `variable` as `value`: a contributed theme's rules land once its entry is read. */
const seePainted = (page: Page, variable: string, value: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      ([name, want]) =>
        getComputedStyle(document.documentElement)
          .getPropertyValue(name ?? '')
          .trim() === want,
      [variable, value],
      {
        timeout: 20_000,
      },
    ),
  )

const expected = (id: string, scheme: 'light' | 'dark') => {
  const colors = themeCatalog.find(theme => theme.id === id)?.[scheme]?.colors
  if (colors === undefined) throw new Error(`${id} has no ${scheme} scheme`)
  return ThemeColors.semantic({ scheme, roles: colors })
}

describe('Settings › Appearance themes', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'offers every theme with a preview, paints the picked one with its decoration at rest, and keeps it on reload',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]', {
            env: { NOTRECODE_WEB_SETTINGS_OPENS_IN: 'tab' },
            artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* (yield* FileSystem.FileSystem).makeDirectory(paths.artifacts, { recursive: true })
          const page = yield* open(desktop)
          const shoot = (name: string) => paths.shoot(page, `themes-desktop-${name}.png`)
          yield* openAppearance(page, desktop, shoot('00-appearance-folded'))

          // Every built-in and contributed theme is a card; a theme made for one scheme previews only that one.
          yield* seeAttached(page, `${panel} [data-theme-name="koi-pond"]`)
          const cards = yield* Effect.promise(() => page.locator(`${panel} [data-theme-name][role="radio"]`).count())
          assert.strictEqual(cards, 3 + themeCatalog.length)
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${panel} [data-theme-name="night-reef"] [data-theme-preview]`).count()), 1)
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${panel} [data-theme-name="dracula"] [data-theme-preview]`).count()), 2)
          yield* seeAttached(page, `${panel} [data-theme-name="default"][aria-checked="true"]`)

          // Koi Pond in light: its colours at once, its picture behind the conversation, nothing moving.
          yield* Effect.promise(() => page.locator(`${panel} [data-theme-mode="light"]`).click())
          yield* pick(page, 'koi-pond')
          yield* seePainted(page, '--notre-color-bg', expected('koi-pond', 'light').bg)
          yield* seePainted(page, '--notre-color-fg-subtle', expected('koi-pond', 'light')['fg-subtle'])
          yield* seeAttached(page, '#notre-theme-decoration [data-theme-scene="koi-pond"]')
          yield* seeAttached(page, 'html[data-decorated]')
          yield* Effect.promise(() => page.locator(`${panel} [data-theme-name="koi-pond"]`).scrollIntoViewIfNeeded())
          yield* Effect.promise(() => page.mouse.move(0, 0))
          yield* shoot('01-koi-pond-light')
          // The picture shows through the conversation's pane only. A new thread lays no fading band over it (owner round
          // 40: dshfiles' blurred hero band read as a smudge): the composer card is its own surface, and the chips under
          // it sit on a small one.
          yield* Effect.promise(() => page.locator('[role="tab"]:has-text("New thread")').first().click())
          yield* seeVisible(page, '[data-thread-panel]', 20_000)
          const surfaces = yield* Effect.promise(() =>
            page.evaluate(() => ({
              bands: [...document.querySelectorAll('[data-thread-panel] *')].filter(element => {
                const band = getComputedStyle(element, '::before')
                return !['none', 'normal'].includes(band.content) && band.maskImage !== 'none'
              }).length,
              chips: getComputedStyle(document.querySelector('[data-thread-panel] [data-part="start-bar-row"]') ?? document.body).backgroundColor,
            })),
          )
          assert.strictEqual(surfaces.bands, 0, 'no fading band over the picture')
          assert.notInclude(['rgba(0, 0, 0, 0)', 'transparent'], surfaces.chips, 'the chips under the composer sit on a surface')
          yield* shoot('02-koi-pond-thread')
          yield* Effect.promise(() => page.locator('[role="tab"]:has-text("Settings")').first().click())
          yield* openThemes(page)

          // Night Reef in dark: its scene at rest (its reduced-motion rules applied always) while Motion is off.
          yield* Effect.promise(() => page.locator(`${panel} [data-theme-mode="dark"]`).click())
          yield* pick(page, 'night-reef')
          yield* seePainted(page, '--notre-color-bg', expected('night-reef', 'dark').bg)
          yield* seeAttached(page, '#notre-theme-decoration img[data-theme-scene="night-reef"][src*="%40media%20all"]')
          yield* Effect.promise(() => page.mouse.move(0, 0))
          yield* Effect.promise(() => page.locator('[role="tab"]:has-text("New thread")').first().click())
          yield* seeVisible(page, '[data-thread-panel]', 20_000)
          yield* shoot('03-night-reef-thread')
          yield* Effect.promise(() => page.locator('[role="tab"]:has-text("Settings")').first().click())
          yield* openThemes(page)

          // Motion is on with nothing saved (picking an animated theme is the choice), while the system asks for reduced
          // motion: the scene still rests.
          yield* seeAttached(page, `${panel} #setting-web-theme--motion[aria-checked="true"]`)
          // The frame cap sits beside Motion and is saved with the theme.
          // Frame rate is a compact select beside the switch while motion is on, on one line (owner round 40).
          yield* pickOption(page, 'setting-web-theme--fps', '15')
          yield* seeText(page, `${panel} #setting-web-theme--fps`, '15 fps')
          const line = yield* Effect.promise(() =>
            page.locator(`${panel} #setting-web-theme--motion`).evaluate(motion => {
              const fps = document.getElementById('setting-web-theme--fps')?.getBoundingClientRect()
              const own = motion.getBoundingClientRect()
              return fps === undefined ? Number.NaN : Math.abs(fps.top + fps.height / 2 - (own.top + own.height / 2))
            }),
          )
          assert.isAtMost(line, 2, 'the frame rate sits on the switch’s line')
          yield* Effect.promise(() => page.waitForFunction(() => localStorage.getItem('notrecode.theme')?.includes('"fps":15') === true))
          yield* Effect.promise(() => page.locator(`${panel} #setting-web-theme--motion`).scrollIntoViewIfNeeded())
          yield* shoot('03b-motion-frame-rate')
          yield* seeAttached(page, '#notre-theme-decoration img[data-theme-scene="night-reef"][src*="%40media%20all"]')

          // A system with no such request: once the choice is saved, a reload paints the scene moving, on a canvas a worker
          // draws over the resting picture (dshfiles' scene stage), and the picture under it stops painting.
          yield* seeAttached(page, '#theme-switch[data-theme-saved="true"]')
          yield* Effect.promise(() => page.emulateMedia({ reducedMotion: 'no-preference' }))
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.waitForFunction(() => document.documentElement.dataset['theme'] === 'night-reef'))
          yield* seeAttached(page, '#notre-theme-decoration canvas[data-theme-scene-canvas="night-reef"]')
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => document.querySelector<HTMLElement>('#notre-theme-decoration img[data-theme-scene="night-reef"]')?.style.visibility === 'hidden',
            ),
          )
          yield* Effect.promise(() => page.emulateMedia({ reducedMotion: 'reduce' }))

          // Dracula draws its night sky; a built-in theme then takes the decoration down.
          yield* openAppearance(page, desktop)
          yield* pick(page, 'dracula')
          yield* seeAttached(page, '#notre-theme-decoration > div:first-child')
          yield* Effect.promise(() => page.mouse.move(0, 0))
          yield* shoot('04-dracula-dark')
          yield* Effect.promise(() => page.locator(`${panel} [data-theme-name="default"]`).click())
          yield* seeGone(page, '#notre-theme-decoration')
          yield* seeGone(page, 'html[data-decorated]')
          yield* Effect.promise(() => page.close())

          // A phone: the picker in two columns, Koi Pond in light.
          const small = yield* open(phone)
          yield* openAppearance(small, phone, paths.shoot(small, 'themes-phone-00-appearance-folded.png'))
          yield* Effect.promise(() => small.locator(`${panel} [data-theme-mode="light"]`).click())
          yield* pick(small, 'koi-pond')
          yield* Effect.promise(() => small.locator(`${panel} [data-theme-name="koi-pond"]`).scrollIntoViewIfNeeded())
          yield* paths.shoot(small, 'themes-phone-01-picker.png')
          yield* Effect.promise(() => small.locator(`${panel} #setting-web-theme--motion`).scrollIntoViewIfNeeded())
          yield* paths.shoot(small, 'themes/themes-phone-01b-motion-frame-rate.png')
          yield* Effect.promise(() => small.locator('#phone-nav-new').click())
          yield* seeVisible(small, '[data-thread-panel]', 20_000)
          yield* paths.shoot(small, 'themes-phone-02-koi-pond-thread.png')
          yield* Effect.promise(() => small.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // One dev process and one Chromium; every wait is a DOM signal, so this only bounds a hang.
      120_000,
    )
  })
})
