import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { count, openSession, platform, seeAttached, seeText, seeVisible, text, type Viewport } from '@notrecode/web-testing'

/**
 * The keep-awake status chip on the real app: the plugin holds an OS sleep inhibitor (`keep-awake.mode: on`, applied
 * live through `config.set`, then a fresh page), and the status bar draws `Keeping awake · 1` at 1280 and 390 px — 390
 * with the drawer open and the pill measured at the 44 px touch target. Clicking it names the work holding the machine
 * awake and nothing about how it runs, and with the plugin back on `auto` the same page draws no pill at all.
 * Screenshots under `apps/web/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify([{ text: ['Nothing to run here.'] }])

const chip = '[data-keep-awake="chip"]'
const popover = '[data-keep-awake="popover"]'
const statusRow = '[data-statusbar]'

const phone = (viewport: Viewport) => viewport.width < 768

/** The dev server's door as the page's own connection calls it: the fixture writes and the reads below. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

/** The write that decides whether the plugin holds: applied to the running generation, so the next page sees it. */
const configure = (page: Page, mode: 'on' | 'auto') =>
  Effect.flatMap(door(page), call =>
    // The answer is the write's own report; the reload below is what proves the plugin applied it.
    call('config.set', { key: 'keep-awake.mode', value: mode }).pipe(Effect.asVoid),
  )

/** A page reloaded onto the current configuration, connected again. */
const reload = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.reload())
    yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))
  })

/**
 * The status row the chip lives in: a wide page docks it at the window's bottom, and a phone draws it in the drawer's foot
 * (`shell-view.ts`), so the drawer has to be open. The bottom bar's Threads opens the thread list instead (`8d94106f30b`,
 * `openPhonePanel`), which leaves the bar's items hidden inside the closed drawer.
 */
const openStatusRow = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    if (phone(viewport)) {
      // Put the caret down first, as a tap outside does, so the bar's drawer opens cleanly.
      yield* Effect.promise(() =>
        page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
          if (document.querySelector('#open-sidebar[aria-expanded="true"]') === null) document.querySelector<HTMLElement>('#open-sidebar')?.click()
        }),
      )
    }
    yield* seeAttached(page, statusRow)
  })

describe('web: keep-awake chip', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws "Keeping awake · 1" while a hold is active, names the holder on click, and nothing when idle',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(script)

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${name}-${viewport.name}.png`)

            // A hold that is on from boot, so the first `keepAwake.watch` push carries it and the page never has to race a run.
            yield* configure(page, 'on')
            yield* reload(page)
            yield* openStatusRow(page, viewport)

            // 15 s, not seeVisible's 5: a cold start under load (load1m ~13 on build-box) took longer than 5 s to get the
            // first `keepAwake.watch` push after the reload, and the chip then showed; the hold itself is not slower.
            yield* seeVisible(page, chip, 15_000)
            yield* seeText(page, chip, 'Keeping awake · 1')
            yield* shoot('keep-awake-01-held')

            // A phone lifts every control to the 44 px touch target (`button-classes.ts`, `press.phone`).
            if (phone(viewport)) {
              const box = yield* Effect.promise(() => page.locator(chip).first().boundingBox())
              assert.isNotNull(box, 'the chip is drawn before it is measured')
              assert.isAtLeast(box.height, 44, `the chip keeps a 44 px target on a phone (height ${box.height})`)
              assert.isAtLeast(box.width, 44, `the chip keeps a 44 px target on a phone (width ${box.width})`)
              // Council round 10 (codex-ask20): a narrow bar drops whole items, never cuts one mid-word ("Keeping awak").
              const cut = yield* Effect.promise(() =>
                page.evaluate(() => {
                  const region = document.querySelector('[data-statusbar] > [data-ui-region]')
                  if (region === null) return ['no plugin region']
                  const bounds = region.getBoundingClientRect()
                  return [...region.children].flatMap(item => {
                    const box = item.getBoundingClientRect()
                    const shown = box.width > 0 && box.top < bounds.bottom && box.bottom > bounds.top
                    return shown && (box.right > bounds.right + 0.5 || item.scrollWidth > item.clientWidth + 0.5) ? [item.textContent ?? ''] : []
                  })
                }),
              )
              assert.deepStrictEqual(cut, [], 'every status item a phone shows is whole')
            }

            // Clicking names the work: its own words, never a command line or a path.
            yield* Effect.promise(() => page.locator(chip).first().click())
            yield* seeVisible(page, popover)
            yield* seeText(page, popover, 'the plugin is set to on')
            const shown = yield* text(page, popover)
            assert.notInclude(shown, 'caffeinate')
            assert.notInclude(shown, 'systemd-inhibit')
            assert.notInclude(shown, 'powershell')
            assert.notInclude(shown, '/', 'the popover names no path')
            yield* shoot('keep-awake-02-popover')

            // Back on `auto` with nothing in flight: the same island draws no pill at all.
            yield* configure(page, 'auto')
            yield* reload(page)
            yield* openStatusRow(page, viewport)
            assert.strictEqual(yield* count(page, chip, 'Keeping awake'), 0, 'an idle machine carries no pill')
            yield* shoot('keep-awake-03-idle')
          }

          assert.deepStrictEqual(pageErrors, [], 'the page reported no error')
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then applies a config, reloads and drives two viewports:
      // measured ~70 s on a loaded machine.
      180_000,
    )
  })
})
