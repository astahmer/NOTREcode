import { assert, describe, it } from '@effect/vitest'
import { ThemeColors } from '@notrecode/design/theme'
import { themeCatalog } from '@notrecode/themes'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { fill, openMenu, openSession, openThreads, platform, press, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Selected text in a dark navy theme (issue #40): a passage of a message and of the draft, selected, stands off the
 * surface it sits on. Aurora is the navy and violet theme the report describes. Screenshots:
 * `plugins/themes/artifacts/selection-*` (`NOTRECODE_SCREENSHOTS=1`).
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'dark' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true, colorScheme: 'dark' }
const panel = '[data-settings-panel]'
const theme = 'aurora'

const answer = 'Selected words in this answer read as a clear band over the message, in every theme the page can paint.'
const script = JSON.stringify([{ text: [answer] }])

const painted = (() => {
  const colors = themeCatalog.find(entry => entry.id === theme)?.dark?.colors
  if (colors === undefined) throw new Error(`${theme} has no dark scheme`)
  return ThemeColors.semantic({ scheme: 'dark', roles: colors })
})()

/** Picks the theme in Settings › Appearance, and waits until the installation saved it. */
const pickTheme = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openMenu(page, viewport)
    yield* Effect.promise(() => page.getByRole('button', { name: 'Settings', exact: true }).click())
    yield* seeVisible(page, `${panel} [role="tablist"][aria-label="Settings sections"]`, 20_000)
    if (viewport.touch === true) yield* Effect.promise(() => page.locator(`${panel} [data-settings-section="general"]`).click())
    yield* seeVisible(page, `${panel} [data-theme-name="${theme}"]`, 20_000)
    yield* Effect.promise(() => page.locator(`${panel} [data-theme-name="${theme}"]`).click())
    yield* seeAttached(page, `${panel} [data-theme-name="${theme}"][aria-checked="true"]`)
    yield* seeAttached(page, '#theme-switch[data-theme-saved="true"]')
  })

/** Waits for the theme's own background, so a screenshot shows its paint and not the default's. */
const seeTheme = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(
      ([id, bg]) =>
        document.documentElement.dataset['theme'] === id && getComputedStyle(document.documentElement).getPropertyValue('--notre-color-bg').trim() === bg,
      [theme, painted.bg],
      { timeout: 20_000 },
    ),
  )

/** Selects the text of the first element `selector` finds, as a drag over it would; returns the selection's paint. */
const select = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate(element => {
        if (element instanceof HTMLElement && element.isContentEditable) element.focus()
        const range = document.createRange()
        range.selectNodeContents(element)
        const selection = document.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        const style = getComputedStyle(element, '::selection')
        return { background: style.backgroundColor, color: style.color }
      }),
  )

const rgb = (hex: string) => `rgb(${[1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16)).join(', ')})`

describe('selected text in a dark navy theme', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a selected passage of a message and of the draft paints the theme’s selection pair, desktop and phone',
      () =>
        Effect.gen(function* () {
          const { open, openAt, paths, pageErrors } = yield* openSession(script, {
            env: { NOTRECODE_WEB_SETTINGS_OPENS_IN: 'tab' },
            artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* (yield* FileSystem.FileSystem).makeDirectory(paths.artifacts, { recursive: true })
          const expected = { background: rgb(painted.selection ?? ''), color: rgb(painted['selection-fg'] ?? '') }

          const page = yield* open(desktop, { navigationTimeout: 240_000 })
          yield* fill(page, '#message-draft', 'Show me a selection')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', answer)
          yield* Effect.promise(() => page.waitForFunction(() => new URL(location.href).searchParams.get('thread') !== null, undefined, { timeout: 10_000 }))
          const thread = new URL(page.url()).searchParams.get('thread') ?? ''
          yield* pickTheme(page, desktop)
          yield* Effect.promise(() => page.close())

          const wide = yield* openAt(desktop, `/?panel=p1&view=thread&thread=${thread}`)
          yield* seeTheme(wide)
          yield* seeText(wide, '#messages', answer)
          yield* Effect.promise(() => wide.mouse.move(0, 0))

          const message = `#messages p:has-text("${answer.slice(0, 24)}")`
          assert.deepStrictEqual(yield* select(wide, message), expected, 'a message’s selection paints the theme’s pair')
          yield* paths.shoot(wide, 'selection-desktop-01-message.png')
          yield* fill(wide, '#message-draft', 'A draft whose words, selected, stand off the composer.')
          assert.deepStrictEqual(yield* select(wide, '#message-draft'), expected, 'the draft’s selection paints the theme’s pair')
          yield* paths.shoot(wide, 'selection-desktop-02-composer.png')
          yield* Effect.promise(() => wide.close())

          // A phone: the installation's theme, the same thread, the same two selections.
          const small = yield* open(phone)
          yield* seeTheme(small)
          yield* openThreads(small, phone)
          yield* Effect.promise(() => small.locator(`#row-${thread}`).click())
          yield* seeText(small, '#messages', answer)
          assert.deepStrictEqual(yield* select(small, message), expected)
          yield* paths.shoot(small, 'selection-phone-01-message.png')
          yield* fill(small, '#message-draft', 'A draft whose words, selected, stand off the composer.')
          assert.deepStrictEqual(yield* select(small, '#message-draft'), expected)
          yield* paths.shoot(small, 'selection-phone-02-composer.png')
          yield* Effect.promise(() => small.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // One dev process and one Chromium; every wait is a DOM signal, so this only bounds a hang.
      420_000,
    )
  })
})
