import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Page } from '@playwright/test'
import {
  desktop as desktopView,
  fill,
  modKey,
  notreCli,
  openPanel,
  openSession,
  platform,
  press,
  pressKey,
  seeAttached,
  seeText,
  seeVisible,
  type Viewport,
} from '@notrecode/web-testing'
import { scriptedTurns } from './scripted.ts'

const phoneView: Viewport = { name: 'phone', width: 390, height: 844 }
const viewports: ReadonlyArray<Viewport> = [desktopView, phoneView]

const phone = (viewport: Viewport) => viewport.width < 640

/** Each turn spends 42000 tokens of the 100000 budget: 42 % after the desktop turn, 84 % (alert) after the phone one. */
const script = scriptedTurns([
  { text: ['Spent.'], usage: { inputTokens: 40_000, outputTokens: 2_000 } },
  { text: ['Spent.'], usage: { inputTokens: 40_000, outputTokens: 2_000 } },
])

describe('web: budgets', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the Budgets panel sets the first budget; the thread header shows how full it is',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* openSession(script)
          // The Budgets panel is listed only while the plugin is on (N1): Settings › Plugins or the CLI turns it on.
          yield* notreCli(home, ['plugins', 'enable', 'budgets'])
          // Presence is off in the shipped profile (fdd717fa76f6); the phone header's settled state waits on its chip.
          yield* notreCli(home, ['plugins', 'enable', 'presence'])
          for (const viewport of viewports) {
            const openBudgets = (on: Page) =>
              Effect.gen(function* () {
                yield* openPanel({ page: on, kind: 'budgets' })
                yield* seeAttached(on, '#budgets')
              })

            if (!phone(viewport)) {
              // The panel opens in the main area: the first budget is set on a page of its own, then the thread's page turns.
              const page = yield* open(viewport)
              yield* openBudgets(page)
              // The plugin is on and holds no budget yet: the first one is set here.
              yield* seeText(page, '[data-budgets-empty]', 'No budgets')
              yield* Effect.promise(() => page.locator('[data-budgets-empty] button').click())
              yield* seeAttached(page, '#budget-form')
              // The form is three segmented questions and the amount; the name waits behind its toggle (aac76a00296a).
              for (const [field, value] of [
                ['scope', 'installation'],
                ['metric', 'tokens'],
                ['window', 'day'],
              ])
                yield* Effect.promise(() => page.locator(`#budget-form [data-choice-${field}="${value}"]`).click())
              yield* fill(page, '#budget-limit', '100000')
              yield* Effect.promise(() => page.locator('#budget-name-toggle').click())
              yield* fill(page, '#budget-name', 'web-tokens')
              yield* seeText(page, '#budget-sentence', '100,000 tokens')
              yield* Effect.promise(() => page.locator('#budget-save').click())
              yield* seeText(page, '#budgets-list [data-budget="web-tokens"]', '100,000 tokens')
              yield* Effect.promise(() => page.close())
            }

            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `budgets-${viewport.name}-${name}.png`)

            yield* fill(page, '#message-draft', `Spend some tokens (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Spent.')
            const expected = phone(viewport) ? '84%' : '42%'
            yield* seeText(page, 'button[data-budget-indicator]', expected)
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('button[data-budget-indicator]').first().getAttribute('data-state')),
              phone(viewport) ? 'alert' : 'ok',
            )
            // The chip never squeezes the title to an ellipsis on a phone: the model chip gives way first. A wide screen
            // names the thread in its tab only (DESIGN.md, Panels 1).
            if (phone(viewport)) {
              // Measured once the header settled: every pinned chip drawn and presence past its first answer (the title
              // keeps its floor whatever presence lists, and chips past the room move into the ⋯).
              yield* seeAttached(page, 'header [data-wb-slot="thread.header.actions"]:not(:has([data-wb-body-loading]))')
              yield* seeAttached(page, 'header button[data-route-sheet-trigger]')
              yield* seeAttached(page, 'header [data-presence]:not([data-presence="reading"])')
              const titleWidth = yield* Effect.promise(() => page.locator('#thread-title').evaluate(element => element.getBoundingClientRect().width))
              assert.isAtLeast(titleWidth, 96, `the title keeps room for a few words (${titleWidth}px)`)
            } else yield* seeText(page, '[data-wb-tab]', 'Spend some tokens')
            yield* shoot('01-header')

            yield* openBudgets(page)
            yield* seeText(page, '#budgets-list', `${phone(viewport) ? '84,000' : '42,000'} tokens of 100,000 tokens today`)
            yield* seeText(page, '#budgets-list [data-budget-percent]', expected)
            yield* shoot('02-settings')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports with a turn each.
      180_000,
    )

    it.effect(
      'a budget holding a run is a palette row, "Resume runs held by <id>", that resumes it',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* openSession(JSON.stringify([{ text: ['Resumed.'], usage: { inputTokens: 10, outputTokens: 2 } }]))
          // Ten tokens a day: the turn's first model call is refused before the provider runs, and the run is held.
          yield* notreCli(home, ['budgets', 'set', 'tiny', '--scope', 'installation', '--metric', 'tokens', '--window', 'day', '--limit', '10'])
          const desktop = yield* open(desktopView)
          yield* fill(desktop, '#message-draft', 'Spend over the budget')
          yield* press(desktop, '#message-draft', 'Enter')
          yield* seeText(desktop, '#run-reason', 'tiny')
          // Raised without resuming: what continues the run is the palette row.
          yield* notreCli(home, ['budgets', 'set', 'tiny', '--limit', '100000000', '--no-resume'])
          const row = '#palette-list [role="option"][data-value=\'action:budgets.resume:row:{"budgetId":"tiny"}\']'
          const palette = (viewport: Viewport, page: Page) =>
            Effect.gen(function* () {
              yield* pressKey(page, `${modKey}+k`)
              yield* seeVisible(page, '#palette-input', 20_000)
              yield* fill(page, '#palette-input', 'resume')
              yield* seeText(page, row, 'Resume runs held by tiny')
              yield* paths.shoot(page, `budgets-${viewport.name}-03-palette-resume.png`)
            })
          const phonePage = yield* open(phoneView)
          yield* palette(phoneView, phonePage)
          yield* Effect.promise(() => phonePage.close())
          yield* palette(desktopView, desktop)
          yield* Effect.promise(() => desktop.locator(row).click())
          yield* seeText(desktop, '#messages', 'Resumed.')
          yield* paths.shoot(desktop, 'budgets-desktop-04-resumed.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, a refused turn, two CLI writes and the resumed turn.
      180_000,
    )

    it.effect(
      'a phone header with every pinned chip drawn still keeps the title room',
      () =>
        Effect.gen(function* () {
          // A turn that spends and parks on its approval: the run stays an agent watching the thread until someone answers.
          const parked = [
            { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }], usage: { inputTokens: 40_000, outputTokens: 2_000 } },
          ]
          const { paths, open, pageErrors, home } = yield* openSession(JSON.stringify(parked))
          yield* notreCli(home, ['plugins', 'enable', 'budgets'])
          // Presence is off in the shipped profile (fdd717fa76f6): the parked run's "2 watching" chip is one of the four.
          yield* notreCli(home, ['plugins', 'enable', 'presence'])
          yield* notreCli(home, ['budgets', 'set', 'web-tokens', '--scope', 'installation', '--metric', 'tokens', '--window', 'day', '--limit', '100000'])
          const page = yield* open(phoneView)
          yield* fill(page, '#message-draft', 'Write a note and wait for my answer')
          yield* press(page, '#message-draft', 'Enter')
          // Every chip that stays on a phone asks for the bar: the budget, Share, "2 watching" and the account's mark.
          yield* seeText(page, 'header button[data-budget-indicator]', '42%')
          yield* seeAttached(page, 'header [data-presence="watching"]')
          yield* seeAttached(page, 'header button[data-route-sheet-trigger]')
          yield* seeAttached(page, 'header [data-wb-slot="thread.header.actions"]:not(:has([data-wb-body-loading]))')
          const title = yield* Effect.promise(() => page.locator('#thread-title').evaluate(element => element.getBoundingClientRect().width))
          assert.isAtLeast(title, 96, `the title keeps room for a few words (${title}px)`)
          const menu = yield* Effect.promise(() => page.locator('#thread-menu').evaluate(element => element.getBoundingClientRect().right))
          assert.isAtMost(menu, phoneView.width, 'the thread menu stays on screen')
          // The chips that do not fit move into the ⋯ (GitHub's and Linear's phone bars) instead of wrapping onto a line the
          // 44 px bar clips, where they stayed in the tab order unseen: every control left in the bar is whole inside it.
          const clipped = yield* Effect.promise(() =>
            page
              .locator('header [data-wb-slot="thread.header.actions"]')
              .first()
              .evaluate(slot => {
                const bar = slot.getBoundingClientRect()
                return [...slot.querySelectorAll('button, a[href], input, [tabindex]:not([tabindex="-1"])')]
                  .filter(control => control.getClientRects().length > 0)
                  .filter(control => {
                    const box = control.getBoundingClientRect()
                    return box.top < bar.top - 1 || box.bottom > bar.bottom + 1 || box.right > bar.right + 1 || box.left < bar.left - 1
                  })
                  .map(control => control.getAttribute('aria-label') ?? control.textContent ?? control.tagName)
              }),
          )
          assert.deepStrictEqual(clipped, [], 'no control is clipped by the bar')
          const spilled = yield* Effect.promise(() =>
            page.locator('header [data-wb-slot-spilled]').evaluateAll(markers => markers.map(marker => marker.getAttribute('data-wb-slot-spilled') ?? '')),
          )
          assert.isNotEmpty(spilled, 'four pinned chips do not fit beside the title on a 390 px phone')
          yield* paths.shoot(page, 'budgets-phone-05-every-chip.png')
          yield* Effect.promise(() => page.locator('#thread-menu').click())
          for (const id of spilled) {
            // The people chip draws nothing while nobody is on another thread, wherever it sits: this home has one person.
            if (id === 'presence.here-now-chip') yield* seeAttached(page, `[data-wb-slot-item="${id}"] [data-here-now="chip-empty"]`)
            else yield* seeVisible(page, `[data-wb-slot-item="${id}"]`)
          }
          yield* paths.shoot(page, 'budgets-phone-06-menu-chips.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, two CLI writes and a turn that parks on its approval.
      180_000,
    )
  })
})
