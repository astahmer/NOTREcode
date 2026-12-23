import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { centerGroup, platform, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * One instance per single-instance kind (VISION §10.22, opening focuses, never crashes): the shell draws Usage
 * through one Foldkit placement, so a layout from storage that holds two Usage panels draws that placement twice and
 * Foldkit kills the page with `duplicate h.submodel slotId "Usage@usage#usage-panel"` (the crash be2c74ac fixed for
 * Settings sections). Every way a layout enters the Model closes the later copy instead. An owner's layout is restored
 * from the kernel (`docklayout.get`, per device): the test stores it there, through the page's own door.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

/** A layout an older build could have saved for this device: two Usage panels, in two groups of the split tree. */
const twoUsagePanels = {
  version: 2,
  layout: {
    root: {
      _tag: 'Branch',
      orientation: 'row',
      children: [
        { size: 0.4, node: { _tag: 'Leaf', group: 'g1' } },
        { size: 0.3, node: { _tag: 'Leaf', group: 'g2' } },
        { size: 0.3, node: { _tag: 'Leaf', group: 'g3' } },
      ],
    },
    groups: {
      g1: { id: 'g1', panels: ['p1'], active: 'p1' },
      g2: { id: 'g2', panels: ['p2'], active: 'p2' },
      g3: { id: 'g3', panels: ['p3'], active: 'p3' },
    },
    panels: {
      p1: { id: 'p1', kind: 'thread', params: { threadId: '' } },
      p2: { id: 'p2', kind: 'usage', params: {} },
      p3: { id: 'p3', kind: 'usage', params: {} },
    },
    floating: [],
    active: 'g1',
    maximized: null,
    seq: 4,
  },
  states: {},
}

/** Store a layout for this page's device through `docklayout.set`, with the page's own transport URL and token. */
const storeLayout = (page: Page, document: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    const device = yield* Effect.promise(() => page.evaluate(() => globalThis.localStorage.getItem('notrecode.device')))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    assert.isNotNull(device, 'the page minted its device id')
    yield* invokeOperation({ server, token, operation: 'docklayout.set', input: { device, document } })
  })

describe('one instance per panel kind', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'closes a second Usage panel restored from a layout in the browser',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([]))
          const page = yield* open(desktop)
          yield* ready(page)
          yield* storeLayout(page, twoUsagePanels)
          yield* Effect.promise(() => page.reload())
          // The restored layout draws its second group, or the page dies on the duplicate placement: settle on either
          // before asserting, so the failure names the crash instead of a locator timeout.
          yield* Effect.promise(() =>
            page
              .locator(centerGroup)
              .nth(1)
              .waitFor({ timeout: 15_000 })
              .catch(() => undefined),
          )
          assert.deepStrictEqual(pageErrors, [], 'the page survived the restored layout')
          assert.strictEqual(yield* Effect.promise(() => page.locator(centerGroup).count()), 2, 'the second Usage group closed')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab]', { hasText: 'Usage' }).count()), 1, 'one Usage tab')
          yield* paths.shoot(page, 'panel-single/desktop-01-restored.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      liveTimeout,
    )
  })
})
