// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { appeared, mounted, registerDemoKinds } from './ui-host.ts'

/**
 * Owner round 33 (r33-img7): a floating window stopped at the main area's edge and could not go over the left sidebar.
 * A floating group is a window over the whole layout, so it is placed in the layout's root, beside the docks, and its
 * rect is a fraction of the root.
 */
describe('a floating group', () => {
  it.effect('floats over the whole layout, sidebars included, not only the main area', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const thread = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' }, title: 'One' })
      const docked = Layouts.openPanel(thread, { kind: 'notes', to: { _tag: 'Dock', side: 'left', index: 0 } })
      const layout = Layouts.openPanel(docked, {
        kind: 'notes',
        params: { topic: 'float' },
        to: { _tag: 'Float', rect: { x: 0, y: 0.1, width: 0.4, height: 0.4 } },
      })
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      const floating = yield* appeared(element, '[data-wb-floating]')
      assert.isNull(floating.closest('[data-wb-center]'), 'the floating group is boxed in the main area, beside the sidebar')
      assert.isTrue(floating.parentElement?.hasAttribute('data-wb-root'), 'the floating group is placed in the layout root')
      assert.match(floating.getAttribute('style') ?? '', /left: ?0%/u)
    }).pipe(Effect.scoped),
  )
})
