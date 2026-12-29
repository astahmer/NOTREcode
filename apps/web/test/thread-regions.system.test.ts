import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { ShellRegions } from '../src/web/shell/regions.ts'
import { ThreadRegions } from '@notrecode/threads/web/thread-regions'
import { openSession, platform, pressKey, seeText, type Viewport, waitStep } from '@notrecode/web-testing'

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
  { id: 'u5-desktop-light', viewport: { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }, phone: false },
  { id: 'u5-desktop-dark', viewport: { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' }, phone: false },
  { id: 'u5-phone-light', viewport: { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true }, phone: true },
  { id: 'u5-phone-dark', viewport: { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true }, phone: true },
]

/** One answer per look: a page sends its draft and the scripted model answers it, which opens the thread. */
const script = JSON.stringify(looks.map(look => ({ text: [`Answered (${look.id}).`] })))

const regions = {
  'thread.header': ['core:back', 'core:lead-actions', 'core:title', 'core:actions', 'core:run-state', 'core:replay', 'core:launchers', 'core:trail'],
  'thread.body': ['core:landing', 'core:onboarding', 'core:shared', 'core:timeline', 'core:run-control'],
  'thread.composer': ['core:request', 'core:notices', 'core:composer', 'core:reader'],
  'thread.composer.start': ['core:attach', 'core:plan', 'core:quota', 'core:folder', 'core:status', 'core:messages'],
  'thread.composer.end': ['core:more', 'models.picker', 'core:context', 'core:send'],
  'thread.composer.dock': ['core:live', 'core:queue', 'core:context'],
  'thread.composer.meter': [],
  'thread.start': ['core:project', 'core:where'],
  'thread.rail': ['core:rail'],
} as const

/** The items a new thread's page leaves out until its first send (`threadOnly` in the threads plugin's regions). */
const threadOnlyItems: ReadonlySet<string> = new Set(['core:shared', 'core:timeline', 'core:run-control', 'core:request', 'core:status', 'core:messages'])

/**
 * Every region drawn in the thread panel, its items in order, and the two wrappers the shell added. `start` is the page
 * the snapshot is read on: the new-thread page draws the start bar's region and its wrapper, an open thread neither.
 */
const conform = (page: Page, { start }: { readonly start: boolean }) =>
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
        ids.filter(id => id.startsWith('core:') && !(start && threadOnlyItems.has(id))),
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
          const { paths, open, pageErrors } = yield* openSession(script, {
            env: {
              HOME: home,
              CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
              CODEX_HOME: path.join(home, '.codex'),
              OPENCODE_CONFIG_DIR: path.join(home, '.config', 'opencode'),
              XDG_DATA_HOME: path.join(home, '.local', 'share'),
            },
          })
          for (const look of looks) {
            const page = yield* open(look.viewport)
            yield* waitStep({ page, step: 'the thread layout loaded', locator: page.locator('#thread-view [data-wb-root]:not([data-wb-loading])') })
            // The new-thread page draws the start bar's region: the folder, where it works and the machine are picked
            // here once, then never again (R13-I).
            yield* waitStep({ page, step: 'the start bar drew', locator: page.locator('[data-part="start-bar-row"]') })
            yield* conform(page, { start: true })
            // A draft sent opens the thread: the panel's thread id stops being empty.
            yield* waitStep({ page, step: 'the composer drew', locator: page.locator('#message-draft') })
            yield* Effect.promise(() => page.locator('#message-draft').click())
            yield* Effect.promise(() => page.keyboard.type(`Hello from ${look.id}`))
            yield* pressKey(page, 'Enter')
            yield* seeText(page, '#messages', `Answered (${look.id}).`)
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
            const state = yield* conform(page, { start: false })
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
            yield* paths.shoot(page, `${look.id}.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // One dev process, one Chromium browser and four pages.
      120_000,
    )
  })
})
