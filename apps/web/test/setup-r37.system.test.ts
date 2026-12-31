import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { openMenu, openSession, platform, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * Owner round 37's second pass, on a scratch instance (scripted model, no provider key): the theme cards draw each
 * theme's own still picture (Settings › Appearance and the setup page's theme screen), the first task is Explain this
 * repo and its answer carries a receipt line, Finish later keeps the place the next visit opens, and the composer's
 * picker groups the models by the account that runs them. Screenshots (`NOTRECODE_SCREENSHOTS=1`):
 * `apps/web/artifacts/setup-page/setup-*-0{2,6}-*.png`, `themes/theme-cards-*.png`, `threads/first-answer-receipt-*.png`,
 * `accounts-r37/picker-groups-*.png`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const panel = '[data-settings-panel]'

describe('owner round 37: setup, themes, receipt and picker', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'theme cards draw each theme’s picture, Explain this project answers with a receipt, Finish later resumes, the picker groups by account',
      () =>
        Effect.gen(function* () {
          const { paths, open, openAt, pageErrors, invoke } = yield* openSession(
            JSON.stringify([{ text: ['A small CLI that greets people, laid out as src/ and test/.'] }]),
            {
              env: { NOTRECODE_WEB_SETTINGS_OPENS_IN: 'tab' },
            },
          )
          for (const viewport of [desktop, phone]) {
            // The setup page's theme screen: the scheme cards, then every theme as a card with its own still picture.
            const theme = yield* openAt(viewport, '/?setup=theme')
            // A card draws its picture once it scrolls into view.
            yield* seeAttached(theme, '#setup-theme-cards [data-theme-name="koi-pond"]')
            yield* Effect.promise(() => theme.locator('#setup-theme-cards [data-theme-name="koi-pond"]').scrollIntoViewIfNeeded())
            yield* seeAttached(theme, '#setup-theme-cards [data-theme-name="koi-pond"] notre-theme-preview [data-theme-scene="koi-pond"] >> nth=0')
            yield* Effect.promise(() => theme.locator('#setup-theme-cards [data-theme-name="koi-mosaic"]').scrollIntoViewIfNeeded())
            yield* seeAttached(theme, '#setup-theme-cards [data-theme-name="koi-mosaic"] notre-theme-preview > * >> nth=0')
            assert.isAbove(yield* Effect.promise(() => theme.locator('#setup-theme-cards [data-theme-animated]').count()), 0, 'the moving themes are marked')
            yield* Effect.promise(() => theme.locator('#setup-theme-cards [data-theme-name="koi-pond"]').scrollIntoViewIfNeeded())
            yield* paths.shoot(theme, `setup-page/setup-${viewport.name}-02-theme.png`)
            yield* Effect.promise(() => theme.close())

            // The first task: the account that answers, and one Explain this project button.
            const task = yield* openAt(viewport, '/?setup=thread')
            yield* seeText(task, '#setup-title', 'Explain this project')
            yield* seeAttached(task, '#setup-page [data-setup-primary]')
            yield* paths.shoot(task, `setup-page/setup-${viewport.name}-06-explain.png`)
            yield* Effect.promise(() => task.close())

            // Settings › Appearance draws the same cards.
            const settings = yield* open(viewport)
            yield* openMenu(settings, viewport)
            yield* Effect.promise(() => settings.getByRole('button', { name: 'Settings', exact: true }).click())
            if (viewport.touch === true) yield* Effect.promise(() => settings.locator(`${panel} [data-settings-section="general"]`).click())
            // Settings › Appearance draws the same switch: Light, Dark and System in one segmented control, the themes
            // listed small under Still and Animated, and the theme the pointer is over drawn in the scoped pane beside the
            // list (owner round 41 replaced the folding row this test used to open: there is no `#config-themes` anymore).
            yield* seeVisible(settings, `${panel} [role="radiogroup"][aria-label="Appearance"]`, 20_000)
            assert.strictEqual(
              yield* Effect.promise(() => settings.locator(`${panel} [data-theme-mode]`).count()),
              3,
              'Light, Dark and System are one segmented control',
            )
            assert.isAbove(yield* Effect.promise(() => settings.locator(`${panel} [data-theme-name]`).count()), 0, 'the themes are listed')
            yield* Effect.promise(() => settings.locator(`${panel} [data-theme-name="koi-mosaic"]`).scrollIntoViewIfNeeded())
            // A pick is what puts the theme in the scoped pane, on a phone as on a desktop: touching is the same command.
            yield* Effect.promise(() => settings.locator(`${panel} [data-theme-name="koi-mosaic"]`).click())
            yield* seeAttached(settings, `${panel} [data-theme-pane="koi-mosaic"] notre-theme-preview > * >> nth=0`)
            yield* Effect.promise(() => settings.mouse.move(0, 0))
            yield* paths.shoot(settings, `themes/theme-cards-${viewport.name}.png`)
            yield* Effect.promise(() => settings.close())

            // The composer's picker: the models under the account that runs them.
            const picker = yield* open(viewport)
            yield* Effect.promise(() => picker.locator('#model-chip').first().click())
            yield* seeAttached(picker, '#model-picker [data-picker-group] [data-part="picker-group-title"] >> nth=0')
            yield* paths.shoot(picker, `accounts-r37/picker-groups-${viewport.name}.png`)
            yield* Effect.promise(() => picker.close())
          }

          // A new user has not chosen approvals: the dev fixture's config answers approvals.mode, which would make the
          // approvals step read done and a saved place there move on to the first screen still to do. Unset it as the
          // first-run tests do (`clearApprovalsChoice`), on the running server so the next page reads it.
          yield* invoke('config.unset', { key: 'approvals.mode' })
          // Finish later keeps the place: the next visit to ?setup opens it again.
          const later = yield* openAt(desktop, '/?setup=harness%2Fapprovals')
          yield* seeAttached(later, '#setup-leave')
          yield* Effect.promise(() => later.locator('#setup-leave').click())
          yield* Effect.promise(() => later.waitForURL(url => !url.search.includes('setup')))
          yield* Effect.promise(() => later.close())
          const back = yield* openAt(desktop, '/?setup')
          yield* seeText(back, '#setup-title', 'Choose what agents may do unasked')
          yield* Effect.promise(() => back.close())

          // Explain this project runs the first task; its answer carries the receipt line.
          const run = yield* openAt(desktop, '/?setup=thread')
          yield* Effect.promise(() => run.locator('#setup-page [data-setup-primary]').click())
          yield* seeText(run, '#setup-title', 'You’re all set')
          yield* Effect.promise(() => run.getByRole('button', { name: 'See the answer' }).click())
          yield* seeAttached(run, '[data-part="answer-receipt"] >> nth=0')
          const receipt = yield* Effect.promise(() => run.locator('[data-part="answer-receipt"]').first().innerText())
          assert.match(receipt, /^Answered on .+ · scripted\/default$/u, 'the scripted provider has no account to name')
          yield* paths.shoot(run, 'threads/first-answer-receipt-desktop.png')
          yield* Effect.promise(() => run.setViewportSize({ width: phone.width, height: phone.height }))
          yield* paths.shoot(run, 'threads/first-answer-receipt-phone.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, Chromium, two viewports, five screens each and one scripted turn.
      180_000,
    )
  })
})
