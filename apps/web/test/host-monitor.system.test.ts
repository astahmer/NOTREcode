import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, platform, pressKey, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The Host panel on the real app (owner round 28 item 6): opened from the palette, it reads this machine through
 * `machine.metrics` and `machine.processes`, draws the five tiles over their history, what notrecode runs (the dev server and a
 * supervised process started through the CLI), and the process table with End on what notrecode owns. Screenshots under
 * `apps/web/artifacts/` (desktop 1280, phone 390) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** Runs the palette row named `query`; a plugin's row arrives after the first paint, so the palette opens again until it is there. */
const openFromPalette = (page: Page, query: string) =>
  Effect.gen(function* () {
    // The panel's own row, not the `machine.*` operations or the Machines panel the palette also offers.
    const row = page
      .locator('#palette-list [role="option"]', { hasText: new RegExp(`${query}(?!s)`, 'u') })
      .filter({ hasNotText: /metrics|processes|End a/u })
      .first()
    for (let attempt = 0; attempt < 12; attempt++) {
      yield* pressKey(page, `${modKey}+k`)
      yield* seeAttached(page, '#palette-input')
      yield* fill(page, '#palette-input', query)
      const offered = yield* Effect.promise(() =>
        row.waitFor({ timeout: 1_500 }).then(
          () => true,
          () => false,
        ),
      )
      if (offered) {
        // An open popover (the new thread's folder picker) takes the first click to close itself: click again once.
        for (let click = 0; click < 2; click++) {
          if (yield* Effect.promise(() => row.count().then(count => count === 0))) return
          yield* Effect.promise(() => row.click())
          const panel = yield* Effect.promise(() =>
            page
              .locator('#host-panel')
              .waitFor({ timeout: 3_000 })
              .then(
                () => true,
                () => false,
              ),
          )
          if (panel) return
        }
        return
      }
      yield* pressKey(page, 'Escape')
    }
    return yield* Effect.die(new Error(`the palette never offered a row for ${query}`))
  })

describe('web: Host panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens from the palette, draws the machine and what notrecode runs on it, and asks before ending a process',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, invoke } = yield* openLiveSession(JSON.stringify([{ text: ['On it.'] }]))
          // A thread with a supervised process: the panel names the process by its owner and sums it under the thread.
          const first = yield* open(viewports[0] ?? { name: 'desktop', width: 1280, height: 800 })
          yield* seeAttached(first, '#message-draft')
          yield* Effect.promise(() => first.locator('#message-draft').first().fill('Fix the flaky land queue'))
          yield* pressKey(first, 'Enter')
          yield* seeText(first, '#messages', 'On it.')
          yield* Effect.promise(() => first.waitForURL(url => (url.searchParams.get('thread') ?? '') !== '', { timeout: 10_000 }))
          const thread = new URL(first.url()).searchParams.get('thread') ?? ''
          yield* Effect.promise(() => first.close())
          yield* invoke('processes.start', { name: 'web-dev', command: 'sleep 600', thread })
          // A terminal records no thread: its name carries it, and the row reads as the Processes panel names it.
          yield* invoke('processes.start', { name: `terminal:${thread}:p247`, command: 'sleep 600' })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `host-${viewport.name}-${name}.png`)
            yield* openFromPalette(page, 'Machine')
            yield* seeAttached(page, '#host-panel [data-host-tile="cpu"]')
            // The network rate needs two readings: its tile says so until the second one, two seconds later.
            yield* seeText(page, '#host-panel [data-host-tile="network"]', '/s')
            yield* seeAttached(page, '#host-panel [data-owner-row="web-dev"]')
            yield* seeAttached(page, '#host-panel [data-owner-row="NOTREcode server"]')
            yield* seeText(page, '#host-panel [data-owner-row="Terminal p247"]', 'Terminal p247 · Fix the flaky land queue')
            // The server's own `ps` sampling is the server's, never a row of its own.
            assert.strictEqual(yield* Effect.promise(() => page.locator('#host-panel [data-owner-row="ps"]').count()), 0)
            yield* seeText(page, '#host-panel [data-host-total="owners"]', 'Total')
            yield* seeText(page, '#host-panel [data-host-total="threads"]', 'Total')
            // Chrome's task manager per tab: the thread's row, by its title, sums what it started.
            yield* seeText(page, `#host-panel [data-thread-row="${thread}"]`, 'Fix the flaky land queue')
            yield* seeAttached(page, '#host-panel [data-host-scope="notrecode"][aria-pressed="true"]')
            yield* shoot('01-panel')
            if (viewport.name === 'desktop') {
              yield* Effect.promise(() => page.locator('#host-panel [data-owner-row="web-dev"]').click())
              // Linux runs the command under `sh -c`: web-dev may own two processes, each with its End.
              yield* seeAttached(page, '#host-panel [data-host-process] [data-process-end] >> nth=0')
              yield* Effect.promise(() => page.locator('#host-panel [data-host-process] [data-process-end]').first().click())
              yield* seeAttached(page, '#host-panel [data-end-confirm]')
              yield* shoot('02-end-confirm')
              yield* Effect.promise(() => page.locator('#host-panel [data-end-cancel]').click())
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
