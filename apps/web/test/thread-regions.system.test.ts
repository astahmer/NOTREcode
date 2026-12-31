import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { ShellRegions } from '../src/web/shell/regions.ts'
import { ThreadRegions } from '@notrecode/threads/web/thread-regions'
import { settingsTab, openSettings, openSession, platform, pressKey, seeText, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * The thread panel's regions on the real page (`plans/work`, U5): a thread tab's header, body and composer are each a
 * named slot, its built-in content a core item, and the region and item wrappers are `display: contents`, so the page a
 * person sees is the one it was before the wrappers. The four shots are the evidence: a wide page and a phone, light
 * and dark, each with a thread open.
 *
 * Every named region is reachable, but the start bar's (`thread.start`: the folder, where it works and the machine) is
 * the new-thread page's alone (R13-I): a thread that exists never moves, so the test reads that region on the start page
 * and its absence, with the quiet folder chip in the composer's start group, on the thread it opens.
 *
 * The header boxes are the guard for the flattening: the panel's own elements are the row's flex items now, so the model
 * chip still leads the row at its left and the commands control still ends it at its right.
 */

/** The four looks the evidence is shot in: a wide page and a phone, light and dark, each its own page. */
const looks: ReadonlyArray<{ readonly id: string; readonly viewport: Viewport; readonly phone: boolean }> = [
  { id: 'u5-desktop-light', viewport: { name: 'desktop-light', width: 1440, height: 800, colorScheme: 'light' }, phone: false },
  { id: 'u5-desktop-dark', viewport: { name: 'desktop-dark', width: 1440, height: 800, colorScheme: 'dark' }, phone: false },
  { id: 'u5-phone-light', viewport: { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true }, phone: true },
  { id: 'u5-phone-dark', viewport: { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true }, phone: true },
]

/** One answer per look: a page sends its draft and the scripted model answers it, which opens the thread. */
const script = JSON.stringify(looks.map(() => ({ text: ['Answered.'] })))

const regions = {
  'thread.header': ['core:back', 'core:lead-actions', 'core:title', 'core:actions', 'core:run-state', 'core:replay', 'core:launchers', 'core:trail'],
  'thread.body': ['core:landing', 'core:onboarding', 'core:shared', 'core:timeline', 'core:run-control'],
  'thread.composer': ['core:request', 'core:notices', 'core:composer', 'core:reader'],
  'thread.composer.start': ['core:attach', 'core:plan', 'core:quota', 'core:folder', 'core:status', 'core:messages'],
  'thread.composer.end': ['core:more', 'models.picker', 'core:context', 'core:send'],
  'thread.composer.dock': ['core:live', 'core:queue', 'core:context'],
  'thread.composer.meter': ['core:folder', 'core:quota'],
  'thread.start': ['core:project', 'core:where'],
  'thread.rail': ['core:rail'],
} as const

/** The items a new thread's page leaves out until its first send (`threadOnly` in the threads plugin's regions). */
const threadOnlyItems: ReadonlySet<string> = new Set(['core:shared', 'core:timeline', 'core:run-control', 'core:request', 'core:status', 'core:messages'])

/** The row's items an open thread on a wide page draws on the meter line instead (`threadControls`). */
const onMeter: ReadonlySet<string> = new Set(['core:folder', 'core:quota'])

/** Which of the two homes of the folder and auto-retry a region drops: the meter line keeps them on a wide open thread only. */
const leftOut = (name: string, id: string, { start, phone }: { readonly start: boolean; readonly phone: boolean }) => {
  if (!onMeter.has(id)) return false
  const meterHolds = !start && !phone
  return name === ThreadRegions.composerMeter ? !meterHolds : name === ThreadRegions.composerStart && meterHolds
}

/**
 * Every region drawn in the thread panel, its items in order, and the two wrappers the shell added. `start` is the page
 * the snapshot is read on: the new-thread page draws the start bar's region and its wrapper, an open thread neither.
 */
const conform = (page: Page, { start, phone }: { readonly start: boolean; readonly phone: boolean }) =>
  Effect.promise(async () => {
    const state = await page.evaluate(start => {
      const panel = document.querySelector(start ? '[data-thread-panel=""]' : '[data-thread-panel]:not([data-thread-panel=""])')
      if (panel === null) return null
      // The dock is drawn in two halves, the rows that stay on the composer and those Status folds: one region, all its items.
      const drawn = [...new Set([...panel.querySelectorAll('[data-ui-region]')].map(region => region.getAttribute('data-ui-region') ?? ''))]
      return {
        drawn,
        items: Object.fromEntries(
          drawn.map(name => [name, [...panel.querySelectorAll(`[data-ui-region="${name}"] > *`)].map(item => item.getAttribute('data-ui-item'))]),
        ),
        wrapperless: [...panel.querySelectorAll('[data-ui-region] > *')].every(item => item.hasAttribute('data-ui-item')),
        startBar: panel.querySelector('[data-part="start-bar-row"]') !== null,
        header: panel.querySelector('header')?.getBoundingClientRect() ?? null,
        panelHeight: panel.getBoundingClientRect().height,
        chip: panel.querySelector('[data-part="composer-card"] [data-ui-item="models.picker"] button')?.getBoundingClientRect() ?? null,
        runState: panel.querySelector('[data-ui-item="core:run-state"] > *')?.getBoundingClientRect() ?? null,
        replay: panel.querySelector('[data-ui-item="core:replay"] > *')?.getBoundingClientRect() ?? null,
        trail: panel.querySelector('[data-ui-item="core:trail"] [id^="thread-menu"]')?.getBoundingClientRect() ?? null,
        launchers: panel.querySelector('[data-ui-item="core:launchers"] > *')?.getBoundingClientRect() ?? null,
        composer: panel.querySelector('[data-ui-region="thread.composer"] [data-composer-island]')?.getBoundingClientRect() ?? null,
      }
    }, start)
    assert.isNotNull(state, start ? 'the new-thread page draws its panel' : 'a thread tab is open')
    if (state === null) return state
    // Replay mode's dock is drawn only while a thread replays (`thread-view-replay.test.ts`, `multiplayer.system.test.ts`);
    // the Working line's region only while an open thread's turn works, which the scripted answer may already have ended,
    // so an open thread may or may not draw it; the composer binder is no region of the panel (the composer island draws
    // its plugin items itself, once it knows the thread).
    const expected: ReadonlyArray<string> = Object.values(ThreadRegions).filter(
      name =>
        (start || name !== ThreadRegions.start) &&
        name !== ThreadRegions.composerWorking &&
        name !== ThreadRegions.replay &&
        name !== ThreadRegions.composerBinder &&
        name !== ThreadRegions.composerLead,
    )
    assert.deepStrictEqual(
      // A phone's new-thread page also holds the shell's landing region (the threads plugin's list): not a thread region.
      state.drawn.filter(name => name !== ShellRegions.phoneLanding && (start || name !== ThreadRegions.composerWorking)).toSorted(),
      expected.toSorted(),
      start
        ? 'the new-thread page draws each of its regions, the start bar’s among them'
        : 'an open thread draws each region but the start bar’s, which only a new thread picks',
    )
    assert.strictEqual(state.startBar, start, start ? 'the new-thread page draws the start bar' : 'an open thread draws no start bar')
    // Plugin items (the agent preset in the start group) register as their plugin's UI arrives: the core items are the panel's.
    for (const [name, ids] of Object.entries(regions).filter(([name]) => expected.includes(name)))
      assert.deepStrictEqual(
        (state.items[name] ?? []).filter((id: string | null) => id?.startsWith('core:') === true),
        // The map names the plugin items beside the core ones (`models.picker`); only the core items are the panel's. The
        // timeline and the run card are thread-only: a new thread's page draws neither until its first send.
        ids.filter(id => id.startsWith('core:') && !(start && threadOnlyItems.has(id)) && !leftOut(name, id, { start, phone })),
        `${name} draws its core items in order`,
      )
    assert.isTrue(state.wrapperless, 'every child of a region is an item')
    return state
  })

describe('the thread panel’s regions on the real page', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws a thread tab’s header, body and composer through their regions, on the wide page and the phone',
      () =>
        Effect.gen(function* () {
          // A home of this test's own, with every profile variable pinned under it: the first-run card settles on the
          // same line on any machine, so the shots are the panel's and not the developer's logins.
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-thread-regions-' })
          const home = path.join(scratch, 'home')
          yield* fs.makeDirectory(home, { recursive: true })
          const { paths, open, pageErrors, invoke } = yield* openSession(script, {
            env: {
              NOTRECODE_WEB_OWNER: '1',
              HOME: home,
              CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
              CODEX_HOME: path.join(home, '.codex'),
              OPENCODE_CONFIG_DIR: path.join(home, '.config', 'opencode'),
              XDG_DATA_HOME: path.join(home, '.local', 'share'),
            },
          })
          // Auto-retry is readable only with its settings provider active in this scratch installation.
          for (const id of ['ai-accounts', 'agent-runtimes']) yield* invoke('plugins.enable', { id })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          for (const look of looks) {
            const page = yield* open(look.viewport)
            yield* waitStep({ page, step: 'the thread layout loaded', locator: page.locator('#thread-view [data-wb-root]:not([data-wb-loading])') })
            // The new-thread page draws the start bar's region: the folder, where it works and the machine are picked
            // here once, then never again (R13-I).
            yield* waitStep({ page, step: 'the start bar drew', locator: page.locator('[data-part="start-bar-row"]') })
            yield* conform(page, { start: true, phone: look.phone })
            // A draft sent opens the thread: the panel's thread id stops being empty.
            yield* waitStep({ page, step: 'the composer drew', locator: page.locator('#message-draft') })
            yield* Effect.promise(() => page.locator('#message-draft').click())
            yield* Effect.promise(() => page.keyboard.type(`Hello from ${look.id}`))
            yield* pressKey(page, 'Enter')
            yield* seeText(page, '#messages', `Hello from ${look.id}`)
            yield* seeText(page, '#messages', 'Answered.')
            yield* waitStep({ page, step: 'the thread tab drew', locator: page.locator('[data-thread-panel]:not([data-thread-panel=""])') })
            // The models seat is a plugin item (`models.picker`): its island body loads after the panel, so wait for the chip.
            yield* waitStep({
              page,
              step: 'the model chip drew',
              locator: page.locator('[data-part="composer-card"] [data-ui-item="models.picker"] button').first(),
              state: 'attached',
            })

            // The thread's own panel draws every region but the start bar's: its folder is the quiet chip in the
            // composer's start group, and the start bar is gone with the page that picked it.
            const state = yield* conform(page, { start: false, phone: look.phone })
            // The wrappers have no box: the panel still fills its height, its header keeps its touch height, and the
            // composer sits at the bottom of the column.
            assert.isAtLeast(Math.round(state.panelHeight), look.phone ? 640 : 700, 'the panel fills its area')
            assert.isNotNull(state.header, 'the header drew')
            assert.isNotNull(state.composer, 'the composer is inside its region')
            assert.isNotNull(state.chip, 'the model chip drew inside the composer card')
            assert.isNotNull(state.runState, 'the run state drew')
            if (state.header === null || state.chip === null || state.runState === null) continue
            assert.isAtLeast(Math.round(state.header.height), look.phone ? 52 : 44, 'the header keeps its height')
            // DSH's layout: the model chip sits in the composer card under the header; the run state and Replay sit at the
            // header row's end, then the thread's panel launchers (owner 2026-12-07), then DSH's trail (the thread's ⋯ and the
            // right panel's toggle, owner round 4).
            assert.isAbove(Math.round(state.chip.top), Math.round(state.header.bottom), 'the chip is below the header, in the composer')
            if (!look.phone && state.trail !== null) {
              // Replay is the ⋯'s entry; the bar draws only Back to live during a replay (owner round 44).
              const last = state.replay ?? state.runState
              if (state.replay !== null) assert.isAtMost(Math.round(state.runState.right), Math.round(last.left + 1), 'the run state comes before Replay')
              const next = state.launchers ?? state.trail
              assert.isAtMost(Math.round(last.right), Math.round(next.left), 'Replay comes before the launchers and the trail')
              assert.isBelow(Math.round(next.left - last.right), 24, 'the run state and Replay sit at the row’s end, before the launchers and the trail')
              if (state.launchers !== null) {
                assert.isAtMost(Math.round(state.launchers.right), Math.round(state.trail.left), 'the launchers come before the trail')
                assert.isBelow(Math.round(state.trail.left - state.launchers.right), 24, 'the launchers sit right before the trail')
              }
            }
            if (!look.phone) assert.isNotNull(state.trail, 'the header ends with the trail')
            yield* paths.shoot(page, `${look.id}-v3.png`)
            if (look.viewport.colorScheme === 'light') {
              const enabled = page.locator('[data-quota-toggle][aria-checked="true"]').first()
              yield* waitStep({ page, step: 'Auto-retry enabled', locator: enabled, state: 'attached' })
              const mode = page.locator(look.phone ? '[data-more-entry="page:approval-mode"]' : '[data-approval-mode-chip="Full access"]').first()
              yield* waitStep({ page, step: 'Full access loaded', locator: page.locator('[data-approval-mode-chip="Full access"]').first(), state: 'attached' })
              const more = page.locator('[data-ui-item="core:more"] button').first()
              const quota = page.locator(look.phone ? '[data-more-entry="page:quota"]' : '[data-quota-toggle]').first()
              const folder = page.locator(look.phone ? '[data-more-entry="page:folder"]' : '[data-ui-item="core:folder"] button').first()
              const menu = page.locator('[data-part="part-menu"]')
              if (look.phone) {
                yield* paths.shoot(page, `${look.id}-footer-before-v3.png`)
                yield* Effect.promise(() => more.click())
              }
              const usage = page.locator('[data-more-entry="page:usage"]')
              const stats = page.locator('[data-meter="stats"]').first()
              const moved = page.locator('[data-ui-item="core:folder"][data-ui-moved] button').first()
              yield* waitStep({ page, step: 'Folder before move', locator: folder })
              yield* paths.shoot(page, `${look.id}-move-before-v3.png`)
              yield* Effect.promise(() => folder.click({ button: 'right' }))
              const move = menu.getByText(look.phone ? 'Move to footer under the message box' : 'Move to message box')
              yield* waitStep({ page, step: 'Folder destination', locator: move })
              yield* paths.shoot(page, `${look.id}-move-menu-v3.png`)
              yield* Effect.promise(() => move.click())
              yield* waitStep({ page, step: 'Folder moved', locator: moved })
              yield* paths.shoot(page, `${look.id}-move-after-v3.png`)
              yield* Effect.promise(() => moved.click({ button: 'right' }))
              yield* Effect.promise(() => menu.getByText('Move back').click({ timeout: 5000 }))
              yield* Effect.promise(() => moved.waitFor({ state: 'detached', timeout: 5000 }))
              if (look.phone) yield* Effect.promise(() => more.click())
              yield* waitStep({ page, step: 'Folder restored', locator: folder })
              yield* paths.shoot(page, `${look.id}-move-reset-v3.png`)
              if (look.phone) yield* Effect.promise(() => usage.click())
              yield* waitStep({ page, step: 'Statistics visible', locator: stats })
              const checkPhoneFooter = (mode: string) =>
                Effect.gen(function* () {
                  const footer = page.getByText(/^Answered on my-machine/).last()
                  yield* waitStep({ page, step: 'Last answer footer', locator: footer })
                  const bottom = yield* Effect.promise(() => footer.evaluate(element => element.getBoundingClientRect().bottom))
                  const top = yield* Effect.promise(() =>
                    page
                      .locator('[data-part="meter-line"]')
                      .first()
                      .evaluate(element => element.getBoundingClientRect().top),
                  )
                  assert.isAtMost(bottom, top, 'the statistics row leaves the final answer visible')
                  yield* paths.shoot(page, `${look.id}-footer-${mode}-v4.png`)
                })
              if (look.phone) yield* checkPhoneFooter('default')
              else yield* paths.shoot(page, `${look.id}-view-before-v3.png`)
              yield* Effect.promise(() => stats.click({ button: 'right' }))
              const compact = menu.getByText('View as Compact')
              yield* waitStep({ page, step: 'Statistics options', locator: compact })
              // The menu mounts before its floating position is measured.
              yield* Effect.promise(() =>
                page.waitForFunction(
                  () => {
                    const popup = document.querySelector('[data-part="part-menu"]')
                    return popup && popup.getBoundingClientRect().top > 0
                  },
                  undefined,
                  { timeout: 5000 },
                ),
              )
              yield* paths.shoot(page, `${look.id}-view-menu-v3.png`)
              yield* Effect.promise(() => compact.click())
              const small = page.locator('[data-ui-view="compact"] [data-meter="stats"]').first()
              yield* waitStep({ page, step: 'Compact statistics', locator: small })
              if (look.phone) yield* checkPhoneFooter('compact')
              else yield* paths.shoot(page, `${look.id}-view-after-v3.png`)
              yield* Effect.promise(() => small.click({ button: 'right' }))
              yield* Effect.promise(() => menu.getByText('Restore default view').click({ timeout: 5000 }))
              yield* Effect.promise(() => small.waitFor({ state: 'detached', timeout: 5000 }))
              yield* waitStep({ page, step: 'Default statistics restored', locator: stats })
              yield* paths.shoot(page, `${look.id}-view-reset-v3.png`)
              yield* Effect.promise(() => stats.click({ button: 'right' }))
              yield* Effect.promise(() => menu.getByText('Move to message box').click({ timeout: 5000 }))
              const inline = page.locator('[data-ui-region="thread.composer.start"] [data-meter="stats"]').first()
              yield* waitStep({ page, step: 'Statistics moved into the composer', locator: inline })
              yield* Effect.promise(() => inline.click({ button: 'right' }))
              yield* Effect.promise(() => menu.getByText('Move back').click({ timeout: 5000 }))
              yield* Effect.promise(() => inline.waitFor({ state: 'detached', timeout: 5000 }))
              yield* waitStep({ page, step: 'Statistics returned to the footer', locator: stats })
              if (look.phone) {
                yield* Effect.promise(() => more.click())
                yield* Effect.promise(() => usage.click())
                yield* Effect.promise(() => more.click())
              }
              yield* waitStep({ page, step: 'Auto-retry is available', locator: quota })
              yield* waitStep({ page, step: 'Full access visible', locator: mode })
              yield* paths.shoot(page, `${look.id}-before-v3.png`)
              yield* Effect.promise(() => quota.click({ button: 'right' }))
              yield* waitStep({ page, step: 'Hide Auto-retry', locator: menu })
              yield* paths.shoot(page, `${look.id}-menu-v3.png`)
              yield* Effect.promise(() => menu.getByText('Hide Auto-retry').click())
              yield* Effect.promise(() => page.locator('[data-ui-item="core:quota"]').first().waitFor({ state: 'detached', timeout: 5000 }))
              if (look.phone) yield* Effect.promise(() => more.click())
              yield* Effect.promise(() => mode.click({ button: 'right' }))
              yield* Effect.promise(() => menu.getByText('Hide Full access').click({ timeout: 5000 }))
              yield* Effect.promise(() => page.locator('[data-approval-mode-chip]').first().waitFor({ state: 'detached', timeout: 5000 }))
              if (look.phone) yield* Effect.promise(() => more.click())
              yield* waitStep({ page, step: 'Folder remains', locator: folder })
              for (const control of [mode, quota]) yield* Effect.promise(() => control.waitFor({ state: 'detached', timeout: 5000 }))
              yield* paths.shoot(page, `${look.id}-after-v3.png`)
              if (look.phone) {
                yield* pressKey(page, 'Escape')
                yield* Effect.promise(() => page.locator('[data-composer-more]').waitFor({ state: 'hidden' }))
                yield* paths.shoot(page, `${look.id}-footer-after-v3.png`)
              }
              yield* openSettings(page, look.viewport)
              if (look.phone) yield* settingsTab(page, 'General')
              const card = page
                .locator('[data-region-card]')
                .filter({ has: page.locator('[data-region-item-action="core:quota/add"]') })
                .first()
              const restore = card.locator('[data-region-item-action="core:quota/add"]')
              yield* waitStep({ page, step: 'Hidden composer items', locator: restore })
              yield* Effect.promise(() => restore.evaluate(element => element.scrollIntoView({ block: 'center' })))
              const hidden = page.locator('[data-setting-regions="web.regions"] [data-region-zone="available"]')
              for (const label of ['Full access', 'Auto-retry']) {
                assert.strictEqual(yield* Effect.promise(() => hidden.getByRole('button', { name: new RegExp(`^Show ${label} in `) }).count()), 1)
              }
              yield* paths.shoot(page, `${look.id}-settings-v3.png`)
              yield* Effect.promise(() => restore.click())
              yield* waitStep({ page, step: 'Restored Auto-retry', locator: page.locator('[data-region-item-action="core:quota/hide"]').first() })
              yield* waitStep({ page, step: 'Auto-retry is back in the composer', locator: enabled, state: 'attached' })
              yield* paths.shoot(page, `${look.id}-restore-v3.png`)
              yield* Effect.promise(() => hidden.getByRole('button', { name: /^Show Full access in / }).click({ timeout: 5000 }))
              yield* waitStep({
                page,
                step: 'Restored approval mode',
                locator: page.locator('[data-region-item-action="tools-core.approval-mode-meter/hide"]').first(),
              })
              yield* waitStep({
                page,
                step: 'Full access is back in the composer',
                locator: page.locator('[data-approval-mode-chip="Full access"]').first(),
                state: 'attached',
              })
            }
            yield* Effect.promise(() => page.close())
            if (look.viewport.colorScheme === 'light') yield* invoke('config.set', { key: 'web.regions', value: {} })
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // One dev process, one Chromium browser and four pages.
      120_000,
    )
  })
})
