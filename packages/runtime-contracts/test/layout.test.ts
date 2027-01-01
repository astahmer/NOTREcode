import { describe, expect, it } from '@effect/vitest'
import { Effect, Exit, Schema } from 'effect'
import {
  type DropTarget,
  emptyLayout,
  type Layout,
  ValidLayout as LayoutSchema,
  layoutProblem,
  minimumFraction,
  LayoutDocument,
  Layouts,
  Documents,
} from '../src/layout/index.ts'

/** Every branch's path (child indexes from the root): what a resize's `path` addresses. */
const branchPaths = (layout: Layout): ReadonlyArray<ReadonlyArray<number>> => {
  const walk = (node: NonNullable<Layout['root']>, path: ReadonlyArray<number>): ReadonlyArray<ReadonlyArray<number>> =>
    node._tag === 'Leaf' ? [] : [path, ...node.children.flatMap((child, index) => walk(child.node, [...path, index]))]
  return layout.root === null ? [] : walk(layout.root, [])
}

const valid = (layout: Layout) => {
  expect(layoutProblem(layout)).toBeUndefined()
  expect(Schema.is(LayoutSchema)(layout)).toBe(true)
  return layout
}

/** Three tabs in one group: p0, p1, p2 in g1. */
const threeTabs = () => ['notes', 'notes', 'counter'].reduce((layout, kind) => valid(Layouts.openPanel(layout, { kind })), emptyLayout)

describe('layout schema', () => {
  it('refuses trees the operations could never produce', () => {
    const base = threeTabs()
    const broken: ReadonlyArray<[string, unknown]> = [
      ['a single-child branch', { ...base, root: { _tag: 'Branch', orientation: 'row', children: [{ size: 1, node: { _tag: 'Leaf', group: 'g1' } }] } }],
      [
        'sizes not summing to 1',
        {
          ...base,
          root: {
            _tag: 'Branch',
            orientation: 'row',
            children: [
              { size: 0.5, node: { _tag: 'Leaf', group: 'g1' } },
              { size: 0.2, node: { _tag: 'Leaf', group: 'g9' } },
            ],
          },
        },
      ],
      ['an unplaced group', { ...base, groups: { ...base.groups, g9: { id: 'g9', panels: ['p0'], active: 'p0' } } }],
      ['an active tab outside its group', { ...base, groups: { g1: { id: 'g1', panels: ['p0', 'p1', 'p2'], active: 'p7' } } }],
      ['a panel without a record', { ...base, panels: { p0: base.panels.p0 } }],
      ['a maximized floating group', { ...base, maximized: 'g9' }],
    ]
    for (const [name, value] of broken) expect(Schema.is(LayoutSchema)(value), name).toBe(false)
  })

  it('opens the first panel as the root and the next ones as tabs of the focused group', () => {
    const layout = threeTabs()
    expect(layout.root).toEqual({ _tag: 'Leaf', group: 'g1' })
    expect(layout.groups.g1).toEqual({ id: 'g1', panels: ['p0', 'p2', 'p3'], active: 'p3' })
  })
})

