import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { engine, openSession, pickOption, platform, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * The replay page on a phone (plans/17 SR2): the same `?replay=<served archive>` page as
 * `replay.system.test.ts`, driven with a finger at 390×844 instead of a mouse at a desk. Chromium emulates the touch
 * screen (`hasTouch`, `isMobile`), so `tap` sends touchstart/touchend and the button's `click` — the one Foldkit binds —
 * is what Blink synthesizes from them, which is exactly what a thumb does.
 *
 * What a finger has to be able to do, in order: start the recording and watch it move on its own, stop it, step back and
 * forward one waypoint at a time, step through to the last frame (where Play and Next turn themselves off, because there
 * is nothing left), and `Copy` the archive. The copy is proved twice: the clipboard holds it, and it pastes into a text
 * field — the bug report's field, which the page does not have, so the test puts one on the page.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `artifacts/replay-phone-touch-*.png`: the last frame, and the archive pasted.
 */

const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** The archive as the dev server serves it: the app's own origin, one plain file by absolute path (Vite's `/@fs/`). */
const servedPath = `/@fs${import.meta.dirname}/fixtures/replay/thread-turn.notrereplay`

/** Every session compiles its own dev server cold: on a loaded host the first load runs past the 60 s default. */
const coldLoad = { navigationTimeout: 120_000 }

/** The recording's own waypoints: the draft, the submit, and the boundary after the last record. */
const draft = '1/3 · UpdatedDraft'
const submitted = '2/3 · Submitted'
const end = '3/3 · end'

/**
 * Waits on the readout, not on a clock: the runtime patches the view after the tap's message, so a read taken the same
 * tick as the tap still shows the waypoint before it. It is also how the player's self-advance is observed — no sleep
 * decides when a tick happened, the waypoint does.
 */
const seePosition = (page: Page, expected: string) =>
  Effect.promise(() => page.waitForFunction(want => document.querySelector('#replay-position')?.textContent === want, expected, { timeout: 5_000 }))

const tap = (page: Page, control: string) => Effect.promise(() => page.locator(control).tap())

/** One finger on one control, then the waypoint it should have moved the player to. */
const tapTo = (page: Page, control: string, expected: string) =>
  Effect.gen(function* () {
    yield* tap(page, control)
    yield* seePosition(page, expected)
  })

/** An attribute of a control: the player's state, read from the view rather than guessed from a picture. */
const attribute = (page: Page, control: string, name: string) => Effect.promise(() => page.locator(control).getAttribute(name))

/**
 * Waits on a control's label, the same way `seePosition` waits on the readout: a tap's message is patched a tick after
 * the touch that sent it, so a label read straight after the tap shows the state before it.
 */
const seeLabel = (page: Page, control: string, expected: string) =>
  Effect.promise(() =>
    page.waitForFunction(want => document.querySelector(want.control)?.textContent === want.expected, { control, expected }, { timeout: 5_000 }),
  )

const disabled = (page: Page, control: string) => Effect.promise(() => page.locator(control).isDisabled())

/** The page fits the phone: a control row that did not wrap would push the whole page sideways under a thumb. */
const fitsWidth = (page: Page) => Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))

const fixturePath = Effect.map(Path.Path, path => path.join(import.meta.dirname, 'fixtures', 'replay', 'thread-turn.notrereplay'))

/** The archive's own bytes, what the page copies: read once, compared against the clipboard and the pasted field. */
const servedArchive = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(yield* fixturePath)
})

/**
 * A text field on the page, focused, ready to receive a paste: the bug report's field. Nothing on the replay page takes
 * a pasted archive today, so the field is the test's own — the claim under test is that `Copy` leaves the archive on the
 * clipboard in a form a phone can paste, not that the replay page grows an editor.
 */
const pasteField = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const field = document.createElement('textarea')
      field.id = 'replay-pasted'
      field.setAttribute('aria-label', 'Bug report')
      // A bug report's own field is a few lines tall, and the archive is not: the box shows its start and scrolls, so the
      // artifact stays a screenshot of the page instead of a page-long dump of records. The assertion reads all of it.
      field.style.height = '8rem'
      field.style.overflow = 'auto'
      document.querySelector('#replay-page')?.append(field)
      field.focus()
    }),
  )

