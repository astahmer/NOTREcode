import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type TabFacts, TabMenuView, sectionsOf } from '@notrecode/web-plugin/tab-menu-view'

/**
 * A thread's ⋯ (and its tab's right click) finds in the thread and jumps to one of its turns (VISION 10.72): the two page
 * commands ⌘F and G then M run, each row naming its keys.
 */

const facts = (over: Partial<TabFacts>): TabFacts => ({
  panel: 'p1',
  anchor: 'thread-menu',
  threadId: 't1',
  pinned: false,
  editable: true,
  generateTitle: false,
  othersClosable: false,
  rightClosable: false,
  place: 'main',
  maximized: false,
  copiable: false,
  shown: true,
  binding: 'none',
  placeKind: '',
  pluginEntries: [],
  threadViews: [],
  keys: { find: 'Ctrl+F', turns: 'G then M' },
  ...over,
})

const scene = (over: Partial<TabFacts>) => HtmlScene.make(TabMenuView, { facts: facts(over), submenu: '', header: false, point: null })
const row = (value: string) => Locator.attr('data-tab-menu-item', value)

describe("a thread's menu finds in it and jumps to a turn", () => {
  it.effect('both rows name their keys and run the page command those keys run', () =>
    Effect.gen(function* () {
      const s = yield* scene({})
      s.expect(row('find'))
        .toHaveText('Find in threadCtrl+F')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'find' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.thread.find', input: {} } })
        .expect(row('turns'))
        .toHaveText('Jump to a turn…G then M')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'turns' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.thread.messages', input: { open: true } } })
    }),
  )

  it('a thread with no turn yet greys Jump to a turn, which would open nothing', () => {
    const turns = (over: Partial<TabFacts>) =>
      sectionsOf(facts(over), true)
        .flat()
        .find(entry => entry.value === 'turns')
    assert.isTrue(turns({ noTurns: true })?.disabled)
    assert.isFalse(turns({ noTurns: false })?.disabled)
  })

  it('a tab that is not a thread has neither', () => {
    const values = sectionsOf(facts({ threadId: '' }), false)
      .flat()
      .map(entry => entry.value)
    assert.isFalse(values.includes('find') || values.includes('turns'))
  })
})
