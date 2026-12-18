import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, openSession, platform, press, pressKey, seeAttached, seeVisible, text, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Count badges (owner round 9): three turns the review gate holds are three reviews waiting and three inbox notices. The
 * Notifications launcher at the rail's foot and the Reviews tab wear the count as DSH's Inbox pill, and the new tab's
 * launcher shows it on the Reviews row; deciding one review takes it down by one, live.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const notes = ['alpha', 'beta', 'gamma']

/** Per thread: a demo.write the person approves, then the stop the review gate holds. */
const script = JSON.stringify(notes.flatMap(note => [{ toolCalls: [{ name: 'demo_write', params: { text: `Notes ${note}` } }] }, { text: [`Wrote ${note}.`] }]))

const paletteRun = (page: Page, query: string, value: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* fill(page, '#palette-input', query)
    const row = `#palette-list [data-value="${value}"]`
    yield* seeVisible(page, row, 30_000)
    yield* Effect.promise(() => page.locator(row).first().click())
  })

const pillText = (page: Page, selector: string, expected: string) =>
  Effect.promise(() => page.locator(selector, { hasText: expected }).first().waitFor({ state: 'visible', timeout: 30_000 }))

describe('count badges', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'three held reviews put 3 on the Notifications launcher, the Reviews tab and its launcher row; deciding one counts 2',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script, {
            devArgs: ['--review-mode', 'human'],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          const page = yield* open(desktop)
          for (const [index, note] of notes.entries()) {
            // G then N (outside a field): a New thread tab for the next turn.
            if (index > 0) {
              const tabs = yield* Effect.promise(() => page.locator('[data-wb-center] [role="tab"]').count())
              yield* Effect.andThen(pressKey(page, 'g'), pressKey(page, 'n'))
              // The new tab is focused before the draft is typed, or the words land in the tab it leaves.
              yield* Effect.promise(() =>
                page.waitForFunction(
                  count => {
                    const center = document.querySelectorAll('[data-wb-center] [role="tab"]')
                    return (
                      center.length > count &&
                      document.querySelector('[data-wb-center] [role="tab"][aria-selected="true"]')?.textContent?.trim() === 'New thread'
                    )
                  },
                  tabs,
                  { timeout: 30_000 },
                ),
              )
            }
            yield* fill(page, '#message-draft:visible', `Write the ${note} notes`)
            yield* press(page, '#message-draft:visible', 'Enter')
            yield* Effect.promise(() => page.locator('#approve:visible').click())
            yield* seeAttached(page, '[data-review-card][data-status="pending"]:visible')
          }

          yield* pillText(page, '[data-badge="open-notifications"]', '3')
          const label = yield* Effect.promise(() => page.locator('#open-notifications').getAttribute('aria-label'))
          assert.strictEqual(label, 'Notifications, 3 waiting')

          yield* paletteRun(page, 'Open Reviews', 'action:panel.open:reviews')
          const reviewsTab = '[data-wb-tab]:has-text("Reviews") [data-wb-badge]'
          yield* pillText(page, reviewsTab, '3')
          yield* Effect.promise(() => page.getByText('Loading…').waitFor({ state: 'detached', timeout: 30_000 }))
          yield* paths.shoot(page, 'badges/desktop-01-three-waiting.png')

          yield* paletteRun(page, 'Open New tab', 'action:panel.open:launcher')
          yield* pillText(page, '[data-launcher-count="reviews"]', '3')
          yield* paths.shoot(page, 'badges/desktop-02-launcher.png')

          // White digits on the accent, never the muted ink of the tab around it.
          const digits = yield* Effect.promise(() => page.locator('[data-launcher-count="reviews"]').evaluate(pill => getComputedStyle(pill).color))
          assert.strictEqual(digits, 'rgb(254, 252, 250)')

          // Accepting the open thread's review settles its notice: both counts follow without a reload.
          yield* Effect.promise(() => page.locator('[data-wb-tab]', { hasText: 'Write the gamma notes' }).click())
          yield* Effect.promise(() => page.locator('[data-review-card] [data-review-action="accept"]:visible').first().click())
          yield* pillText(page, reviewsTab, '2')
          yield* pillText(page, '[data-badge="open-notifications"]', '2')
          assert.strictEqual(yield* text(page, '[data-badge="open-notifications"]'), '2')

          const small = yield* open(phone)
          // A phone's inbox is the bottom bar's Inbox: the same count on its mark.
          yield* pillText(small, '#phone-nav-inbox', '2')
          yield* paths.shoot(small, 'badges/phone-01-menu.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then three gated turns and two viewports.
      180_000,
    )
  })
})