describe('layout operations', () => {
  it('splits a tab to every edge of its group and merges it back', () => {
    const layout = threeTabs()
    const right = valid(Layouts.movePanel(layout, { panel: 'p3', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }))
    expect(right.root).toMatchObject({ _tag: 'Branch', orientation: 'row', children: [{ size: 0.5 }, { size: 0.5, node: { _tag: 'Leaf', group: 'g4' } }] })
    const below = valid(Layouts.movePanel(right, { panel: 'p2', to: { _tag: 'Edge', group: 'g4', edge: 'bottom' } }))
    expect(below.root).toMatchObject({
      _tag: 'Branch',
      orientation: 'row',
      children: [{ node: { _tag: 'Leaf', group: 'g1' } }, { node: { _tag: 'Branch', orientation: 'column' } }],
    })
    const merged = valid(Layouts.movePanel(below, { panel: 'p2', to: { _tag: 'Center', group: 'g1' } }))
    expect(merged.groups.g1?.panels).toEqual(['p0', 'p2'])
    expect(merged.groups.g5).toBeUndefined()
    expect(merged.root?._tag).toBe('Branch')
  })

  it('reorders tabs inside a strip, in both directions', () => {
    const layout = threeTabs()
    expect(valid(Layouts.movePanel(layout, { panel: 'p0', to: { _tag: 'Tab', group: 'g1', index: 3 } })).groups.g1?.panels).toEqual(['p2', 'p3', 'p0'])
    expect(valid(Layouts.movePanel(layout, { panel: 'p3', to: { _tag: 'Tab', group: 'g1', index: 0 } })).groups.g1?.panels).toEqual(['p3', 'p0', 'p2'])
    expect(Layouts.movePanel(layout, { panel: 'p2', to: { _tag: 'Tab', group: 'g1', index: 1 } }).groups.g1?.panels).toEqual(['p0', 'p2', 'p3'])
  })

  it('treats a no-op move as the same layout object', () => {
    const single = valid(Layouts.openPanel(emptyLayout, { kind: 'notes' }))
    expect(Layouts.movePanel(single, { panel: 'p0', to: { _tag: 'Edge', group: 'g1', edge: 'left' } })).toBe(single)
    expect(Layouts.movePanel(single, { panel: 'p0', to: { _tag: 'Root', edge: 'left' } })).toBe(single)
    expect(Layouts.movePanel(single, { panel: 'nope', to: { _tag: 'Center', group: 'g1' } })).toBe(single)
    expect(Layouts.closePanel(single, { panel: 'nope' })).toBe(single)
  })

  it('removes a group emptied by a move and collapses its branch', () => {
    const split = valid(Layouts.movePanel(threeTabs(), { panel: 'p3', to: { _tag: 'Edge', group: 'g1', edge: 'left' } }))
    const back = valid(Layouts.movePanel(split, { panel: 'p3', to: { _tag: 'Tab', group: 'g1', index: 0 } }))
    expect(back.root).toEqual({ _tag: 'Leaf', group: 'g1' })
    expect(Object.keys(back.groups)).toEqual(['g1'])
    expect(back.groups.g1?.panels).toEqual(['p3', 'p0', 'p2'])
  })

  it('docks at the layout edge with an equal share for the new column', () => {
    const twoColumns = valid(Layouts.movePanel(threeTabs(), { panel: 'p3', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }))
    const three = valid(Layouts.movePanel(twoColumns, { panel: 'p2', to: { _tag: 'Root', edge: 'left' } }))
    expect(three.root?._tag === 'Branch' && three.root.children.map(child => child.size.toFixed(3))).toEqual(['0.333', '0.333', '0.333'])
    const bottom = valid(Layouts.movePanel(three, { panel: 'p0', to: { _tag: 'Root', edge: 'bottom' } }))
    expect(bottom.root).toMatchObject({ _tag: 'Branch', orientation: 'column' })
  })

  it('closes tabs and groups, moving focus to a group that still exists', () => {
    const split = valid(Layouts.movePanel(threeTabs(), { panel: 'p3', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }))
    expect(split.active).toBe('g4')
    const closed = valid(Layouts.closePanel(split, { panel: 'p3' }))
    expect(closed.active).toBe('g1')
    expect(closed.root).toEqual({ _tag: 'Leaf', group: 'g1' })
    const empty = valid(Layouts.closeGroup(closed, { group: 'g1' }))
    expect(empty).toMatchObject({ root: null, groups: {}, panels: {}, active: null })
  })

  it('activates the neighbour when the active tab closes', () => {
    const layout = valid(Layouts.activatePanel(threeTabs(), { panel: 'p2' }))
    expect(valid(Layouts.closePanel(layout, { panel: 'p2' })).groups.g1?.active).toBe('p3')
    expect(valid(Layouts.closePanel(threeTabs(), { panel: 'p3' })).groups.g1?.active).toBe('p2')
  })

  it('resizes within bounds and keeps sizes summing to 1', () => {
    const split = valid(Layouts.movePanel(threeTabs(), { panel: 'p3', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }))
    const wider = valid(Layouts.resize(split, { path: [], index: 0, delta: 0.2 }))
    expect(wider.root?._tag === 'Branch' && wider.root.children.map(child => child.size)).toEqual([0.7, expect.closeTo(0.3)])
    const clamped = valid(Layouts.resize(wider, { path: [], index: 0, delta: 5 }))
    expect(clamped.root?._tag === 'Branch' && clamped.root.children[1]?.size).toBeCloseTo(minimumFraction)
    expect(Layouts.resize(split, { path: [3], index: 0, delta: 0.1 })).toBe(split)
    expect(Layouts.resize(split, { path: [], index: 1, delta: 0.1 })).toBe(split)
    const equal = valid(Layouts.setSizes(clamped, { path: [], sizes: [1, 1] }))
    expect(equal.root?._tag === 'Branch' && equal.root.children.map(child => child.size)).toEqual([0.5, 0.5])
  })

  it('floats a group, moves it, keeps it inside the layout and docks it back', () => {
    const split = valid(Layouts.movePanel(threeTabs(), { panel: 'p3', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }))
    const floated = valid(Layouts.floatGroup(split, { group: 'g4' }))
    expect(floated.root).toEqual({ _tag: 'Leaf', group: 'g1' })
    expect(floated.floating.map(entry => entry.group)).toEqual(['g4'])
    const moved = valid(Layouts.moveFloating(floated, { group: 'g4', rect: { x: 0.9, y: -1, width: 0.5, height: 0.5 } }))
    expect(moved.floating[0]?.rect).toEqual({ x: 0.5, y: 0, width: 0.5, height: 0.5 })
    const docked = valid(Layouts.dockGroup(moved, { group: 'g4', to: { group: 'g1', edge: 'bottom' } }))
    expect(docked.floating).toEqual([])
    expect(docked.root).toMatchObject({ _tag: 'Branch', orientation: 'column' })
    const tabbed = valid(Layouts.movePanel(floated, { panel: 'p0', to: { _tag: 'Center', group: 'g4' } }))
    expect(tabbed.groups.g4?.panels).toEqual(['p3', 'p0'])
    const fromFloat = valid(Layouts.movePanel(floated, { panel: 'p3', to: { _tag: 'Float', rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 } } }))
    expect(fromFloat.floating).toEqual([{ group: 'g4', rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 } }])
  })

  it('maximizes a docked group, and focusing another group restores the tree', () => {
    const split = valid(Layouts.movePanel(threeTabs(), { panel: 'p3', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }))
    const maximized = valid(Layouts.toggleMaximize(split, { group: 'g1' }))
    expect(maximized.maximized).toBe('g1')
    expect(valid(Layouts.toggleMaximize(maximized, { group: 'g1' })).maximized).toBeNull()
    expect(valid(Layouts.focusAdjacent(maximized, { step: 1 }))).toMatchObject({ active: 'g4', maximized: null })
    expect(Layouts.toggleMaximize(Layouts.floatGroup(split, { group: 'g4' }), { group: 'g4' }).maximized).toBeNull()
  })

  it('cycles focus and tabs, wrapping around', () => {
    const split = valid(Layouts.movePanel(threeTabs(), { panel: 'p3', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }))
    expect(Layouts.focusAdjacent(split, { step: 1 }).active).toBe('g1')
    expect(Layouts.focusAdjacent(split, { step: -1 }).active).toBe('g1')
    const left = Layouts.focusAdjacent(split, { step: 1 })
    expect(Layouts.cycleTab(left, { step: 1 }).groups.g1?.active).toBe('p0')
    expect(Layouts.cycleTab(left, { step: -1 }).groups.g1?.active).toBe('p0')
    expect(valid(Layouts.splitActive(left, { edge: 'bottom' })).root).toMatchObject({ _tag: 'Branch', orientation: 'row' })
  })

  it('lists groups and panels in reading order for the keyboard and a phone’s open panels', () => {
    const split = valid(Layouts.movePanel(threeTabs(), { panel: 'p0', to: { _tag: 'Edge', group: 'g1', edge: 'left' } }))
    expect(Layouts.groupOrder(split)).toEqual(['g4', 'g1'])
    expect(Layouts.panelOrder(split).map(panel => panel.id)).toEqual(['p0', 'p2', 'p3'])
    expect(branchPaths(split)).toEqual([[]])
  })
})

