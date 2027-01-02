import { assert, describe, it } from '@effect/vitest'
import { type SlotTree, SlotTrees } from '@notrecode/inspect/slot-tree'

/**
 * The Inspect panel's slot tree, as the page's `data-ui-region` / `data-ui-item` wrappers give it in document order:
 * the breadcrumbs up from a pinned item, the rows drawn (only the selected path expanded, as the devtools' markup view
 * does) and the keys that move the selection.
 */

const tree: SlotTree = [
  { id: 0, regionId: 'shell.rail-foot', itemId: 'open-notifications', parent: null },
  { id: 1, regionId: 'shell.rail-foot', itemId: 'pair-webmcp', parent: null },
  { id: 2, regionId: 'shell.main', itemId: 'core:thread', parent: null },
  { id: 3, regionId: 'thread.composer.dock', itemId: 'goals.row', parent: 2 },
  { id: 4, regionId: 'thread.composer.dock', itemId: 'processes.rows', parent: 2 },
  { id: 5, regionId: 'thread.header.actions', itemId: 'share', parent: 2 },
  { id: 6, regionId: 'goals.row.end', itemId: 'goals.menu', parent: 3 },
]

const drawn = (selected: number) =>
  SlotTrees.rows({ tree, selected }).map(row =>
    row._tag === 'Region' ? `${row.depth}:${row.regionId}` : `${row.depth}:${row.node.itemId}${row.expanded ? '+' : ''}`,
  )

describe('slot tree', () => {
  it('lists the breadcrumbs from the outermost region down to the item', () => {
    assert.deepStrictEqual(
      SlotTrees.ancestry({ tree, id: 6 }).map(node => node.itemId),
      ['core:thread', 'goals.row', 'goals.menu'],
    )
    assert.deepStrictEqual(SlotTrees.ancestry({ tree, id: 9 }), [])
  })

  it('expands only the selected path, its regions as headers', () => {
    assert.deepStrictEqual(drawn(3), [
      '0:shell.rail-foot',
      '0:open-notifications',
      '0:pair-webmcp',
      '0:shell.main',
      '0:core:thread+',
      '1:thread.composer.dock',
      '1:goals.row+',
      '2:goals.row.end',
      '2:goals.menu',
      '1:processes.rows',
      '1:thread.header.actions',
      '1:share',
    ])
    assert.deepStrictEqual(drawn(0), ['0:shell.rail-foot', '0:open-notifications+', '0:pair-webmcp', '0:shell.main', '0:core:thread'])
  })

  it('moves like a markup view: ↑/↓ visible rows, ← parent, → first child, Home/End', () => {
    const move = (selected: number, key: string) => SlotTrees.move({ tree, selected, key })
    assert.strictEqual(move(3, 'ArrowDown'), 6)
    assert.strictEqual(move(6, 'ArrowDown'), 4)
    assert.strictEqual(move(3, 'ArrowUp'), 2)
    assert.strictEqual(move(0, 'ArrowUp'), 0)
    assert.strictEqual(move(6, 'ArrowLeft'), 3)
    assert.strictEqual(move(0, 'ArrowLeft'), 0)
    assert.strictEqual(move(2, 'ArrowRight'), 3)
    assert.strictEqual(move(1, 'ArrowRight'), 1)
    assert.strictEqual(move(3, 'End'), 5)
    assert.strictEqual(move(5, 'Home'), 0)
    assert.strictEqual(move(3, 'x'), 3)
  })

  it('leaves out the regions only the shell fills (notices, the empty work area) unless they hold the selection or a plugin item', () => {
    const page: SlotTree = [
      { id: 0, regionId: 'shell.notices', itemId: 'core:connection', parent: null },
      { id: 1, regionId: 'shell.empty-main', itemId: 'core:new-thread', parent: null },
      { id: 2, regionId: 'shell.main', itemId: 'core:thread', parent: null },
      { id: 3, regionId: 'thread.composer.dock', itemId: 'goals.row', parent: 2 },
      { id: 4, regionId: 'thread.notices', itemId: 'core:notices', parent: 2 },
    ]
    const regions = (selected: number) => [...new Set(SlotTrees.withoutShell({ tree: page, selected }).map(node => node.regionId))]
    assert.deepStrictEqual(regions(3), ['shell.main', 'thread.composer.dock'], 'core:thread stays: it holds a plugin item')
    assert.deepStrictEqual(regions(1), ['shell.empty-main', 'shell.main', 'thread.composer.dock'], 'the picked shell item stays')
  })
})
