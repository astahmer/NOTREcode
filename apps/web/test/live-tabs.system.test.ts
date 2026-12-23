import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { centerGroup, composerValue, platform, pressKey, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Every thread tab is a live thread view with its own state: two tabs side by side on two threads, one parked on an
 * approval while the other runs a whole turn, each with its own draft, run state and answer. Before (the shell held
 * one thread view), the tab that was not focused drew only its title and a "Show this thread" button.
 */
const turns = [
  { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'alpha note' } }] },
  { text: ['Bravo answer.'] },
  { text: ['Alpha saved.'] },
]

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' },
]

/** A panel's element by id: plain in the focused thread tab, suffixed with the panel id in the others. */
const inPanel = (page: Page, panel: string, selector: string) => {
  const [, id = '', rest = ''] = /^#([\w-]+)(.*)$/.exec(selector) ?? []
  return page.locator(`[data-wb-body="${panel}"] :is(#${id}, #${id}--${panel})${rest}`)
}
const wait = (page: Page, panel: string, selector: string, text?: string) =>
  Effect.promise(() =>
    (text === undefined ? inPanel(page, panel, selector) : inPanel(page, panel, selector).filter({ hasText: text }))
      .first()
      .waitFor({ state: 'attached', timeout: 0 }),
  )
const send = (page: Page, panel: string, text: string) =>
  Effect.promise(async () => {
    await inPanel(page, panel, '#message-draft').fill(text)
    await inPanel(page, panel, '#message-draft').press('Enter')
  })
const bodies = (page: Page) =>
  Effect.promise(() => page.locator(`${centerGroup} [data-wb-body]`).evaluateAll(nodes => nodes.map(node => node.getAttribute('data-wb-body') ?? '')))

describe('live thread tabs', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'two thread tabs run, stream and keep drafts independently',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify(viewports.flatMap(() => turns)))
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
            const [first] = yield* bodies(page)
            assert.isDefined(first)
            if (first === undefined) return

            // Thread A parks on an approval.
            yield* send(page, first, `Alpha ${viewport.name}`)
            yield* wait(page, first, '#run-state[data-state="waitingApproval"]')

            // A second thread tab, split to the right, starts thread B while A still waits.
            yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-menu]`).first().click())
            yield* Effect.promise(() => page.locator('[data-wb-open-kind="thread"]').first().click())
            yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-tab]`).nth(1).waitFor())
            yield* pressKey(page, 'Control+Alt+\\')
            yield* Effect.promise(() => page.locator(centerGroup).nth(1).waitFor())
            const shown = yield* bodies(page)
            const second = shown.find(panel => panel !== first)
            assert.strictEqual(shown.length, 2, 'two groups, each showing its tab')
            assert.isDefined(second)
            if (second === undefined) return
            yield* send(page, second, `Bravo ${viewport.name}`)
            yield* wait(page, second, '#messages', 'Bravo answer.')
            yield* wait(page, second, '#run-state[data-state="completed"]')

            // A is still live in its own tab: its approval card and run state, untouched by B's turn.
            yield* wait(page, first, '#approval', 'Demo write')
            assert.strictEqual(yield* Effect.promise(() => inPanel(page, first, '#run-state').getAttribute('data-state')), 'waitingApproval')
            assert.strictEqual(
              yield* Effect.promise(() => inPanel(page, first, '#messages').filter({ hasText: 'Bravo answer.' }).count()),
              0,
              'B did not draw in A',
            )

            // Drafts are per tab.
            yield* Effect.promise(() => inPanel(page, first, '#message-draft').fill('draft for A'))
            yield* Effect.promise(() => inPanel(page, second, '#message-draft').fill('draft for B'))
            assert.strictEqual(yield* Effect.promise(() => composerValue(inPanel(page, first, '#message-draft'))), 'draft for A')
            assert.strictEqual(yield* Effect.promise(() => composerValue(inPanel(page, second, '#message-draft'))), 'draft for B')
            yield* paths.shoot(page, `workbench/${viewport.name}-06-live-tabs.png`)

            // Approving in A's tab continues A only.
            yield* Effect.promise(() => inPanel(page, first, '#approve').click())
            yield* wait(page, first, '#messages', 'Alpha saved.')
            assert.strictEqual(
              yield* Effect.promise(() => inPanel(page, second, '#messages').filter({ hasText: 'Alpha saved.' }).count()),
              0,
              'A did not draw in B',
            )
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