describe('docks', () => {
  /** A threads list in the left dock, a thread tab in the tree: the web shell's default arrangement. */
  const shell = () => {
    const withList = valid(Layouts.openPanel(emptyLayout, { kind: 'threads', to: { _tag: 'Dock', side: 'left', index: 0 } }))
    return valid(Layouts.openPanel(withList, { kind: 'thread', params: { threadId: 'a' }, to: { _tag: 'Root', edge: 'right' } }))
  }

  it('opens a panel into an empty dock as its group, outside the split tree', () => {
    const layout = shell()
    expect(Layouts.docksOf(layout).left.group).toBe('g1')
    expect(layout.root).toEqual({ _tag: 'Leaf', group: 'g3' })
    expect(Layouts.groupOrder(layout)).toEqual(['g1', 'g3'])
    expect(Layouts.dockOf(layout, 'g1')).toBe('left')
  })

  it('moves a running thread into the sidebar and back to the tree', () => {
    const layout = shell()
    const docked = valid(Layouts.movePanel(layout, { panel: 'p2', to: { _tag: 'Dock', side: 'left', index: 1 } }))
    expect(docked.groups['g1']?.panels).toEqual(['p0', 'p2'])
    expect(docked.root).toBeNull()
    const back = valid(Layouts.movePanel(docked, { panel: 'p2', to: { _tag: 'Root', edge: 'right' } }))
    expect(back.groups['g1']?.panels).toEqual(['p0'])
    expect(back.root?._tag).toBe('Leaf')
  })

  it('moves the sidebar list into the tree and leaves the dock empty, then docks it on the right', () => {
    const layout = shell()
    const inTree = valid(Layouts.movePanel(layout, { panel: 'p0', to: { _tag: 'Edge', group: 'g3', edge: 'left' } }))
    expect(Layouts.docksOf(inTree).left.group).toBeNull()
    const right = valid(Layouts.movePanel(inTree, { panel: 'p0', to: { _tag: 'Dock', side: 'right', index: 0 } }))
    expect(Layouts.docksOf(right).right.group).not.toBeNull()
    expect(Layouts.groupOrder(right).at(-1)).toBe(Layouts.docksOf(right).right.group)
  })

  it('collapses and expands a dock; showing one of its panels or dropping on it expands it', () => {
    const collapsed = valid(Layouts.toggleDock(shell(), { side: 'left' }))
    expect(Layouts.docksOf(collapsed).left.collapsed).toBe(true)
    expect(Layouts.docksOf(Layouts.activatePanel(collapsed, { panel: 'p0' })).left.collapsed).toBe(false)
    expect(Layouts.docksOf(Layouts.movePanel(collapsed, { panel: 'p2', to: { _tag: 'Dock', side: 'left', index: 0 } })).left.collapsed).toBe(false)
    expect(Layouts.toggleDock(collapsed, { side: 'left', collapsed: true })).toBe(collapsed)
  })

  it('clamps a dock width to its bounds', () => {
    expect(Layouts.docksOf(Layouts.resizeDock(shell(), { side: 'left', width: 20 })).left.width).toBe(180)
    expect(Layouts.docksOf(Layouts.resizeDock(shell(), { side: 'left', width: 5000 })).left.width).toBe(4096)
    expect(Layouts.resizeDock(shell(), { side: 'left', width: Number.NaN })).toEqual(shell())
  })

  it('refuses a dock group that is also in the tree', () => {
    const layout = shell()
    expect(layoutProblem({ ...layout, docks: { ...Layouts.docksOf(layout), right: { group: 'g3', collapsed: false, width: 320 } } })).toBe(
      'a group is placed twice',
    )
  })

  it('reads a layout saved before docks existed as empty docks', () => {
    const { docks: _none, ...old } = shell()
    expect(Layouts.docksOf({ ...old, groups: { g3: old.groups['g3']! }, panels: { p2: old.panels['p2']! } }).left.group).toBeNull()
  })
})