describe('web: replay page on a phone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a finger plays, pauses, steps to the last frame, and Copy hands the archive over to a paste',
      () =>
        Effect.gen(function* () {
          const file = yield* fixturePath
          const { paths, openAt, pageErrors } = yield* openSession('[]', { page: 'vite' })
          const page = yield* openAt(phone, `/?replay=${encodeURIComponent(servedPath)}`, coldLoad)
          // The banner says it is a replay and the recorded turn is drawn in the real timeline, at phone width.
          yield* seeVisible(page, '#replay-banner')
          yield* seeVisible(page, '#replay-thread')
          yield* Effect.promise(() => page.locator('#replay-thread', { hasText: 'Hello there' }).first().waitFor({ state: 'visible', timeout: 5_000 }))
          yield* seePosition(page, draft)
          assert.isTrue(yield* fitsWidth(page), 'the controls wrap instead of pushing the page sideways at 390 px')

          // The page's own slowest speed, 0.5x: one waypoint per 1.6 s, so a tap, the render it causes and the readout
          // it moves all land inside one tick. The margin is the player's control, not a sleep the test chose: at 1x a
          // pause tapped two waypoints from the end could arrive after the recording had stopped there by itself, and
          // the pair below would be Play-after-Pause instead of Pause.
          yield* pickOption(page, 'replay-speed', '0.5')
          // Play: a tap starts the player and the recording moves on by itself to the next waypoint.
          yield* tapTo(page, '#replay-play', submitted)
          // Pause: a tap stops it where it stands. The button's label and pressed state are the proof it stopped, and
          // the readout shows the pause held the player on the waypoint instead of letting another tick through.
          yield* tap(page, '#replay-play')
          yield* seeLabel(page, '#replay-play', 'Play')
          assert.strictEqual(yield* attribute(page, '#replay-play', 'aria-pressed'), 'false', 'a second tap pauses the player')
          yield* seePosition(page, submitted)

          // The steps, one waypoint at a time: back to the draft, forward to the submit.
          yield* tapTo(page, '#replay-step-back', draft)
          yield* tapTo(page, '#replay-step-forward', submitted)
          // On through to the last frame: the recorded reply is there, and both ways on are spent.
          yield* tapTo(page, '#replay-step-forward', end)
          yield* Effect.promise(() => page.locator('#replay-thread', { hasText: 'Hi there' }).first().waitFor({ state: 'visible', timeout: 5_000 }))
          assert.isTrue(yield* disabled(page, '#replay-step-forward'), 'the last waypoint disables Next')
          assert.isTrue(yield* disabled(page, '#replay-play'), 'the last waypoint disables Play')
          yield* paths.shoot(page, 'replay-phone-touch-01-last-frame.png')

          // Copy hands the archive over for a bug report: the button says it happened, and the clipboard holds it.
          // The clipboard is each engine's own: Chromium asks before a page writes it (localhost is a secure context),
          // and Firefox and WebKit refuse the permission name itself; WebKit refuses a page's read as well, so the paste
          // below is what proves the copy there.
          yield* engine.name === 'chromium' ? Effect.promise(() => page.context().grantPermissions(['clipboard-read', 'clipboard-write'])) : Effect.void
          yield* tap(page, '#replay-copy')
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector('#replay-copy')?.textContent === 'Copied', undefined, { timeout: 5_000 }),
          )
          const archive = yield* servedArchive
          if (engine.name !== 'webkit')
            assert.strictEqual(
              yield* Effect.promise(() => page.evaluate(() => navigator.clipboard.readText())),
              archive,
              'the clipboard holds the archive that was opened',
            )

          // The point of Copy on a phone: the archive pastes into the bug report's field, byte for byte.
          yield* pasteField(page)
          yield* Effect.promise(() => page.keyboard.press('ControlOrMeta+V'))
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => {
                const field = document.querySelector('#replay-pasted')
                return field instanceof HTMLTextAreaElement && field.value !== ''
              },
              undefined,
              { timeout: 5_000 },
            ),
          )
          assert.strictEqual(yield* Effect.promise(() => page.locator('#replay-pasted').inputValue()), archive, 'the copied archive pastes as the same text')
          // A paste leaves the caret at the end: scroll the field back to its first line so the artifact shows the
          // archive's own head (its manifest), not its last record.
          yield* Effect.promise(() =>
            page.evaluate(() => {
              const field = document.querySelector('#replay-pasted')
              if (field instanceof HTMLTextAreaElement) {
                field.scrollTop = 0
                field.setSelectionRange(0, 0)
              }
            }),
          )
          yield* paths.shoot(page, 'replay-phone-touch-02-pasted.png')
          yield* Effect.promise(() => page.close())

          // An archive attached to a bug report, opened on the phone with no server of its own: the picker is the page
          // until a file lands, and the same finger drives the player after it.
          const picked = yield* openAt(phone, '/?replay')
          yield* seeVisible(picked, '#replay-file')
          yield* Effect.promise(() => picked.locator('#replay-file').setInputFiles(file))
          yield* seeVisible(picked, '#replay-banner')
          yield* seePosition(picked, draft)
          yield* tapTo(picked, '#replay-step-forward', submitted)
          yield* Effect.promise(() => picked.close())

          assert.deepStrictEqual(pageErrors, [], 'the replay page logged no page error')
        }),
      // Justified: one dev process and Chromium, three phone pages of a real app, on a loaded shared machine; the first load alone may take two minutes.
      240_000,
    )
  })
})
