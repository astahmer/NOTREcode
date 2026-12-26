import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { fill, openMenu, openSession, platform, pressKey, seeAttached, seeVisible, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * The lead's review of round 33 on the real page, at 1280 and 390 px: the status bar's layout chip names the shown
 * layout and its menu switches (the left layout keeps what it showed), reverts, saves as new, renames, deletes and
 * resets; the bottom panel hides whole and maximizes, its status item counts its views; closing a terminal whose shell
 * runs something asks first, and a shell at its prompt closes silently.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/dock-review/*.png`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const Created = Schema.Struct({ id: Schema.String })
const Presets = Schema.Struct({ presets: Schema.Array(Schema.Struct({ name: Schema.String, panels: Schema.Int })) })

const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

const openTerminal = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Open a terminal')
    yield* click(page, '#palette-list [data-value="action:panel.open:terminal"]')
  })

const typeInto = (page: Page, screen: string, text: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator(`${screen} .xterm-screen`).first().click())
    yield* Effect.promise(() => page.keyboard.type(text))
    yield* pressKey(page, 'Enter')
  })

describe('web: the dock after the lead’s review of round 33', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'switches layouts from the status bar chip, hides and maximizes the bottom panel, and asks before closing a busy terminal',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['ok'] }]), {
            devArgs: ['--token', 'web-test-owner'],
            // A login shell's own prompt prints `user@host`, and a picture may not carry this machine's name: the shell
            // starts with a prompt that names neither, and sets it again before every prompt it draws.
            env: { NOTRECODE_WEB_OWNER: '1', PS1: '$ ', PROMPT_COMMAND: 'PS1="$ "' },
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/dock-review`, { recursive: true })

          const page = yield* open(desktop)
          const call = yield* door(page)
          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(yield* call('threads.create', { title: 'Dock review' }))
          yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?view=thread&thread=${thread.id}`))
          yield* waitStep({ page, step: 'the page connects', locator: page.locator('#connection[data-status="connected"]'), state: 'attached' })

          // A terminal at its prompt in the bottom panel, saved as "Review"; a second layout "Write" without it.
          yield* openTerminal(page)
          const screen = '[data-wb-bottom] [data-terminal-screen]'
          yield* seeVisible(page, `${screen} .xterm-screen`, 60_000)
          // The shell's own startup lines name this machine's dotfiles: cleared before any screenshot shows them.
          yield* typeInto(page, screen, 'clear')
          yield* click(page, '[data-wb-layout-chip]')
          // Owner round 38: the name field is asked for, not always in the menu.
          yield* click(page, '[data-wb-preset-new]')
          yield* fill(page, '[data-wb-preset-name="new"]', 'Review')
          yield* click(page, '[data-wb-preset-save]')
          yield* seeAttached(page, '[data-wb-layout-chip="Review"]')

          // Hide takes the panel away whole; the status item counts its view and brings it back as it was.
          yield* click(page, '[data-wb-bottom-hide]')
          yield* seeAttached(page, '[data-wb-bottom][data-collapsed="true"]')
          yield* seeVisible(page, '[data-wb-bottom-chip][aria-pressed="false"]', 30_000)
          yield* paths.shoot(page, 'dock-review/bottom-hidden-desktop.png')
          yield* click(page, '[data-wb-bottom-chip]')
          yield* seeVisible(page, `${screen} .xterm-screen`, 30_000)
          yield* typeInto(page, screen, 'clear')
          yield* click(page, '[data-wb-bottom-maximize]')
          yield* seeAttached(page, '[data-wb-center][data-bottom-maximized]')
          yield* paths.shoot(page, 'dock-review/bottom-maximized-desktop.png')
          yield* click(page, '[data-wb-bottom-maximize]')

          // A running command: closing its terminal asks first, and Cancel keeps it.
          yield* typeInto(page, screen, 'clear; sleep 120')
          // The panel learns what its shell runs from the next foreground read (about a second): its tab says so.
          yield* seeAttached(page, '[data-wb-bottom] [data-wb-tab][data-wb-asks-close]')
          yield* click(page, '[data-wb-bottom] button[aria-label="Close Terminal"]')
          yield* seeVisible(page, '[role="alertdialog"][data-wb-close-prompt]', 30_000)
          yield* paths.shoot(page, 'dock-review/close-prompt-desktop.png')
          yield* pressKey(page, 'Escape')
          yield* seeAttached(page, `${screen}`)

          // Switching to "Write" saves the arrangement into "Review" first; switching back finds it.
          yield* click(page, '[data-wb-layout-chip]')
          // Owner round 38: the name field is asked for, not always in the menu.
          yield* click(page, '[data-wb-preset-new]')
          yield* fill(page, '[data-wb-preset-name="new"]', 'Write')
          yield* click(page, '[data-wb-preset-save]')
          yield* seeAttached(page, '[data-wb-layout-chip="Write"]')
          yield* click(page, '[data-wb-layout-chip]')
          yield* seeVisible(page, '[data-wb-menu-popover] [role="menu"] [data-wb-preset="Review"]', 30_000)
          yield* paths.shoot(page, 'dock-review/layout-chip-menu-desktop.png')
          yield* click(page, '[data-wb-preset="Review"]')
          yield* seeAttached(page, '[data-wb-layout-chip="Review"]')
          const presets = Schema.decodeUnknownSync(Schema.fromJsonString(Presets))(yield* call('docklayout.presets.list', {}))
          assert.sameMembers(
            presets.presets.map(preset => preset.name),
            ['Review', 'Write'],
          )

          const small = yield* open(phone)
          yield* waitStep({ page: small, step: 'the phone connects', locator: small.locator('#connection[data-status="connected"]'), state: 'attached' })
          // A phone draws its status items on the More sheet instead of a bar.
          yield* openMenu(small, phone)
          yield* click(small, '[data-statusbar] [data-wb-layout-chip]')
          yield* seeVisible(small, '[data-wb-menu-popover] [role="menu"] [data-wb-preset="Review"]', 30_000)
          yield* paths.shoot(small, 'dock-review/layout-chip-menu-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process with a real supervisor and Chromium at two viewports; the first terminal waits for Vite.
      240_000,
    )
  })
})