describe('stacked docks', () => {
  /** The threads list (p0, g1) in the left dock and a thread tab (p2, g3) in the tree. */
  const shell = () => {
    const withList = valid(Layouts.openPanel(emptyLayout, { kind: 'threads', to: { _tag: 'Dock', side: 'left', index: 0 } }))
    return valid(Layouts.openPanel(withList, { kind: 'thread', params: { threadId: 'a' }, to: { _tag: 'Root', edge: 'right' } }))
  }
  /** The thread tab dropped on the left dock's bottom half: the list above, the thread below (g4). */
  const stacked = () => valid(Layouts.movePanel(shell(), { panel: 'p2', to: { _tag: 'DockEdge', side: 'left', edge: 'bottom' } }))

  it('splits a dock into two groups sharing its height, on the half the drop names', () => {
    const below = stacked()
    expect(Layouts.docksOf(below).left).toMatchObject({ group: 'g1', stack: { group: 'g4', edge: 'bottom', split: 0.5 } })
    expect(Layouts.dockGroups(below, 'left')).toEqual(['g1', 'g4'])
    expect(below.groups['g4']?.panels).toEqual(['p2'])
    expect(below.root).toBeNull()
    expect(Layouts.groupOrder(below)).toEqual(['g1', 'g4'])
    expect(Layouts.dockOf(below, 'g4')).toBe('left')
    const above = valid(Layouts.movePanel(shell(), { panel: 'p2', to: { _tag: 'DockEdge', side: 'left', edge: 'top' } }))
    expect(Layouts.dockGroups(above, 'left')).toEqual(['g4', 'g1'])
    const empty = valid(Layouts.openPanel(emptyLayout, { kind: 'usage', to: { _tag: 'DockEdge', side: 'right', edge: 'bottom' } }))
    expect(Layouts.docksOf(empty).right).toMatchObject({ group: 'g1' })
    expect(Layouts.docksOf(empty).right.stack).toBeUndefined()
  })

  it('adds to the group on that half once two are stacked, and moves tabs between them', () => {
    const top = valid(Layouts.openPanel(stacked(), { kind: 'usage', to: { _tag: 'DockEdge', side: 'left', edge: 'top' } }))
    expect(top.groups['g1']?.panels).toEqual(['p0', 'p5'])
    expect(Layouts.dockGroups(top, 'left')).toEqual(['g1', 'g4'])
    const moved = valid(Layouts.movePanel(top, { panel: 'p5', to: { _tag: 'DockEdge', side: 'left', edge: 'bottom' } }))
    expect(moved.groups['g4']?.panels).toEqual(['p2', 'p5'])
    // The rail's lower list is the bottom group's strip.
    const back = valid(Layouts.movePanel(moved, { panel: 'p5', to: { _tag: 'Tab', group: 'g1', index: 0 } }))
    expect(back.groups['g1']?.panels).toEqual(['p5', 'p0'])
  })

  it("collapses back to one group when a stacked group's last tab closes or leaves", () => {
    const closed = valid(Layouts.closePanel(stacked(), { panel: 'p2' }))
    expect(Layouts.docksOf(closed).left).toEqual({ group: 'g1', collapsed: false, width: 264 })
    // The dock's own group leaving: the stacked one becomes the dock's group.
    const moved = valid(Layouts.movePanel(stacked(), { panel: 'p0', to: { _tag: 'DockEdge', side: 'left', edge: 'bottom' } }))
    expect(Layouts.docksOf(moved).left).toEqual({ group: 'g4', collapsed: false, width: 264 })
    expect(moved.groups['g4']?.panels).toEqual(['p2', 'p0'])
    const out = valid(Layouts.movePanel(stacked(), { panel: 'p2', to: { _tag: 'Root', edge: 'right' } }))
    expect(Layouts.dockGroups(out, 'left')).toEqual(['g1'])
  })

  it("leaves a dock's only tab where it is when dropped on its own dock's half", () => {
    const layout = shell()
    expect(Layouts.movePanel(layout, { panel: 'p0', to: { _tag: 'DockEdge', side: 'left', edge: 'top' } })).toBe(layout)
  })

  it("stacks a sidebar from the keyboard: Split down on a dock's group is its dock's bottom half", () => {
    const two = valid(Layouts.movePanel(shell(), { panel: 'p2', to: { _tag: 'Dock', side: 'left', index: 1 } }))
    const split = valid(Layouts.splitActive(two, { edge: 'bottom' }))
    expect(Layouts.dockGroups(split, 'left')).toEqual(['g1', 'g4'])
    expect(split.groups['g4']?.panels).toEqual(['p2'])
    // A side edge on a dock's group still adds a tab: a dock never splits sideways.
    const side = valid(Layouts.movePanel(split, { panel: 'p2', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }))
    expect(Layouts.dockGroups(side, 'left')).toEqual(['g1'])
  })

  it('clamps the split between the stacked groups', () => {
    expect(Layouts.docksOf(Layouts.resizeDockStack(stacked(), { side: 'left', split: 0.01 })).left.stack?.split).toBe(0.15)
    expect(Layouts.docksOf(Layouts.resizeDockStack(stacked(), { side: 'left', split: 0.99 })).left.stack?.split).toBe(0.85)
    const layout = stacked()
    expect(Layouts.resizeDockStack(layout, { side: 'left', split: Number.NaN })).toBe(layout)
    expect(Layouts.resizeDockStack(layout, { side: 'left', split: 0.5 })).toBe(layout)
    expect(Layouts.resizeDockStack(shell(), { side: 'left', split: 0.3 })).toEqual(shell())
  })

  it('refuses a stack in an empty dock and a stacked group placed twice', () => {
    const layout = stacked()
    const left = Layouts.docksOf(layout).left
    expect(layoutProblem({ ...layout, docks: { ...Layouts.docksOf(layout), left: { ...left, group: null } } })).toBe('an empty dock stacks no group')
    expect(layoutProblem({ ...layout, docks: { ...Layouts.docksOf(layout), left: { ...left, stack: { group: 'g1', edge: 'top', split: 0.5 } } } })).toBe(
      'a group is placed twice',
    )
  })

  it("keeps a stacked dock's group, half and split through the stored document, and reads a dock saved without one", () => {
    const layout = valid(Layouts.resizeDockStack(stacked(), { side: 'left', split: 0.3 }))
    const encoded = JSON.parse(JSON.stringify(Schema.encodeSync(LayoutDocument)({ version: 2, layout, states: {} })))
    expect(Effect.runSync(Documents.decodeDocument(encoded)).layout.docks?.left.stack).toEqual({ group: 'g4', edge: 'bottom', split: 0.3 })
    const saved = JSON.parse(JSON.stringify({ version: 2, layout: shell(), states: {} }))
    expect(Effect.runSync(Documents.decodeDocument(saved)).layout.docks?.left).toEqual({ group: 'g1', collapsed: false, width: 264 })
  })
})

