// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { Combobox, ComboboxEvents, Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { Effect, Schema } from 'effect'
import { BranchMapSnapshot } from '../src/contracts.ts'
import { branchMapPanel } from '../src/ui-metadata.ts'
import Island, { BranchMap, BranchMapCanvas, branchMapDrawn, BranchMapMessage, BranchMapNoDeps, branchMapUrl } from '../src/ui/branch-map.ts'
import scenes from '../ui/scenes.ts'

/**
 * The Branch map panel around its canvas: the counts that say what waits on the person, the details drawer a picked
 * branch opens (its state, its stack, its revisions not on main and the button to its conversation), and the ⌘K finder.
 * The canvas itself is a mount: these scenes send what it reports (`mounted`), and assert the args it is handed.
 */

/** The canvas reports its first zoom once it has placed the map: that is the mount acknowledged as running. */
const placed = { _tag: 'Zoomed', percent: 90 } as const

const fresh = (url: Partial<typeof branchMapUrl.defaults> = {}) =>
  Effect.map(HtmlScene.make(BranchMapNoDeps, {}), s =>
    s
      .resolve(branchMapUrl.reading, { ...branchMapUrl.defaults, ...url })
      .mounted(BranchMapCanvas, placed)
      .mounted(branchMapDrawn, true),
  )

/** The populated scene's answer, decoded as the island decodes the kernel's: the scenes and these tests share one morning. */
const populated = scenes.scenes.find(scene => scene.id === 'branch-map-populated')?.fixtures[0]?.reply
const morning = Schema.decodeUnknownSync(BranchMapSnapshot)(populated?.ok === true ? populated.output : null)

const readAt = 10_000

/** The map's live read, after `asked` presses that asked for a fresh one. */
const mapRead = (asked: number) => Subscription.keyOf('branchMap', [asked])

const loaded = BranchMapMessage.Loaded({ snapshot: morning, at: readAt })

/** The finder's combobox item for the revision whose change id starts nvklm, on branch nv. */
const nvklm = `Revision:nv:${morning.branches.find(branch => branch.id === 'nv')?.revisions.find(revision => revision.changeId.startsWith('nvklm'))?.changeId ?? ''}`

/** The ⋯ menu, opened and picked as the kit reports it. */
const more = 'branch-map-more'
const opened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })
const picked = (value: string, checked?: boolean) => MenuEvents.Picked(checked === undefined ? { value } : { value, checked })

