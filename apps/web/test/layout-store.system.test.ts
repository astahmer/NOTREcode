import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { centerGroup, platform, pressKey, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Layouts persist through the kernel (`docklayout.*`), per device, not in `localStorage`: a split survives a reload with
 * no layout in the browser's storage; another browser profile (another device) starts from the default; a preset saved
 * from the group menu restores the arrangement after a reset. The shared `notrecode.layout` key an older build wrote is
 * not a layout any more: a device the kernel has never seen starts from the default, and an owner's save neither reads
 * nor clears it.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
const groups = (page: Page) => Effect.promise(() => page.locator(centerGroup).count())
const saved = (page: Page) => Effect.promise(() => page.locator('[data-wb-root][data-wb-saved="true"]').waitFor({ timeout: 0 }))
const stored = (page: Page, key: string) => Effect.promise(() => page.evaluate(name => globalThis.localStorage.getItem(name), key))

const legacy = JSON.stringify({
  version: 2,
  layout: {
    root: {
      _tag: 'Branch',
      orientation: 'row',
      children: [
        { size: 0.5, node: { _tag: 'Leaf', group: 'g1' } },
        { size: 0.5, node: { _tag: 'Leaf', group: 'g2' } },
      ],
    },
    groups: { g1: { id: 'g1', panels: ['p1'], active: 'p1' }, g2: { id: 'g2', panels: ['p2'], active: 'p2' } },
    panels: { p1: { id: 'p1', kind: 'thread', params: { threadId: '' } }, p2: { id: 'p2', kind: 'usage', params: {} } },
    floating: [],
    active: 'g1',
    maximized: null,
    seq: 3,
  },
  states: {},
})

describe('layouts in the kernel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'saves per device through docklayout.*, restores presets, and ignores the retired browser layout',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([]))
          const page = yield* open(desktop)
          yield* ready(page)
          assert.strictEqual(yield* groups(page), 1, 'the default arrangement')

          // Split, wait for the save, reload: the arrangement comes back from the kernel, nothing is in localStorage.
          yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-menu]`).first().click())
          yield* Effect.promise(() => page.locator('[data-wb-open-kind="thread"]').first().click())
          yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-tab]`).nth(1).waitFor())
          yield* pressKey(page, 'Control+Alt+\\')
          yield* Effect.promise(() => page.locator(centerGroup).nth(1).waitFor())
          yield* saved(page)
          assert.isNull(yield* stored(page, 'notrecode.layout'), 'no layout in the browser')
          const device = yield* stored(page, 'notrecode.device')
          assert.match(device ?? '', /^web-/, 'a device id per browser profile')
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* Effect.promise(() => page.locator(centerGroup).nth(1).waitFor())
          assert.strictEqual(yield* groups(page), 2, 'restored from docklayout.get')

          // A preset: save the split under a name, reset to the default, apply the preset.
          yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-menu]`).first().click())
          yield* Effect.promise(() => page.locator('[data-wb-preset-new]').click())
          yield* Effect.promise(() => page.locator('[data-wb-preset-name]').fill('Side by side'))
          yield* paths.shoot(page, 'workbench/desktop-light-07-preset-menu.png')
          yield* Effect.promise(() => page.locator('[data-wb-preset-save]').click())
          yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-menu]`).first().click())
          yield* Effect.promise(() => page.locator('[data-wb-preset="Side by side"]').waitFor())
          yield* Effect.promise(() => page.locator('[data-wb-reset]').click())
          yield* Effect.promise(() => page.locator(centerGroup).nth(1).waitFor({ state: 'detached' }))
          assert.strictEqual(yield* groups(page), 1, 'reset to the default')
          yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-menu]`).first().click())
          yield* Effect.promise(() => page.locator('[data-wb-preset="Side by side"]').click())
          yield* Effect.promise(() => page.locator(centerGroup).nth(1).waitFor())
          assert.strictEqual(yield* groups(page), 2, 'the preset restored the split')
          yield* Effect.promise(() => page.close())

          // Another browser profile is another device: the default layout, the user's presets still listed.
          const other = yield* open(desktop)
          yield* ready(other)
          assert.strictEqual(yield* groups(other), 1, 'a new device starts from the default')
          yield* Effect.promise(() => other.locator(`${centerGroup} [data-wb-menu]`).first().click())
          yield* Effect.promise(() => other.locator('[data-wb-preset="Side by side"]').waitFor())
          yield* Effect.promise(() => other.close())

          // A device the kernel has never seen, carrying only the shared `notrecode.layout` key an older build wrote: the
          // key is not a layout any more, so the default arrangement shows and an owner's save never clears the key.
          const retired = yield* open(desktop)
          yield* ready(retired)
          yield* Effect.promise(() =>
            retired.evaluate(text => {
              globalThis.localStorage.setItem('notrecode.layout', text)
              globalThis.localStorage.removeItem('notrecode.device')
            }, legacy),
          )
          yield* Effect.promise(() => retired.reload())
          yield* ready(retired)
          // The first change proves the load settled (a save waits for the restore) and goes to this device's kernel.
          yield* Effect.promise(() => retired.locator(`${centerGroup} [data-wb-menu]`).first().click())
          yield* Effect.promise(() => retired.locator('[data-wb-open-kind="thread"]').first().click())
          yield* Effect.promise(() => retired.locator(`${centerGroup} [data-wb-tab]`).nth(1).waitFor())
          yield* pressKey(retired, 'Control+Alt+\\')
          yield* Effect.promise(() => retired.locator(centerGroup).nth(1).waitFor())
          yield* saved(retired)
          // The reload restores the arrangement the kernel stored: the default split, with no tab from the retired key.
          yield* Effect.promise(() => retired.reload())
          yield* ready(retired)
          yield* Effect.promise(() => retired.locator(centerGroup).nth(1).waitFor())
          assert.strictEqual(yield* groups(retired), 2, 'the saved split, not the retired browser layout')
          assert.strictEqual(
            yield* Effect.promise(() => retired.locator(`${centerGroup} [data-wb-tab]`, { hasText: 'Usage' }).count()),
            0,
            'no tab from the retired browser layout',
          )
          assert.strictEqual(yield* stored(retired, 'notrecode.layout'), legacy, 'an owner save does not clear the retired browser layout')
          yield* Effect.promise(() => retired.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