describe('bottom dock', () => {
  /** A thread tab (p0, g1) in the tree and a terminal (p2, g3) in the bottom dock: VS Code's editor above its Panel. */
  const shell = () => {
    const thread = valid(Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'a' } }))
    return valid(Layouts.openPanel(thread, { kind: 'terminal', to: { _tag: 'Bottom', index: 0 } }))
  }

  it('opens a panel into the empty bottom dock as its group, outside the split tree, and the next one as its tab', () => {
    const layout = shell()
    expect(Layouts.bottomOf(layout)).toEqual({ group: 'g3', collapsed: false, height: 280 })
    expect(layout.root).toEqual({ _tag: 'Leaf', group: 'g1' })
    expect(Layouts.groupOrder(layout)).toEqual(['g1', 'g3'])
    const two = valid(Layouts.openPanel(layout, { kind: 'terminal', to: { _tag: 'Bottom', index: 0 } }))
    expect(two.groups['g3']?.panels).toEqual(['p4', 'p2'])
  })

  it('moves any panel kind into the bottom dock and back to the tree, leaving it empty', () => {
    const docked = valid(Layouts.movePanel(shell(), { panel: 'p0', to: { _tag: 'Bottom', index: 1 } }))
    expect(docked.groups['g3']?.panels).toEqual(['p2', 'p0'])
    expect(docked.root).toBeNull()
    const out = valid(Layouts.movePanel(shell(), { panel: 'p2', to: { _tag: 'Edge', group: 'g1', edge: 'right' } }))
    expect(Layouts.bottomOf(out).group).toBeNull()
  })

  it('never splits: an edge drop on its group adds a tab, and it cannot be maximized', () => {
    const layout = shell()
    const withThread = valid(Layouts.movePanel(layout, { panel: 'p0', to: { _tag: 'Edge', group: 'g3', edge: 'top' } }))
    expect(withThread.groups['g3']?.panels).toEqual(['p2', 'p0'])
    expect(Layouts.toggleMaximize(layout, { group: 'g3' })).toBe(layout)
  })

  it('collapses and expands; showing one of its panels or dropping on it expands it', () => {
    const collapsed = valid(Layouts.toggleBottom(shell(), {}))
    expect(Layouts.bottomOf(collapsed).collapsed).toBe(true)
    expect(Layouts.toggleBottom(collapsed, { collapsed: true })).toBe(collapsed)
    expect(Layouts.bottomOf(Layouts.activatePanel(collapsed, { panel: 'p2' })).collapsed).toBe(false)
    expect(Layouts.bottomOf(Layouts.movePanel(collapsed, { panel: 'p0', to: { _tag: 'Bottom', index: 0 } })).collapsed).toBe(false)
  })

  it('clamps its height to its bounds', () => {
    expect(Layouts.bottomOf(Layouts.resizeBottom(shell(), { height: 10 })).height).toBe(120)
    expect(Layouts.bottomOf(Layouts.resizeBottom(shell(), { height: 5000 })).height).toBe(900)
    const layout = shell()
    expect(Layouts.resizeBottom(layout, { height: Number.NaN })).toBe(layout)
  })

  it('refuses a bottom group that is also in the tree, and round-trips through the stored document', () => {
    const layout = shell()
    expect(layoutProblem({ ...layout, bottom: { group: 'g1', collapsed: false, height: 280 } })).toBe('a group is placed twice')
    const resized = valid(Layouts.resizeBottom(layout, { height: 400 }))
    const encoded = JSON.parse(JSON.stringify(Schema.encodeSync(LayoutDocument)({ version: 2, layout: resized, states: {} })))
    expect(Effect.runSync(Documents.decodeDocument(encoded)).layout.bottom).toEqual({ group: 'g3', collapsed: false, height: 400 })
  })
})

