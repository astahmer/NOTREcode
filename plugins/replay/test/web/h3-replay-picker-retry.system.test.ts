import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Path } from 'effect'
import { openSession, platform, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * A replay attached to a bug report, opened at `/?replay` with the file picker. A file the browser cannot read — locked,
 * revoked, half-written — must not end the page: the person picks the same file again, or the copy next to it, and the
 * player opens. Only the archive's own failures (a served URL that did not answer, an archive that does not decode) are
 * terminal, and they keep the static error page `replay.system.test.ts` covers.
 *
 * One dev process and one browser: the picker is the whole page until a file lands, so there is nothing to warm up here.
 */

const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** The fixture as the picker receives it: a real file on disk, read by the browser's own `File.text`. */
const fixturePath = Effect.map(Path.Path, path => path.join(import.meta.dirname, 'fixtures', 'replay', 'thread-turn.notrereplay'))

/** The recording's first waypoint: the state the player stands on once the second file lands. */
const draft = '1/3 · UpdatedDraft'

/**
 * Waits on the readout, not on a clock: the runtime patches the view after the archive resolves, so a read taken the same
 * tick still shows the picker.
 */
const seePosition = (page: Page, expected: string) =>
  Effect.promise(() => page.waitForFunction(want => document.querySelector('#replay-position')?.textContent === want, expected, { timeout: 5_000 }))

describe('web: replay picker retry', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'an unreadable file keeps the picker, and the next file opens the player',
      () =>
        Effect.gen(function* () {
          const file = yield* fixturePath
          const { openAt, pageErrors } = yield* openSession('[]')
          const page = yield* openAt(phone, '/?replay')
          yield* seeVisible(page, '#replay-file')

          // The next read fails, once, as a file the browser refuses to hand over does. The original is put back before
          // rejecting, so the file after it is the browser's own read again, not a second failure.
          yield* Effect.promise(() =>
            page.evaluate(() => {
              const original = File.prototype.text
              File.prototype.text = function () {
                File.prototype.text = original
                return Promise.reject(new Error('denied'))
              }
            }),
          )

          yield* Effect.promise(() => page.locator('#replay-file').setInputFiles(file))
          yield* seeVisible(page, '#replay-file-error')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('#replay-file-error').innerText()),
            'thread-turn.notrereplay could not be read. Choose another .notrereplay file.',
            'the failure names the file and the next step',
          )
          assert.strictEqual(yield* Effect.promise(() => page.locator('#replay-file-error').getAttribute('role')), 'alert')
          // The picker is still the page, focused, and the input keeps nothing from the file that failed: the same input
          // takes the next file.
          assert.isTrue(yield* Effect.promise(() => page.locator('#replay-file').isVisible()), 'the picker stays')
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => document.activeElement?.id)), 'replay-file')

          yield* Effect.promise(() => page.locator('#replay-file').setInputFiles(file))
          yield* seeVisible(page, '#replay-banner')
          yield* seePosition(page, draft)

          assert.deepStrictEqual(pageErrors, [], 'the failed read and the retry logged no page error')
        }),
      // Justified: one dev process and Chromium, a real app, on a loaded shared machine.
      120_000,
    )
  })
})
