import { assert, describe, it } from '@effect/vitest'
import type { Layout } from '@notrecode/docklayout'
import { ShellRead } from '../src/web/shell/shell-read.ts'

/**
 * What the shell reads from its Model (`shell-read.ts`), the decisions its view takes on the first paint: nothing here waits
 * for a read, so a panel's box is where the next frame finds it.
 */
describe('what the shell reads from its model', () => {
  it("takes the context column's place from this device's fold, before any card answers", () => {
    // `null` is "as the pane's width says": a wide pane draws the column, a narrow one its strip (the panel's container query).
    assert.strictEqual(ShellRead.contextColumnPlace({ open: null, width: null, cards: {} }), 'column')
    assert.strictEqual(ShellRead.contextColumnPlace({ open: true, width: null, cards: { 'host-open.where': { open: false, attention: null } } }), 'column')
    assert.strictEqual(ShellRead.contextColumnPlace({ open: false, width: null, cards: {} }), 'folded')
  })

  it('folds a device that kept no open or fold when web.contextColumnStartsFolded is on, and never overrides the person', () => {
    const place = (open: boolean | null, startsFolded: boolean) =>
      ShellRead.contextColumnPlace(ShellRead.contextColumnDrawn({ open, width: null, cards: {} }, startsFolded))
    assert.strictEqual(place(null, true), 'folded')
    assert.strictEqual(place(null, false), 'column')
    assert.strictEqual(place(true, true), 'column')
    assert.strictEqual(place(false, false), 'folded')
  })

  // Planted fault: answer true for a panel the layout does not hold and a view outside it never streams.
  it('a tab is covered while another tab of its group shows, and only then', () => {
    const thread = (id: string) => ({ id, kind: 'thread', params: { threadId: `thr-${id}` } })
    const layout: Layout = {
      root: { _tag: 'Leaf', group: 'g1' },
      groups: { g1: { id: 'g1', panels: ['p1', 'p2'], active: 'p1' } },
      panels: { p1: thread('p1'), p2: thread('p2') },
      floating: [],
      active: 'g1',
      maximized: null,
      seq: 1,
    }
    assert.isFalse(ShellRead.panelCovered(layout, 'p1'))
    assert.isTrue(ShellRead.panelCovered(layout, 'p2'))
    assert.isFalse(ShellRead.panelCovered({ ...layout, groups: { g1: { id: 'g1', panels: ['p1', 'p2'], active: 'p2' } } }, 'p2'))
    assert.isFalse(ShellRead.panelCovered(layout, 'p3'), 'a panel the layout does not hold')
  })
})