/** A small deterministic generator, so a failing sequence reproduces from its seed. */
const random = (seed: number) => {
  let state = seed
  return (max: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return Math.floor(state / 65_536) % max
  }
}

const pick = <A>(next: (max: number) => number, values: ReadonlyArray<A>): A | undefined => values[next(values.length)]

const randomStep = (layout: Layout, next: (max: number) => number): Layout => {
  const panels = Object.keys(layout.panels)
  const groups = Object.keys(layout.groups)
  const edges = ['left', 'right', 'top', 'bottom'] as const
  const panel = pick(next, panels) ?? 'p0'
  const group = pick(next, groups) ?? 'g0'
  const edge = pick(next, edges) ?? 'left'
  const targets: ReadonlyArray<DropTarget> = [
    { _tag: 'Tab', group, index: next(4) },
    { _tag: 'Center', group },
    { _tag: 'Edge', group, edge },
    { _tag: 'Root', edge },
    { _tag: 'Float', rect: { x: next(5) / 10, y: next(5) / 10, width: 0.3, height: 0.3 } },
    { _tag: 'Dock', side: next(2) === 0 ? 'left' : 'right', index: next(3) },
    { _tag: 'DockEdge', side: next(2) === 0 ? 'left' : 'right', edge: next(2) === 0 ? 'top' : 'bottom' },
    { _tag: 'Bottom', index: next(3) },
  ]
  const steps: ReadonlyArray<() => Layout> = [
    () => Layouts.openPanel(layout, { kind: 'notes' }),
    () => Layouts.openPanel(layout, { kind: 'counter', to: pick(next, targets) ?? { _tag: 'Root', edge } }),
    () => Layouts.movePanel(layout, { panel, to: pick(next, targets) ?? { _tag: 'Center', group } }),
    () => Layouts.movePanel(layout, { panel, to: pick(next, targets) ?? { _tag: 'Center', group } }),
    () => Layouts.closePanel(layout, { panel }),
    () => Layouts.resize(layout, { path: pick(next, branchPaths(layout)) ?? [], index: next(3), delta: (next(9) - 4) / 10 }),
    () => Layouts.floatGroup(layout, { group }),
    () => Layouts.dockGroup(layout, { group, to: { edge } }),
    () => Layouts.toggleMaximize(layout, { group }),
    () => Layouts.focusAdjacent(layout, { step: next(2) === 0 ? 1 : -1 }),
    () => Layouts.splitActive(layout, { edge }),
    () => Layouts.activatePanel(layout, { panel }),
    () => Layouts.movePanel(layout, { panel, to: { _tag: 'Dock', side: next(2) === 0 ? 'left' : 'right', index: next(3) } }),
    () => Layouts.toggleDock(layout, { side: next(2) === 0 ? 'left' : 'right' }),
    () => Layouts.resizeDock(layout, { side: 'left', width: 100 + next(700) }),
    () => Layouts.resizeDockStack(layout, { side: next(2) === 0 ? 'left' : 'right', split: next(10) / 10 }),
    () => Layouts.toggleBottom(layout, {}),
    () => Layouts.resizeBottom(layout, { height: next(1200) }),
  ]
  return (pick(next, steps) ?? (() => layout))()
}

