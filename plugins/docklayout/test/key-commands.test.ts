// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { commandFor } from '../src/keys.ts'
import { createRegistry } from '../src/ui/body.ts'
import { appeared, mounted, registerDemoKinds } from './ui-host.ts'

/**
 * plans/17 EUI1: Ctrl+Alt+\ right after a tab opens from the group menu splits the group, every time. The key listener
 * lives in the layout part's `docklayout-keys` Subscription; closing the menu must not cost the press that follows it
 * in the same task, so the case opens and closes the menu and dispatches the key with no frame in between.
 *
 * The ledger's only proof is `apps/web/test/layout-store.system.test.ts` on a browser, and it fails about one run in
 * three on the Linux runner; this is the same contract at unit level, fast enough for every run.
 */
const press = (code: string) => {
  const event = new KeyboardEvent('keydown', { code, key: '\\', ctrlKey: true, altKey: true, bubbles: true, cancelable: true })
  document.dispatchEvent(event)
  return event
}

/**
 * One animation frame: the signal that the layout's Subscriptions started, not a wait for time. The runtime forks a
 * fiber per key on the task after mount, so a press dispatched in the mount's own microtasks would land before the
 * `docklayout-keys` listener exists. The case imports the key table itself, so the lazy chunk is already there when
 * the listener asks for it.
 */
const frame = () => Effect.promise(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))

/** Resolves once `element` holds `count` nodes matching `selector`: a MutationObserver signal, never a timer. */
const counted = (element: Element, selector: string, count: number) =>
  Effect.callback<void>(resume => {
    const reached = () => element.querySelectorAll(selector).length === count
    if (reached()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!reached()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true })
    return Effect.sync(() => observer.disconnect())
  })

describe('layout key commands', () => {
  it.effect('splits the group on Ctrl+Alt+Backslash in the same task the group menu closes', () =>
    Effect.gen(function* () {
      assert.strictEqual(
        commandFor('Backslash', { ctrlKey: true, altKey: true, shiftKey: false, metaKey: false }),
        'splitRight',
        'the key this case presses is the binding the key map lists',
      )
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const layout = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' }, title: 'One' })
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      const button = (selector: string) => {
        const found = element.querySelector(selector)
        if (!(found instanceof HTMLElement)) throw new Error(`${selector} is not drawn`)
        return found
      }

      yield* appeared(element, '[data-wb-tab]')
      yield* frame()
      assert.strictEqual(element.querySelectorAll('[data-wb-splitter]').length, 0, 'one group, nothing split yet')

      // A second tab from the group menu, then the same menu opened and closed with the key in the same task.
      button('[data-wb-menu]').click()
      yield* appeared(element, '[data-wb-open-kind="thread"]')
      button('[data-wb-open-kind="thread"]').click()
      yield* counted(element, '[data-wb-tab]', 2)
      button('[data-wb-menu]').click()
      button('[data-wb-menu]').click()
      press('Backslash')

      yield* counted(element, '[data-wb-group]', 2)
      assert.strictEqual(element.querySelectorAll('[data-wb-branch][data-orientation="row"]').length, 1, 'the split is a row')
      assert.strictEqual(element.querySelectorAll('[data-wb-splitter]').length, 1, 'the split is drawn')
    }),
  )
})
