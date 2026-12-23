import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { openSession, platform, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * The replay page a person opens: `?replay=<a served .notrereplay>` draws the recorded turn in the real thread view, with
 * play/pause, step, seek and speed, and a banner that says it is a replay. The archive sits beside this test
 * (`fixtures/replay/`, served by the dev server as a plain file), and the same page takes one from the file picker,
 * which is how a replay attached to a bug report is opened.
 *
 * One dev process and one browser carry both surfaces: a second cold dev server would pay the dependency prebundle again
 * on the shared machine, and a cold `page.goto` is the slowest thing in this file.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `artifacts/replay-<viewport>.png` at each viewport: paused mid-session, controls drawn.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** The archive as the dev server serves it: the app's own origin, one plain file by absolute path (Vite's `/@fs/`). */
const servedPath = `/@fs${import.meta.dirname}/fixtures/replay/thread-turn.notrereplay`

/** Every session compiles its own dev server cold: on a loaded host the first load runs past the 60 s default. */
const coldLoad = { navigationTimeout: 120_000 }

/** The recording's own waypoints: the draft, the submit, and the boundary after the last record. */
const draft = '1/3 · UpdatedDraft'
const submitted = '2/3 · Submitted'
const end = '3/3 · end'

/** The banner's copy as written, span by span: CSS uppercases the title and wraps the two, so join them explicitly. */
const banner = (page: Page) =>
  Effect.promise(() => page.locator('#replay-banner').evaluate(element => [...element.children].map(child => child.textContent).join(' | ')))

/**
 * Waits on the readout, not on a clock: the runtime patches the view after the click's message, so a read taken the same
 * tick as the click still shows the waypoint before it.
 */
const seePosition = (page: Page, expected: string) =>
  Effect.promise(() => page.waitForFunction(want => document.querySelector('#replay-position')?.textContent === want, expected, { timeout: 5_000 }))

const step = (page: Page, control: string, expected: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator(control).click())
    yield* seePosition(page, expected)
  })

const fixturePath = Effect.map(Path.Path, path => path.join(import.meta.dirname, 'fixtures', 'replay', 'thread-turn.notrereplay'))

/** The archive's own bytes, what the page copies: read once, compared against the clipboard. */
const servedArchive = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(yield* fixturePath)
})

describe('web: replay page', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a served recording draws in the real thread view at 1280 and 390 with its controls, and a picked one opens the same way',
      () =>
        Effect.gen(function* () {
          const file = yield* fixturePath
          const { paths, openAt, pageErrors } = yield* openSession('[]', { page: 'vite' })
          for (const viewport of viewports) {
            const page = yield* openAt(viewport, `/?replay=${encodeURIComponent(servedPath)}`, coldLoad)
            // The banner is the promise: the timeline underneath is the real one, so a replay has to say so.
            yield* seeVisible(page, '#replay-banner')
            assert.strictEqual(yield* banner(page), `Replay | ${servedPath} · t1 · offline, not live`)
            // The recorded turn renders in the real timeline: the snapshot's message is there.
            yield* seeVisible(page, '#replay-thread')
            yield* Effect.promise(() => page.locator('#replay-thread', { hasText: 'Hello there' }).first().waitFor({ state: 'visible', timeout: 5_000 }))
            // Every control the plan names is drawn, and the position starts at the recording's first waypoint.
            for (const control of ['#replay-play', '#replay-step-back', '#replay-step-forward', '#replay-seek', '#replay-speed', '#replay-copy'])
              yield* seeVisible(page, control)
            yield* seePosition(page, draft)
            // Paused mid-session: one step forward, and the recorded submit is where the player now stands.
            yield* step(page, '#replay-step-forward', submitted)
            assert.isTrue(yield* Effect.promise(() => page.locator('#replay-banner').isVisible()))
            // The step back returns the same waypoint, and forward again lands on it: seeking is a Model change over
            // waypoints already folded, not a re-run that could drift.
            yield* step(page, '#replay-step-back', draft)
            yield* step(page, '#replay-step-forward', submitted)
            // The seek bar spans the waypoints and jumps to one directly.
            assert.strictEqual(yield* Effect.promise(() => page.locator('#replay-seek').getAttribute('max')), '2', 'the seek bar spans the recording waypoints')
            yield* Effect.promise(() => page.locator('#replay-seek').fill('2'))
            yield* seePosition(page, end)
            // The last waypoint is the whole recorded turn: the agent's reply arrived by then.
            yield* Effect.promise(() => page.locator('#replay-thread', { hasText: 'Hi there' }).first().waitFor({ state: 'visible', timeout: 5_000 }))
            // The artifact: paused on the middle waypoint, the controls in reach, the banner still naming the replay.
            yield* step(page, '#replay-step-back', submitted)
            yield* paths.shoot(page, `replay-${viewport.name}.png`)
            // Copy hands the archive over for a bug report: the button says it happened, and the clipboard holds it.
            // Chromium asks before a page writes the clipboard: localhost is a secure context, so granting it is the setup.
            yield* Effect.promise(() => page.context().grantPermissions(['clipboard-read', 'clipboard-write']))
            yield* Effect.promise(() => page.locator('#replay-copy').click())
            yield* Effect.promise(() =>
              page.waitForFunction(() => document.querySelector('#replay-copy')?.textContent === 'Copied', undefined, { timeout: 5_000 }),
            )
            assert.strictEqual(
              yield* Effect.promise(() => page.evaluate(() => navigator.clipboard.readText())),
              yield* servedArchive,
              'the clipboard holds the archive that was opened',
            )
            yield* Effect.promise(() => page.close())
          }

          // A replay attached to a bug report, opened without any server of its own: the picker is the whole page until
          // a file lands, and the same player takes over after it.
          const page = yield* openAt(viewports[0]!, '/?replay')
          yield* seeVisible(page, '#replay-file')
          yield* Effect.promise(() => page.locator('#replay-file').setInputFiles(file))
          yield* seeVisible(page, '#replay-banner')
          assert.strictEqual(yield* banner(page), 'Replay | thread-turn.notrereplay · t1 · offline, not live')
          yield* Effect.promise(() => page.locator('#replay-thread', { hasText: 'Hello there' }).first().waitFor({ state: 'visible', timeout: 5_000 }))
          yield* seePosition(page, draft)
          yield* Effect.promise(() => page.close())

          assert.deepStrictEqual(pageErrors, [], 'the replay page logged no page error')
        }),
      // Justified: one dev process and Chromium, three pages of a real app, on a loaded shared machine; the first load alone may take two minutes.
      240_000,
    )
  })
})