describe('layout properties', () => {
  // 12 000 operations, each followed by the full invariant check: ~0.5 s, more on a loaded machine.
  it('keeps every invariant over random operation sequences (200 seeds × 60 steps)', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed)
      let layout = emptyLayout
      for (let step = 0; step < 60; step++) {
        layout = randomStep(layout, next)
        const problem = layoutProblem(layout)
        if (problem !== undefined) throw new Error(`seed ${seed} step ${step}: ${problem}\n${JSON.stringify(layout)}`)
        const placed = Layouts.panelOrder(layout).map(panel => panel.id)
        expect(new Set(placed).size).toBe(Object.keys(layout.panels).length)
      }
    }
  })

  it('round-trips every random layout through the persisted document', () => {
    const next = random(7)
    let layout = emptyLayout
    for (let step = 0; step < 80; step++) {
      layout = randomStep(layout, next)
      const encoded = JSON.parse(JSON.stringify(Schema.encodeSync(LayoutDocument)({ version: 2, layout, states: {} })))
      expect(Effect.runSync(Documents.decodeDocument(encoded)).layout).toEqual(layout)
    }
  })
})

describe('layout documents', () => {
  it('migrates a v1 tab list to one group, keeping the active tab', () => {
    const document = Effect.runSync(
      Documents.decodeDocument({
        version: 1,
        tabs: [
          { id: 'a', kind: 'thread', params: { threadId: 't1' } },
          { id: 'b', kind: 'thread', params: { threadId: 't2' }, title: 'Second' },
        ],
        active: 'b',
      }),
    )
    expect(valid(document.layout).groups.g1).toEqual({ id: 'g1', panels: ['p0', 'p2'], active: 'p2' })
    expect(document.layout.panels.p2).toEqual({ id: 'p2', kind: 'thread', params: { threadId: 't2' }, title: 'Second' })
    expect(Documents.migrateV1({ version: 1, tabs: [], active: null }).layout).toEqual(emptyLayout)
  })

  it('refuses an unknown version and a broken tree with a recovery hint', () => {
    for (const input of [{ version: 9 }, { version: 2, layout: { ...emptyLayout, active: 'g1' }, states: {} }]) {
      const exit = Effect.runSyncExit(Documents.decodeDocument(input))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(JSON.stringify(exit.cause)).toContain('Reset the layout')
    }
  })

  it('prunes panels of kinds that are no longer registered, with their states', () => {
    const layout = threeTabs()
    const pruned = Documents.pruneKinds({ version: 2, layout, states: { p0: { text: 'a' }, p3: { count: 2 } } }, kind => kind === 'notes')
    expect(valid(pruned.layout).groups.g1?.panels).toEqual(['p0', 'p2'])
    expect(pruned.states).toEqual({ p0: { text: 'a' } })
  })
})

