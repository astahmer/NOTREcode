import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { sectionsOf, type TabFacts, TabMenuView } from '@notrecode/web-plugin/tab-menu-view'

/**
 * A plugin's `MenuItem` on the `tab` menu is an entry of a tab's menu and of a thread's ⋯ (rule 16: declared as data, no
 * plugin named in the shell), run with its input filled from the tab: thread-notify's Subscriptions… is the first one.
 */

const subscriptions = {
  value: 'plugin:thread-notify/subscriptions',
  label: 'Subscriptions…',
  icon: 'now',
  group: 'plugin',
  command: 'page.threadnotify.subscriptions',
  input: { threadId: 't1' },
} as const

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
  pluginEntries: [subscriptions],
  threadViews: [],
  ...over,
})

describe("a tab's menu lists the plugins' entries", () => {
  it.effect('a contributed entry is drawn under its title and runs its page command with its filled input', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TabMenuView, { facts: facts({}), submenu: '', header: false, point: null })
      s.expect(Locator.attr('data-tab-menu-item', 'plugin:thread-notify/subscriptions'))
        .toHaveText('Subscriptions…')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'plugin:thread-notify/subscriptions' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.threadnotify.subscriptions', input: { threadId: 't1' } } })
    }),
  )

  // Owner 2026-12-12: the row's @ icon already says mention; "@Mention thread" read as a double @.
  it.effect("a thread's mention row says Mention thread once, its icon carrying the @", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TabMenuView, { facts: facts({}), submenu: '', header: false, point: null })
      s.expect(Locator.attr('data-tab-menu-item', 'mention')).toHaveText('Mention thread')
    }),
  )

  // Owner 2026-12-18: a thread's views open from the thread, not from the new tab or the rail.
  it.effect("a thread's Views › lists its views and opens one on the thread", () =>
    Effect.gen(function* () {
      const threadViews = [
        { kind: 'agent-browser', title: 'Thread browser', icon: 'mask-monitor' },
        { kind: 'portals', title: 'Portals', icon: undefined },
      ]
      const s = yield* HtmlScene.make(TabMenuView, { facts: facts({ threadViews }), submenu: 'views', header: false, point: null })
      s.expect(Locator.attr('data-tab-menu-item', 'view:agent-browser'))
        .toHaveText('Browser')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'view:portals' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.panel.open', input: { kind: 'portals', params: { threadId: 't1' } } } })
    }),
  )

  it.effect('a tab that is not a thread has no Views', () =>
    Effect.sync(() => {
      const views = [{ kind: 'portals', title: 'Portals', icon: undefined }]
      assert.notInclude(
        sectionsOf(facts({ threadId: '', threadViews: views }), true)
          .flat()
          .map(entry => entry.value),
        'views',
      )
    }),
  )

  it.effect('a tab that is not a thread lists the entries that need no thread', () =>
    Effect.gen(function* () {
      const share = { ...subscriptions, value: 'plugin:share/tab', label: 'Share view', command: 'page.share.view', input: { panel: 'p1' } }
      const s = yield* HtmlScene.make(TabMenuView, { facts: facts({ threadId: '', pluginEntries: [share] }), submenu: '', header: false, point: null })
      s.expect(Locator.attr('data-tab-menu-item', 'plugin:thread-notify/subscriptions'))
        .toBeAbsent()
        .expect(Locator.attr('data-tab-menu-item', 'plugin:share/tab'))
        .toHaveText('Share view')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'plugin:share/tab' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.share.view', input: { panel: 'p1' } } })
    }),
  )
})

describe("a tab's menu offers Open another in a tab", () => {
  it.effect('for a view that may open twice, running page.tab.layout openCopy on the tab', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TabMenuView, {
        facts: facts({ threadId: '', pluginEntries: [], copiable: true }),
        submenu: '',
        header: false,
        point: null,
      })
      s.expect(Locator.attr('data-tab-menu-item', 'layout:openCopy'))
        .toHaveText('Open another in a tab')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'layout:openCopy' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.tab.layout', input: { panel: 'p1', action: 'openCopy' } } })
    }),
  )

  it.effect('never for a thread, which keeps one tab', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TabMenuView, { facts: facts({}), submenu: '', header: false, point: null })
      s.expect(Locator.attr('data-tab-menu-item', 'layout:openCopy')).toBeAbsent()
    }),
  )
})

/**
 * The lead's review of round 33 item 9 (VS Code's activity-bar Hide / Hide from activity bar): a rail item's menu names
 * both ways to hide, Collapse first (the column folds, its icon stays), then Hide from rail. A rail icon is not a tab, so
 * its menu has no Pin tab or Close… rows (council 2026-12-13: the tab rows buried the rail's own).
 */
describe("a rail item's menu offers Collapse and Hide from rail", () => {
  it.effect('Collapse folds its sidebar through page.sidebar.collapse; Hide from rail runs page.rail.hide', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TabMenuView, {
        facts: facts({ threadId: '', pluginEntries: [], place: 'right' }),
        submenu: '',
        header: false,
        point: null,
      })
      s.expect(Locator.attr('data-tab-menu-item', 'pin'))
        .toBeAbsent()
        .expect(Locator.attr('data-tab-menu-item', 'close'))
        .toBeAbsent()
        .expect(Locator.attr('data-tab-menu-item', 'close-others'))
        .toBeAbsent()
        .expect(Locator.attr('data-tab-menu-item', 'layout:toMain'))
        .toHaveText('Move to main area')
        .expect(Locator.attr('data-tab-menu-item', 'rail:collapse'))
        .toHaveText('Collapse sidebar')
        .expect(Locator.attr('data-tab-menu-item', 'rail:hide'))
        .toHaveText('Hide from rail')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'rail:collapse' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.sidebar.collapse', input: { side: 'right', collapsed: true } } })
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'rail:hide' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.rail.hide', input: { panel: 'p1', hidden: true } } })
    }),
  )

  // Council 2026-12-13 round 3: Collapse only on the open icon (it folds that dock), in its own group above the rail
  // rows; the two moves as direct rows, not a two-row Layout › submenu.
  const rows = (over: Partial<TabFacts>) =>
    sectionsOf(facts({ threadId: '', pluginEntries: [], editable: false, ...over }), false).map(section => section.map(entry => entry.value))

  it('the open rail icon offers Collapse in its own group, over Hide from rail and Organize rail…', () => {
    assert.deepStrictEqual(rows({ place: 'left', shown: true }), [['layout:toMain', 'layout:toRight'], ['rail:collapse'], ['rail:hide', 'rail:organize']])
  })

  // Council round 4: each rail row draws its own glyph (no three rows on the sidebar one), and Collapse names what folds.
  it("a rail icon's rows each draw a glyph of their own", () => {
    const entries = sectionsOf(facts({ threadId: '', pluginEntries: [], editable: false, place: 'left', shown: true }), false).flat()
    const icons = entries.map(entry => entry.icon)
    assert.strictEqual(new Set(icons).size, icons.length)
    assert.strictEqual(entries.find(entry => entry.value === 'rail:collapse')?.label, 'Collapse sidebar')
  })

  it('a rail icon whose panel is not open has no Collapse, and its moves name the other side', () => {
    assert.deepStrictEqual(rows({ place: 'right', shown: false }), [
      ['layout:toMain', 'layout:toLeft'],
      ['rail:hide', 'rail:organize'],
    ])
  })
})
