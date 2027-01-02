import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { ShellRegions } from '../src/web/shell/regions.ts'
import { StatusItems } from '../src/web/shell/status-items.ts'
import { composerPopoverSlot, ThreadRegions } from '@notrecode/threads/web/thread-regions'
import { openSession, platform, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * The shell's regions on the real page (`plans/work`, U4): every region the shell draws is a named slot, its built-in
 * content a core item, and the region and item wrappers are `display: contents`, so the page a person sees is the one it
 * was before the wrappers. The four shots are the evidence: a wide page and a phone, light and dark.
 *
 * The layout boxes are the guard for the wrappers: the dock still fills the work area (a wrapper with a box would eat
 * it), the left dock keeps its column, and the phone's drawer is inside its region.
 */
/** The four looks the evidence is shot in: a wide page and a phone, light and dark, each its own page. */
const looks: ReadonlyArray<{ readonly id: string; readonly viewport: Viewport; readonly phone: boolean }> = [
  { id: 'u4-desktop-light', viewport: { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }, phone: false },
  { id: 'u4-desktop-dark', viewport: { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' }, phone: false },
  { id: 'u4-phone-light', viewport: { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true }, phone: true },
  { id: 'u4-phone-dark', viewport: { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true }, phone: true },
]

// The thread panel draws its own regions inside the shell's work area, and the status bar's items and the composer's
// popover are regions too (`RegionName` in `regions.ts` names the same four families).
const regions = [...Object.values(ShellRegions), ...Object.values(ThreadRegions), StatusItems.slot, composerPopoverSlot].sort()

const ready = (page: Page) => waitStep({ page, step: 'the thread layout loaded', locator: page.locator('#thread-view [data-wb-root]:not([data-wb-loading])') })

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    assert.isNotNull(found, `${selector} is drawn`)
    return found ?? { x: 0, y: 0, width: 0, height: 0 }
  })

/** Every region's name is one the shell names, and the page holds both wrappers the shell added. */
const conform = (page: Page) =>
  Effect.promise(async () => {
    const state = await page.evaluate(() => ({
      drawn: [...document.querySelectorAll('[data-ui-region]')].map(region => region.getAttribute('data-ui-region')),
      app: [...(document.querySelector('[data-sidebar]')?.children ?? [])]
        .filter(child => child.tagName !== 'MAIN')
        .map(child => child.hasAttribute('data-ui-region')),
      main: [...(document.querySelector('main#thread-view')?.children ?? [])]
        .filter(child => !child.hasAttribute('data-wb-root'))
        .map(child => child.hasAttribute('data-ui-region')),
      items: [...document.querySelectorAll('[data-ui-region] > *')].every(item => item.hasAttribute('data-ui-item')),
    }))
    assert.isAbove(state.drawn.length, 0, 'the page draws its regions')
    for (const name of state.drawn) assert.include(regions, name, `${String(name)} is a region the shell names`)
    assert.isTrue(state.app.every(Boolean), 'every child of the app is a region')
    assert.isTrue(state.main.every(Boolean), 'every child of the work area is a region')
    assert.isTrue(state.items, 'every child of a region is an item')
  })

describe('the shell’s regions on the real page', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the wide page and the phone through their regions, and the dock still fills the work area',
      () =>
        Effect.gen(function* () {
          // A home of this test's own, with every profile variable pinned under it: the first-run card settles on the
          // same line on any machine, so the shots are the shell's and not the developer's logins.
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-regions-' })
          const home = path.join(scratch, 'home')
          yield* fs.makeDirectory(home, { recursive: true })
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]), {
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
            yield* ready(page)
            if (look.phone) yield* waitStep({ page, step: 'the phone layout drew', locator: page.locator('[data-wb-root][data-phone]') })
            // A wide page draws the threads panel. A phone holds the thread alone, and a region is `display: contents`,
            // so it is attached, never "visible".
            if (look.phone)
              yield* waitStep({
                page,
                step: 'the overlays drew',
                locator: page.locator('[data-ui-region="shell.overlays"]'),
                state: 'attached',
              })
            else yield* waitStep({ page, step: 'the thread list drew', locator: page.locator('#thread-list-island[data-threads-panel]') })
            yield* conform(page)
            // The wrappers have no box: the dock still fills the work area and the phone's drawer is inside its region.
            const dock = yield* box(page, '[data-wb-root]')
            // The work area ends where the status bar starts (the window's bottom when no plugin fills the bar).
            const barHeight = yield* Effect.promise(() => page.evaluate(() => document.querySelector('[data-statusbar]')?.getBoundingClientRect().height ?? 0))
            assert.isAtLeast(Math.round(dock.height + barHeight), look.phone ? 700 : 760, 'the dock fills the work area above the status bar')
            if (look.phone)
              yield* waitStep({
                page,
                step: 'the Search screen App group drew',
                locator: page.locator('[data-ui-region="shell.overlays"] [data-search-app-parked]'),
                state: 'attached',
              })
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