describe('a toggling page command (Show or hide the terminal)', () => {
  /** A thread tab in the main area, its terminal in the bottom panel (focused, since it opened last), another thread's terminal beside it. */
  const withTerminals = () => {
    const thread = valid(Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'a' } }))
    const other = valid(Layouts.openPanel(thread, { kind: 'terminal', params: { thread: 'b' }, to: { _tag: 'Bottom', index: 0 } }))
    return valid(Layouts.openPanel(other, { kind: 'terminal', params: { thread: 'a' }, to: { _tag: 'Bottom', index: 1 } }))
  }
  const terminalOf = (layout: Layout, thread: string) =>
    Layouts.panelOrder(layout).find(panel => panel.kind === 'terminal' && panel.params['thread'] === thread)?.id

  it('hides the bottom panel while a terminal has the focus there', () => {
    expect(Layouts.togglePanel(withTerminals(), 'terminal', { thread: 'a' })).toEqual({ _tag: 'Hide' })
  })

  it('shows the thread’s own terminal when the focus is elsewhere or the bottom panel is hidden', () => {
    const layout = withTerminals()
    const own = terminalOf(layout, 'a')
    const threadTab = Layouts.panelOrder(layout).find(panel => panel.kind === 'thread')?.id ?? ''
    const focusedThread = valid(Layouts.activatePanel(layout, { panel: threadTab }))
    expect(Layouts.togglePanel(focusedThread, 'terminal', { thread: 'a' })).toEqual({ _tag: 'Show', panel: own })
    const hidden = valid(Layouts.toggleBottom(layout, {}))
    expect(Layouts.togglePanel(hidden, 'terminal', { thread: 'a' })).toEqual({ _tag: 'Show', panel: own })
    // Showing it reveals the bottom panel again.
    expect(Layouts.bottomOf(Layouts.activatePanel(hidden, { panel: own ?? '' })).collapsed).toBe(false)
  })

  it('opens one when only another thread has a terminal, and hides nothing for another kind', () => {
    const layout = withTerminals()
    const threadTab = Layouts.panelOrder(layout).find(panel => panel.kind === 'thread')?.id ?? ''
    const focusedThread = valid(Layouts.activatePanel(layout, { panel: threadTab }))
    expect(Layouts.togglePanel(focusedThread, 'terminal', { thread: 'c' })).toEqual({ _tag: 'Open' })
    expect(Layouts.togglePanel(layout, 'notes', {})).toEqual({ _tag: 'Open' })
  })
})
