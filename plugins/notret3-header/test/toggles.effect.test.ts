// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { headerDrawer, headerToggles } from '../src/ui-metadata.ts'
import { HeaderDrawer } from '../src/ui/drawer.ts'
import { HeaderToggles } from '../src/ui/toggles.ts'

const part = (name: string) => Locator.attr('data-part', name)

describe('the NOTREt3 thread header toggles', () => {
  it('fills the thread header with one island item', () => {
    assert.strictEqual(headerToggles._tag, 'SlotItem')
    assert.strictEqual(headerToggles.slot, 'thread.header')
    assert.strictEqual(headerToggles.source.module, '@notrecode/notret3-header/ui/toggles')
  })

  it.effect('each toggle runs its page command: thread details, the terminal drawer, the right panel', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HeaderToggles, {})
      s.expect(part('notret3-toggle-details')).toHaveAttribute('aria-label', 'Toggle thread details panel')
      s.expect(part('notret3-toggle-terminal')).toHaveAttribute('aria-label', 'Toggle terminal drawer')
      s.expect(part('notret3-toggle-right')).toHaveAttribute('aria-label', 'Toggle right panel')
      s.click(part('notret3-toggle-details'))
      s.emitted(IslandEvents.RunCommand({ command: 'context.toggle', input: {} }))
      s.click(part('notret3-toggle-terminal'))
      s.emitted(IslandEvents.RunCommand({ command: 'layout.bottom.toggle', input: {} }))
      s.click(part('notret3-toggle-right'))
      s.emitted(IslandEvents.RunCommand({ command: 'sidebar.collapse', input: { side: 'right' } }))
      assert.lengthOf(s.current.emitted, 0, 'each press runs one command and nothing else')
    }),
  )

  it.effect('a phone header opens the NOTREt3 sidebar from the button before the crumb', () =>
    Effect.gen(function* () {
      assert.strictEqual(headerDrawer.slot, 'thread.header')
      assert.isBelow(headerDrawer.rank, 100, 'before the back button and the title')
      const s = yield* HtmlScene.make(HeaderDrawer, {})
      s.expect(part('notret3-drawer')).toHaveAttribute('aria-label', 'Toggle sidebar')
      s.click(part('notret3-drawer')).emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'notret3-sidebar.threads' } }))
    }),
  )
})
