import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { click, count, fill, openSession, openSettings, platform, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

const row = (key: string) => `li[data-key="${key}"]`

/** Leaves the field, so the browser fires `change` and the view commits the value. */
const commit = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).blur())

interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** A control is drawn whole when its box stays inside the box that holds it: none clipped by a scroll container. */
const seeInside = (inner: Box | null, outer: Box | null, label: string) => {
  assert.isNotNull(inner, `${label} is drawn before it is measured`)
  assert.isNotNull(outer, `${label} is measured against a drawn dialog`)
  assert.isAtLeast(inner.x, outer.x - 1, `${label} starts inside the dialog (left ${inner.x}, dialog ${outer.x})`)
  assert.isAtMost(
    inner.x + inner.width,
    outer.x + outer.width + 1,
    `${label} ends inside the dialog (right ${inner.x + inner.width}, dialog ${outer.x + outer.width})`,
  )
  assert.isAtLeast(inner.y, outer.y - 1, `${label} starts inside the dialog (top ${inner.y}, dialog ${outer.y})`)
  assert.isAtMost(
    inner.y + inner.height,
    outer.y + outer.height + 1,
    `${label} ends inside the dialog (bottom ${inner.y + inner.height}, dialog ${outer.y + outer.height})`,
  )
}

describe('Settings > General', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'edits a setting from its Schema form, filters non-defaults and resets it',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]')
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `config-${viewport.name}-${name}.png`)
            yield* openSettings(page, viewport)
            // A phone opens Settings on its full-screen section list; General is the section this test edits.
            yield* settingsTab(page, 'General')
            // General names no count once read (DSH's General): it has read the settings when the count is no longer busy.
            yield* seeAttached(page, '[data-settings-section-panel="general"] #config-count[aria-busy="false"]')
            // A group opens on a press: until then it is its head, with how many settings it holds.
            yield* seeAttached(page, '#config-group-runs[aria-expanded="false"]')
            yield* Effect.promise(() => page.locator('#config-group-runs').click())
            yield* seeAttached(page, '#config-group-runs[aria-expanded="true"]')
            yield* seeAttached(page, `${row('runs.pollIntervalMillis')}[data-modified="false"]`)
            yield* shoot('01-general')

            // Owner r26: General names which notrecode runs (About) and offers no switch for the web plugin it is drawn by.
            yield* seeAttached(page, '#config-version')
            assert.strictEqual(yield* count(page, row('web.enabled'), ''), 0, 'no Web enabled inside the web UI')
            yield* Effect.promise(() => page.locator('#config-version').scrollIntoViewIfNeeded())
            yield* shoot('04-about')
            yield* Effect.promise(() => page.locator(row('web.statusChips')).scrollIntoViewIfNeeded())
            yield* shoot('05-status-chips')
            // A list with a declared source picks from the operations the registry lists, no free text.
            yield* fill(page, '#config-search', 'guard checks')
            // Budgets is off: a search folds its settings under its name with Enable, one press from its rows.
            yield* seeAttached(page, '#config-enable-budgets')
            yield* Effect.promise(() => page.locator('#config-group-budgets').click())
            yield* seeAttached(page, `${row('budgets.operations')} [data-setting-source]`)
            yield* shoot('06-source-list')
            yield* fill(page, '#config-search', '')
            yield* seeAttached(page, '[data-settings-section-panel="general"] #config-count[aria-busy="false"]')
            // Settings › Plugins: tag chips over the list, and a plugin's sheet draws Settings' own rows.
            yield* settingsTab(page, 'Plugins')
            yield* seeAttached(page, '#plugin-tags')
            yield* shoot('07-plugin-tags')
            yield* Effect.promise(() => page.locator('#plugin-list button[aria-label="threads details"]').click())
            yield* seeAttached(page, '#plugin-config [data-key="threads.settleAfterHours"]')
            yield* Effect.promise(() => page.locator('#plugin-config').scrollIntoViewIfNeeded())
            yield* shoot('08-plugin-settings')
            yield* settingsTab(page, 'General')
            yield* seeAttached(page, '[data-settings-section-panel="general"] #config-count[aria-busy="false"]')
            yield* Effect.promise(() => page.locator('#config-group-runs').click())
            yield* seeAttached(page, '#config-group-runs[aria-expanded="true"]')

            // A number field from the Schema: committed on change, written by config.set, marked modified with its source.
            yield* fill(page, '#setting-runs-pollIntervalMillis', '250')
            yield* commit(page, '#setting-runs-pollIntervalMillis')
            yield* seeText(page, '#config-notice', 'Saved runs.pollIntervalMillis')
            yield* seeAttached(page, `${row('runs.pollIntervalMillis')}[data-modified="true"]`)
            yield* seeText(page, row('runs.pollIntervalMillis'), 'Set in installation')

            // A refused value says why under its row and writes nothing.
            yield* fill(page, '#setting-runs-pollIntervalMillis', '1')
            yield* commit(page, '#setting-runs-pollIntervalMillis')
            yield* seeAttached(page, `${row('runs.pollIntervalMillis')} [role="alert"]`)

            // Modified: only what differs from the defaults (the dev config sets the server and approvals too), as
            // search results read again as they open.
            yield* Effect.promise(() => page.locator('#config-modified').click())
            yield* seeAttached(page, '[data-settings-section-panel="search"] #config-count[aria-busy="false"]')
            yield* Effect.promise(() => page.locator(row('trust.reaskOnChange')).waitFor({ state: 'detached', timeout: 0 }))
            assert.strictEqual(yield* count(page, row('runs.pollIntervalMillis'), ''), 1)
            yield* fill(page, '#config-search', 'poll')
            yield* seeText(page, '#config-count', '1 of')
            yield* shoot('02-modified')
            // No search and Modified off again: General, as it was.
            yield* fill(page, '#config-search', '')
            yield* Effect.promise(() => page.locator('#config-modified').click())
            yield* seeAttached(page, '[data-settings-section-panel="general"] #config-count[aria-busy="false"]')
            // General's groups start closed again: open the one this test edits.
            yield* Effect.promise(() => page.locator('#config-group-runs').click())
            yield* seeAttached(page, '#config-group-runs[aria-expanded="true"]')

            // The next viewport starts from the defaults again.
            yield* click(page, 'button', 'Reset runs.pollIntervalMillis to default')
            yield* seeAttached(page, `${row('runs.pollIntervalMillis')}[data-modified="false"]`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )

    // The section list, not a horizontal tab strip: with the built-ins, the Settings islands and one tab per plugin
    // section, the strip hid 2 of 11 sections at 1280 px and 7 of 11 on a phone (QA 2026-11-26, B-fresh-settings-00 and
    // E-phone-05). Every section is reachable, whole inside the dialog, and its panel opens; a phone pushes the panel
    // behind a Back control with 44 px targets.
    const sectionViewports: ReadonlyArray<Viewport> = [
      { name: 'desktop', width: 1280, height: 800 },
      { name: 'phone', width: 390, height: 844, touch: true },
    ]

    it.effect(
      'lists every Settings section in a vertical list, whole inside the dialog, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]')
          for (const viewport of sectionViewports) {
            const page = yield* open(viewport)
            const phone = viewport.touch === true
            const shoot = (name: string) => paths.shoot(page, `settings-sections-${viewport.name}-${name}.png`)
            yield* openSettings(page, viewport)
            const dialog = page.getByRole('dialog')
            const sheet = dialog.locator('[data-settings-expanded]')
            const tablist = dialog.getByRole('tablist', { name: 'Settings sections' })
            yield* seeAttached(page, '[role="tablist"][aria-label="Settings sections"]')
            yield* Effect.promise(() => sheet.waitFor())

            // The list is vertical and grouped. The registered islands and the plugins' sections arrive with the page's
            // plugin UI: once one of them is listed the list is past the filter threshold, and the box filters it.
            assert.strictEqual(yield* Effect.promise(() => tablist.getAttribute('aria-orientation')), 'vertical')
            const tabs = tablist.getByRole('tab')
            const settled = yield* Effect.promise(() =>
              page
                .waitForFunction(() => document.querySelectorAll('[aria-label="Settings sections"] [role="tab"]').length > 8, undefined, {
                  timeout: 20_000,
                })
                .then(
                  () => true,
                  () => false,
                ),
            )
            const total = yield* Effect.promise(() => tabs.count())
            assert.isAtLeast(total, 7, `the Settings sections are listed (${total})`)
            // Groups by their name, not their heading: a group named after its own section (General, Plugins) draws none.
            const groups = yield* Effect.promise(() =>
              dialog.locator('[data-settings-group]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-settings-group'))),
            )
            assert.include(groups, 'General')
            assert.include(groups, 'Plugins')
            if (settled) {
              // The search narrows the list, and clearing it brings every section back.
              const filter = page.locator('#config-search')
              yield* Effect.promise(() => filter.waitFor())
              yield* Effect.promise(() => filter.fill('past sessions'))
              yield* Effect.promise(() => page.waitForFunction(() => document.querySelectorAll('[aria-label="Settings sections"] [role="tab"]').length < 8))
              yield* Effect.promise(() => filter.fill(''))
              yield* Effect.promise(() =>
                // At least the sections counted before the filter: a plugin's section can still arrive while the filter is on.
                page.waitForFunction(count => document.querySelectorAll('[aria-label="Settings sections"] [role="tab"]').length >= count, total),
              )
            }
            yield* shoot('01-list')

            // Keyboard: the arrows move the focus, Enter opens the focused section (the APG's vertical tabs).
            if (!phone) {
              const first = tabs.first()
              yield* Effect.promise(() => first.focus())
              const secondLabel = yield* Effect.promise(() => tabs.nth(1).innerText())
              const secondSection = yield* Effect.promise(() => tabs.nth(1).getAttribute('data-settings-section'))
              yield* Effect.promise(() => page.keyboard.press('ArrowDown'))
              // The focus Command runs after the render: wait for the DOM signal instead of reading at once.
              yield* Effect.promise(() => page.waitForFunction(label => document.activeElement?.textContent === label, secondLabel))
              const focusedOn = yield* Effect.promise(() => page.evaluate(() => document.activeElement?.textContent ?? ''))
              assert.include(focusedOn, secondLabel, 'ArrowDown moves the focus to the next section')
              yield* Effect.promise(() => page.keyboard.press('Enter'))
              yield* Effect.promise(() =>
                page.waitForFunction(
                  section =>
                    document.querySelector('[aria-label="Settings sections"] [aria-selected="true"]')?.getAttribute('data-settings-section') === section,
                  secondSection,
                ),
              )
              assert.strictEqual(yield* Effect.promise(() => tabs.nth(1).getAttribute('aria-selected')), 'true')
            }

            // Every section: whole inside the dialog, its own panel when opened, 44 px on a phone. The dialog's panel
            // follows the shown section (a short body shrinks it), and a phone's sheet is the dialog itself, so measure
            // the current box for each section instead of one captured box.
            const frame = phone ? sheet : sheet.locator('..')
            // A screenshot's write takes long enough for the plugins' own sections to arrive, so the rows are read
            // again here rather than trusting the count taken before it.
            const labels = yield* Effect.promise(() => tabs.allTextContents())
            const rows = labels.length
            assert.isAtLeast(rows, total, `the listed sections are still there (${rows} of ${total})`)
            // Every section a view draws, and the first of the plugins' settings forms: the rest draw that same form.
            const values = yield* Effect.promise(() => tabs.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-settings-section') ?? '')))
            const firstForm = values.findIndex(value => value.startsWith('config:'))
            // A row with ↗ opens its page in the layout, not a panel here (settings-r13 covers that press).
            const opensPage = yield* Effect.promise(() => tabs.evaluateAll(nodes => nodes.map(node => node.querySelector('[data-settings-opens]') !== null)))
            for (let index = 0; index < rows; index += 1) {
              if ((values[index] ?? '').startsWith('config:') && index !== firstForm) continue
              const tab = tabs.nth(index)
              yield* Effect.promise(() => tab.scrollIntoViewIfNeeded())
              assert.isTrue(yield* Effect.promise(() => tab.isVisible()), `${labels[index]} is visible`)
              const box = yield* Effect.promise(() => tab.boundingBox())
              seeInside(box, yield* Effect.promise(() => frame.boundingBox()), `the ${labels[index]} section`)
              if (phone) assert.isAtLeast(box?.height ?? 0, 44, `the ${labels[index]} section keeps a 44 px target`)
              if (opensPage[index] === true) continue

              const value = yield* Effect.promise(() => tab.getAttribute('data-settings-section'))
              yield* Effect.promise(() => tab.click())
              // The panel names the section it draws once the update landed: the selection assertion below then sees it.
              const panel = dialog.locator(`#settings-section-panel[data-settings-section-panel="${value}"]`)
              yield* Effect.promise(() => panel.waitFor())
              assert.strictEqual(yield* Effect.promise(() => panel.locator('#settings-section-title').innerText()), labels[index], `${labels[index]} opens`)
              // A phone replaces the list with the panel, so its row is gone by now; a wide screen keeps it selected.
              // The list is an island that hears the shown section a moment after the panel draws it.
              if (!phone)
                yield* Effect.promise(() =>
                  dialog.locator(`[aria-label="Settings sections"] [data-settings-section="${value}"][aria-selected="true"]`).waitFor({ timeout: 5_000 }),
                )
              seeInside(yield* Effect.promise(() => panel.boundingBox()), yield* Effect.promise(() => frame.boundingBox()), `the ${labels[index]} panel`)

              if (phone) {
                const back = page.locator('#settings-section-back')
                yield* Effect.promise(() => back.waitFor())
                const backBox = yield* Effect.promise(() => back.boundingBox())
                assert.isAtLeast(backBox?.height ?? 0, 44, 'Back keeps a 44 px target')
                assert.isAtLeast(backBox?.width ?? 0, 44, 'Back keeps a 44 px target')
                yield* Effect.promise(() => back.click())
                yield* Effect.promise(() => tablist.waitFor())
              }
            }

            if (phone) {
              yield* Effect.promise(() => tabs.first().click())
              yield* Effect.promise(() => page.locator('#settings-section-panel').waitFor())
              yield* shoot('02-section')
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // One dev process, Chromium, and two viewports of 11+ sections opened one by one (the phone pushing each panel
      // and coming back), with screenshots: measured 50.7 s alone and 85 s on a loaded machine.
      120_000,
    )
  })
})