describe('the Branch map panel', () => {
  it('is a panel kind drawn by the plugin’s island, keeping its choices in its own URL state', () => {
    assert.deepInclude(branchMapPanel, { plugin: 'branch-map', id: 'branch-map', multiple: true })
    assert.deepStrictEqual(branchMapPanel.source, { _tag: 'Island', module: '@notrecode/branch-map/ui/branch-map' })
    assert.strictEqual(Island.component, BranchMap)
    assert.strictEqual(branchMapUrl.nameOf({ instance: 'p2', name: 'branch' }), 'p.branch-map.p2.branch')
    assert.deepStrictEqual(Object.keys(branchMapUrl.defaults).sort(), ['branch', 'lane', 'parked', 'range', 'search', 'view'])
    assert.deepStrictEqual(branchMapUrl.patch({ instance: '', values: { parked: 'on' } }), { 'p.branch-map.parked': 'on' })
  })

  it.effect('scene: the bar is the counts, Find, the zoom group and ⋯; the menu holds only keys and Refresh', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), loaded)
        .expect(HtmlLocator.role('heading', { name: 'Branch map' }))
        .toBeAbsent()
        .expect(HtmlLocator.role('group', { name: 'Zoom' }))
        .toExist()
        .childEmit(Menu, more, opened)
        .expect(Locator.attr('data-branch-map-action'))
        .toHaveCount(2)
        .childEmit(Menu, more, picked('legend'))
        .expect(Locator.attr('data-branch-map-legend'))
        .toExist()
        .childEmit(Menu, more, picked('refresh'))
        .subscription(mapRead(1), loaded)
    }),
  )

  it.effect('scene: the counts say what waits on the person, and a count narrows the map to its state', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), loaded)
        .expect(Locator.attr('data-branch-count', 'question'))
        .toHaveText(/1/)
        .expect(Locator.attr('data-branch-count', 'conflict'))
        .toHaveText(/1/)
        .expect(Locator.attr('data-branch-count', 'landing'))
        .toHaveText(/1/)
        .expect(Locator.attr('data-branch-count', 'working'))
        .toHaveText(/3/)
        .click(Locator.attr('data-branch-count', 'conflict'))
        .expect(Locator.attr('data-branch-count', 'conflict'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-branch-map-filter', 'conflict'))
        .toExist()
    }),
  )

  it.effect('scene: a count names the part of its state the map leaves off screen, and a hand-moved view is kept in the address', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), loaded)
        .expect(Locator.attr('data-branch-count-off', 'conflict'))
        .toBeAbsent()
        .mounted(BranchMapCanvas, { _tag: 'OffScreen', counts: { question: 0, conflict: 1, landing: 0, working: 2 } })
        .expect(Locator.attr('data-branch-count-off', 'conflict'))
        .toHaveText('+1')
        .expect(Locator.attr('data-branch-count', 'conflict'))
        .toHaveAttribute('aria-label', '1 conflicted, 1 off-screen')
        .expect(Locator.attr('data-branch-count-off', 'working'))
        .toHaveText('+2')
        .expect(Locator.attr('data-branch-count-off', 'question'))
        .toBeAbsent()
        .mounted(BranchMapCanvas, { _tag: 'Moved', view: '0.700~-120~300~36000000~landscape~abc' })
        .resolve(branchMapUrl.writing, undefined)
    }),
  )

  it.effect('scene: idle and landed branches fold into one parked count, and the count unfolds them into the panel URL state', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), loaded)
        .expect(Locator.attr('data-branch-map-parked'))
        .toHaveText(/5\s*inactive/)
        .expect(Locator.attr('data-branch-map-parked'))
        .toHaveAttribute('aria-pressed', 'false')
        .click(Locator.attr('data-branch-map-parked'))
        .expectExact(branchMapUrl.writing.make({ texts: { parked: 'on' }, mode: 'replace' }))
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-parked'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('scene: opening a parked branch from a stack row unfolds the parked branches so the map can fly there', () =>
    Effect.gen(function* () {
      const s = yield* fresh({ branch: 'mr' })
      s.subscription(mapRead(0), loaded)
        .click(Locator.attr('data-branch-map-stack', 'mt'))
        .expectExact(branchMapUrl.writing.make({ texts: { branch: 'mt', parked: 'on' }, mode: 'replace' }))
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-parked'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('scene: with nothing live off main, the map offers to show the parked branches', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      const quiet = morning.branches.filter(branch => branch.state === 'idle' || branch.state === 'landed').map(branch => ({ ...branch, parent: null }))
      s.subscription(mapRead(0), BranchMapMessage.Loaded({ snapshot: { ...morning, branches: quiet }, at: readAt }))
        .expect(Locator.attr('data-branch-map-quiet'))
        .toHaveText(/Show 5 inactive/)
        .click(HtmlLocator.role('button', { name: 'Show 5 inactive' }))
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-quiet'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a picked branch opens its details — state, question, stack and revisions — and Open thread opens its thread', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), loaded)
        .mounted(BranchMapCanvas, { _tag: 'Selected', id: 'kq' })
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-drawer', 'kq'))
        .toExist()
        .expect(Locator.attr('data-branch-map-state', 'question'))
        .toHaveText(/waiting on you/)
        .expect(Locator.attr('data-branch-map-question'))
        .toHaveText('Land on main now or wait for the palette stack?')
        .expect(Locator.attr('data-branch-map-revision'))
        .toHaveCount(2)
        .click(Locator.attr('data-branch-map-open', 'th_kq'))
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'th_kq', title: 'Palette scope chip' } }))
    }),
  )

  it.effect("scene: the drawer offers the plugins' revision entries on the branch's tip, filled with its repository and trunk", () =>
    Effect.gen(function* () {
      pageMenuItems.provide(() => [
        {
          _tag: 'MenuItem',
          plugin: 'code-viewer',
          id: 'open-range',
          menu: 'revision',
          title: 'Open all branch changes in viewer',
          command: 'page.codeviewer.open',
          input: { source: { _tag: 'Range', root: '{root}', from: '{trunk}', to: '{revision}' } },
        },
      ])
      yield* Effect.addFinalizer(() => Effect.sync(() => pageMenuItems.provide(() => [])))
      const tip = morning.branches.find(branch => branch.id === 'kq')?.revisions[0]?.commitId ?? ''
      const s = yield* fresh()
      s.subscription(mapRead(0), loaded)
        .mounted(BranchMapCanvas, { _tag: 'Selected', id: 'kq' })
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-entry', 'plugin:code-viewer/open-range'))
        .toHaveText('Open all branch changes in viewer')
        .click(Locator.attr('data-branch-map-entry', 'plugin:code-viewer/open-range'))
        .emitted(
          IslandEvents.RunCommand({
            command: 'codeviewer.open',
            input: { source: { _tag: 'Range', root: morning.root, from: morning.trunkCommit, to: tip } },
          }),
        )
    }).pipe(Effect.scoped),
  )

  it.effect('scene: the drawer names the thread on its own line, so Open thread stays one short button at any width', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), loaded)
        .mounted(BranchMapCanvas, { _tag: 'Selected', id: 'kq' })
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-thread'))
        .toHaveText('Palette scope chip')
        .expect(Locator.attr('data-branch-map-thread'))
        .toHaveAttribute('data-tip', 'Palette scope chip')
        .expect(Locator.attr('data-branch-map-open', 'th_kq'))
        .toHaveText(/^Open thread\s*O$/)
    }),
  )

  it.effect('scene: the drawer lists the whole stack, and a row of it opens that branch and flies the map there', () =>
    Effect.gen(function* () {
      const s = yield* fresh({ branch: 'mu' })
      s.subscription(mapRead(0), loaded)
        .expect(Locator.attr('data-branch-map-stack'))
        .toHaveCount(4)
        .expect(Locator.attr('data-branch-map-stack', 'mu'))
        .toHaveAttribute('aria-current', 'true')
        .click(Locator.attr('data-branch-map-stack', 'mr'))
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-drawer', 'mr'))
        .toExist()
        .expect(Locator.attr('data-branch-map-request', 'focus:mr'))
        .toExist()
    }),
  )

  it.effect('scene: ⌘K finds a revision by change id, the arrows fly the map to each hit, and Enter opens its branch', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), loaded)
        .click(Locator.attr('data-branch-map-find'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-branch-map-finder'))
        .toExist()
        .childEmit(Combobox, 'branch-map-finder', ComboboxEvents.RequestedInputValue({ inputValue: 'nvklm', reason: 'input-change' }))
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-hit'))
        .toHaveCount(1)
        .expect(Locator.attr('data-branch-map-hit', 'nv'))
        .toHaveText(/one VCS contract/)
        .childEmit(Combobox, 'branch-map-finder', ComboboxEvents.Highlighted({ value: nvklm, index: 0, reason: 'keyboard' }))
        .expect(Locator.attr('data-branch-map-request', 'focus:nv'))
        .toExist()
        .childEmit(Combobox, 'branch-map-finder', ComboboxEvents.Picked({ value: nvklm, reason: 'item-press' }))
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-finder'))
        .toBeAbsent()
        .expect(Locator.attr('data-branch-map-drawer', 'nv'))
        .toExist()
    }),
  )

  it.effect('scene: the finder narrows to a lane and reads after: out of the query', () =>
    Effect.gen(function* () {
      const s = yield* fresh({ search: 'after:2d' })
      s.subscription(mapRead(0), loaded)
        .expect(Locator.attr('data-branch-map-inline'))
        .toHaveText('after:2d')
        .expect(Locator.attr('data-branch-map-hit'))
        .toHaveCount(5)
        .click(Locator.attr('data-branch-map-lane', 'branch'))
        .resolve(branchMapUrl.writing, undefined)
        .expect(Locator.attr('data-branch-map-hit'))
        .toHaveCount(10)
    }),
  )

  it.effect('scene: a read that fails says why and offers Retry; a source that did not answer is named unknown', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), BranchMapMessage.Failed({ message: 'BranchMapUnavailable: /site is a git repository' }))
        .expect(Locator.attr('id', 'branch-map-error'))
        .toHaveText(/git repository/)
      const partial = yield* fresh()
      partial
        .subscription(
          mapRead(0),
          BranchMapMessage.Loaded({
            snapshot: { ...morning, sources: [...morning.sources.slice(0, 1), { source: 'runs', state: 'unavailable', message: 'runs.list did not answer.' }] },
            at: readAt,
          }),
        )
        .expect(Locator.attr('data-branch-map-unknown', 'runs'))
        .toHaveText(/who is working/)
    }),
  )

  it.effect('a moved view reads no map', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), loaded)
      const reads = [...s.subscriptions]
      s.subscription('branchMapUrl', BranchMapMessage.ReadUrl({ ...branchMapUrl.defaults, view: '1,2,3' }))
      assert.strictEqual(s.pending.length, 0)
      assert.deepStrictEqual([...s.subscriptions], reads)
    }),
  )

  it.effect('follows changes only while the panel is on screen', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      const following = mapRead(0)
      s.subscription(mapRead(0), loaded)
      assert.include(s.subscriptions, following)
      s.mounted(branchMapDrawn, false)
      assert.notInclude(s.subscriptions, following)
      s.mounted(branchMapDrawn, true)
      assert.include(s.subscriptions, following)
    }),
  )

  it.effect('scene: an empty repository says how a branch gets onto the map', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(mapRead(0), BranchMapMessage.Loaded({ snapshot: { ...morning, branches: [] }, at: readAt }))
        .expect(Locator.attr('data-branch-map-empty'))
        .toHaveText(/No branches off main/)
    }),
  )

  // Writing-plugins rule 7: two panels of the kind keep their own open branch.
  it.effect('two panels keep their own state: opening a branch in one leaves the other alone', () =>
    Effect.gen(function* () {
      const first = yield* fresh()
      const second = yield* fresh()
      first.subscription(mapRead(0), loaded)
      second.subscription(mapRead(0), loaded)
      first.mounted(BranchMapCanvas, { _tag: 'Selected', id: 'nv' }).resolve(branchMapUrl.writing, undefined)
      first.expect(Locator.attr('data-branch-map-drawer', 'nv')).toExist()
      second.expect(Locator.attr('data-branch-map-drawer')).toBeAbsent()
    }),
  )
})
