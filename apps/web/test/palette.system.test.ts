import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Page } from '@playwright/test'
import { notreCli, openSession, platform, pressKey, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const focusedId = (page: Page) => Effect.promise(() => page.evaluate(() => document.activeElement?.id ?? ''))
const waitFocused = (page: Page, id: string) =>
  Effect.promise(() => page.waitForFunction(expected => document.activeElement?.id === expected, id, { timeout: 5_000 }))

/**
 * The query field takes the caret. A phone's palette is a sheet whose field waits for a tap, so no keyboard opens over the
 * rows (council 2026-12-14, dogfood d-phone #4); a desktop opens on its field.
 */
const focusField = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    if (viewport.name === 'phone') yield* Effect.promise(() => page.locator('#palette-input').click())
    yield* waitFocused(page, 'palette-input')
  })
const activeRow = (page: Page) => Effect.promise(() => page.locator('#palette-list [aria-selected="true"]').getAttribute('data-value'))

describe('web: the command palette is an Effect UI body the shell opens', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      '⌘K focuses its field, the arrows move the highlight, Enter runs the row, Escape closes it and gives the focus back',
      () =>
        Effect.gen(function* () {
          const { home, paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          // The plain list on a phone; a wide page draws the plain list either way.
          yield* notreCli(home, ['config', 'set', 'web.searchOpensIn', '"palette"'])
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `palette-${viewport.name}-${name}.png`)
            yield* seeAttached(page, '#message-draft')
            // A thread of its own first (the desktop pass makes it): the palette opens on it under Recent threads.
            if (viewport.name === 'desktop') {
              yield* Effect.promise(() => page.locator('#message-draft').first().fill('Plan the palette redesign'))
              yield* pressKey(page, 'Enter')
              // The turn settles before the palette opens: its body mounts on an idle page (a streaming turn leaves the
              // island empty, which is older than this redesign).
              yield* Effect.promise(() => page.locator('#messages p', { hasText: 'Done.' }).first().waitFor({ timeout: 30_000 }))
            }
            yield* Effect.promise(() => page.locator('#message-draft').first().focus())

            yield* pressKey(page, 'ControlOrMeta+k')
            yield* seeAttached(page, '#palette-list [data-value="action:settings.open"]')
            // The scopes' read settles before the keys move: until then the list is the commands alone, and an arrow has
            // nowhere to go (a phone's sheet had the same one-row moment).
            yield* Effect.promise(() =>
              page.locator('#palette-list [data-value^="scope:threads.threads:"]').first().waitFor({ state: 'attached', timeout: 20_000 }),
            )
            yield* focusField(page, viewport)
            const first = yield* activeRow(page)
            yield* pressKey(page, 'ArrowDown')
            const second = yield* activeRow(page)
            assert.notStrictEqual(second, first, 'ArrowDown moves the highlight')
            yield* pressKey(page, 'ArrowUp')
            assert.strictEqual(yield* activeRow(page), first, 'ArrowUp moves it back')
            // One scope control (council 2026-12-14): the chip names the list, its menu holds every scope, and the
            // thread just made is a recent row with its glyph plate and its noun.
            yield* seeAttached(page, '#palette-scope')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#palette-scope').textContent()), 'Everything')
            // The anatomy a row carries (plate, kind) is asserted per row in `palette.effect.test.ts` and the capture run.
            yield* Effect.promise(() => page.locator('#palette-list [data-value^="scope:threads.threads:"]').first().waitFor({ timeout: 15_000 }))
            // Linear's 640 px at a laptop width (Raycast 750, VS Code 600), growing to 720 on a wide screen; a phone's full width.
            const width = yield* Effect.promise(() => page.locator('#palette').evaluate(element => element.getBoundingClientRect().width))
            assert.strictEqual(Math.round(width), viewport.name === 'desktop' ? 640 : 374, 'the palette is as wide as the references at this viewport')
            yield* shoot('01-open')

            // `t:` picks the Threads scope with what follows as its query; Backspace in the empty field goes back.
            yield* focusField(page, viewport)
            yield* Effect.promise(() => page.keyboard.type('t:'))
            yield* seeText(page, '#palette-scope', 'Threads')
            yield* Effect.promise(() => page.keyboard.type('palette'))
            yield* seeAttached(page, '#palette-list [data-value^="scope:threads.threads:"] mark >> nth=0')
            yield* shoot('03-threads-scope')
            yield* Effect.promise(() => page.locator('#palette-input').fill(''))
            yield* pressKey(page, 'Backspace')
            yield* seeText(page, '#palette-scope', 'Everything')

            // Linear's nested page: Change theme… opens its rows, and the chip names the page.
            // Two ways in share the page (`:pick` is the Change theme… alias), as it does on a resting list.
            yield* Effect.promise(() => page.locator('#palette-list [data-value="action:theme.choose:page:pick"]').click())
            yield* seeText(page, '#palette-scope', 'Change theme…')
            yield* seeAttached(page, '#palette-list [data-value="action:theme.choose:dark"]')
            yield* shoot('04-theme-page')
            yield* focusField(page, viewport)
            yield* pressKey(page, 'Backspace')
            yield* seeText(page, '#palette-scope', 'Everything')

            // The chip's menu: every scope a plugin contributes, with its own prefix, in one place.
            yield* Effect.promise(() => page.locator('#palette-scope').click())
            yield* seeAttached(page, '#palette-scope-menu')
            yield* seeText(page, '#palette-scope-menu [data-value="scope-choice:threads.threads"]', 'Threads')
            yield* seeAttached(page, '#palette-scope-menu [data-value="scope-choice:>"]')
            yield* shoot('05-scope-menu')
            yield* Effect.promise(() => page.locator('#palette-scope-menu [data-value="scope-choice:threads.threads"]').click())
            yield* seeText(page, '#palette-scope', 'Threads')
            yield* focusField(page, viewport)
            yield* pressKey(page, 'Backspace')
            yield* seeText(page, '#palette-scope', 'Everything')

            // Escape closes it and the composer it was opened from has the focus again.
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.locator('#palette-layer').waitFor({ state: 'detached', timeout: 5_000 }))
            yield* waitFocused(page, 'message-draft')
            assert.strictEqual(yield* focusedId(page), 'message-draft')

            // Owner round 35 #8: "plugin" leads with Settings › Plugins, not Open settings.
            // The section row's key is the action and its entry (`settings.section:plugin`, section `plugins`).
            yield* pressKey(page, 'ControlOrMeta+k')
            yield* focusField(page, viewport)
            yield* Effect.promise(() => page.keyboard.type('plugin'))
            yield* seeAttached(page, '#palette-list [aria-selected="true"][data-value="action:settings.section:plugin:plugins"]')
            yield* shoot('06-plugin')
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.locator('#palette-layer').waitFor({ state: 'detached', timeout: 5_000 }))

            // A query narrows the rows; Enter runs the highlighted one: Settings opens, in the URL as a person would share it.
            // Both words are typed: "settings" alone is a section's own word too, and the sections lead it (owner round 35 #8).
            yield* pressKey(page, 'ControlOrMeta+k')
            yield* focusField(page, viewport)
            yield* Effect.promise(() => page.keyboard.type('open settings'))
            yield* seeAttached(page, '#palette-list [aria-selected="true"][data-value="action:settings.open"]')
            yield* shoot('02-query')
            yield* pressKey(page, 'Enter')
            yield* Effect.promise(() => page.locator('#palette-layer').waitFor({ state: 'detached', timeout: 5_000 }))
            yield* Effect.promise(() => page.waitForURL(url => url.searchParams.has('settings'), { timeout: 5_000 }))
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports of two palette opens: the dev server's
      // first compile costs up to 36 s on a busy host, and each viewport drives six states.
      120_000,
    )
  })
})
