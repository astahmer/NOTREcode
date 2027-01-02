import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { click, openMenu, openSession, pairedTools, platform, seeAttached, seeVisible, type Viewport, webmcpBrowser } from '@notrecode/web-testing'

/**
 * The paired strip as Chrome's "being controlled" bar (owner rounds 11 and 13, r11-img9, r13-img5): one quiet line, "An
 * agent can drive this page · who paired", Revoke as a quiet button and × to hide, no countdown (the pairing lasts while
 * the tab is open) and no raw pairing id on screen.
 *
 * QA 2026-11-30 row 7 still holds on a phone: the strip is one row, the id is one copy away, and Hide folds the strip
 * into a chip on the Search screen that leaves the tab paired, with Revoke one press further behind it.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u

describe('webmcp: the paired strip', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'says an agent can drive the page and who paired, with no countdown, hides the id behind a copy, and revokes from a quiet button',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), { browserArgs: webmcpBrowser })
          const wide = yield* open(desktop)
          const paired = yield* pairedTools(wide, desktop)
          const bar = wide.locator('[data-webmcp-pairing]')
          yield* seeVisible(wide, '[data-webmcp-pairing] [data-webmcp-participant]')
          const words = yield* Effect.promise(() => bar.innerText())
          assert.match(words, /An agent can drive this page\s*· \S+/u, 'one line: the sentence, then who paired')
          const idBox = yield* Effect.promise(() => wide.locator('#webmcp-pairing-id').boundingBox())
          assert.isAtMost(idBox?.width ?? 0, 1, 'the pairing id is kept for screen readers and copies, not printed on the bar')
          assert.notMatch(words.replace(yield* Effect.promise(() => wide.locator('#webmcp-pairing-id').innerText()), ''), uuid)
          assert.notMatch(words, /\d:\d\d/u, 'no countdown: the pairing lasts while this tab is open')
          const barHeight = (yield* Effect.promise(() => bar.boundingBox()))?.height ?? 0
          assert.isAtMost(barHeight, 40, `the bar is one quiet row on a desk (${barHeight}px)`)
          yield* paths.shoot(wide, 'chrome/webmcp-01-paired-desktop.png')
          // Folded, the pairing is one icon in the status bar, whose menu opens upward (owner round 15).
          yield* click(wide, 'button', 'Hide')
          yield* seeVisible(wide, '[data-statusbar] [data-webmcp-chip]')
          yield* click(wide, 'button', 'WebMCP paired')
          yield* seeVisible(wide, '[data-statusbar] [data-webmcp-chip-menu]')
          yield* paths.shoot(wide, 'chrome/webmcp-03-status-menu-desktop.png')
          yield* click(wide, 'button', 'Revoke WebMCP')
          yield* Effect.promise(() => wide.locator('[data-webmcp-pairing]').waitFor({ state: 'detached' }))
          assert.isTrue((yield* paired.call('page.state')).isError, 'Revoke ends the pairing')
          yield* Effect.promise(() => wide.close())

          const page = yield* open(phone)
          const { call, pairing } = yield* pairedTools(page, phone)
          const strip = page.locator('[data-webmcp-pairing]')
          const stripHeight = (yield* Effect.promise(() => strip.boundingBox()))?.height ?? 0
          assert.isAtMost(stripHeight, 56, `the paired strip is one row at 390 px, not a header block (${stripHeight}px)`)
          yield* paths.shoot(page, 'chrome/webmcp-01-paired-phone.png')

          // The id is what a driver passes to `notre page`: the row keeps it in the page and copies it from one control.
          yield* seeAttached(page, '#webmcp-pairing-id')
          const shown = yield* Effect.promise(() => page.locator('#webmcp-pairing-id').innerText())
          assert.strictEqual(shown, pairing, 'the row keeps the id the driver holds')
          yield* click(page, 'button', 'Copy pairing id')
          yield* seeVisible(page, '[data-webmcp-copied="true"]')

          // Hide folds the strip into a chip and leaves the pairing alone: the driver's next call still runs.
          // A phone's status bar is in the Search screen's App group, so the chip is looked for there.
          yield* click(page, 'button', 'Hide')
          yield* openMenu(page, phone)
          yield* seeVisible(page, '[data-statusbar] [data-webmcp-chip]')
          assert.isFalse((yield* call('page.state')).isError, 'hiding the strip does not end the pairing')
          yield* paths.shoot(page, 'chrome/webmcp-02-hidden-phone.png')

          // Revoking is behind the chip: one press opens it, the next ends the pairing.
          yield* click(page, 'button', 'WebMCP paired')
          yield* seeVisible(page, '[data-statusbar] [data-webmcp-chip-menu]')
          yield* paths.shoot(page, 'chrome/webmcp-03-status-menu-phone.png')
          yield* click(page, 'button', 'Revoke WebMCP')
          yield* Effect.promise(() => page.locator('#webmcp-pairing-id').waitFor({ state: 'detached' }))
          assert.isTrue((yield* call('page.state')).isError, 'revoking from the chip ends the pairing')
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process and one Chromium, two pairings (desk, phone), each driving the strip and a tool call.
      180_000,
    )
  })
})
