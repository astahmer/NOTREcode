import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { type DropTarget, emptyLayout, type Layout, layoutProblem, Layouts, ValidLayout as LayoutSchema } from '@notrecode/runtime-contracts/layout'

const valid = (layout: Layout) => {
  expect(layoutProblem(layout)).toBeUndefined()
  expect(Schema.is(LayoutSchema)(layout)).toBe(true)
  return layout
}

const open = (layout: Layout, kind: string, to: DropTarget) => valid(Layouts.openPanel(layout, { kind, to }))

/** A thread in the tree, and a left sidebar whose rail holds Workspaces, Processes and Terminal. */
const sidebar = () => {
  const thread = open(emptyLayout, 'thread', { _tag: 'Root', edge: 'right' })
  const workspaces = open(thread, 'workspaces', { _tag: 'Dock', side: 'left', index: 0 })
  const processes = open(workspaces, 'processes', { _tag: 'Dock', side: 'left', index: 1 })
  return open(processes, 'terminal', { _tag: 'Dock', side: 'left', index: 2 })
}

const idOf = (layout: Layout, kind: string) => Object.values(layout.panels).find(panel => panel.kind === kind)?.id ?? ''
const base = sidebar()
const [thread = '', workspaces = '', processes = '', terminal = ''] = ['thread', 'workspaces', 'processes', 'terminal'].map(kind => idOf(base, kind))
const railOf = (layout: Layout) => {
  const group = Layouts.docksOf(layout).left.group
  return group === null ? [] : (layout.groups[group]?.panels ?? [])
}

/** What the sidebar shows: its groups' shown panels, none while it is collapsed. */
const shownIn = (layout: Layout) => {
  const dock = Layouts.docksOf(layout).left
  if (dock.collapsed) return []
  return Layouts.dockGroups(layout, 'left').map(group => layout.groups[group]?.active)
}

describe('closing the panel a sidebar shows (owner round 33, r33-img1→img2)', () => {
  it('shows nothing in its place: the sidebar folds to its rail, the other views stay on it', () => {
    const shown = valid(Layouts.activatePanel(base, { panel: terminal }))
    expect(shownIn(shown)).toEqual([terminal])
    const closed = valid(Layouts.closePanel(shown, { panel: terminal }))
    expect(closed.panels[terminal]).toBeUndefined()
    expect(shownIn(closed), 'Processes took the closed Terminal’s place').toEqual([])
    expect(railOf(closed)).toEqual([workspaces, processes])
  })

  it('takes a stacked half away, its other views joining the rail behind the half that stays', () => {
    // Terminal and Processes stacked under Workspaces: closing the shown Terminal must not show Processes.
    const stacked = valid(Layouts.movePanel(base, { panel: terminal, to: { _tag: 'DockEdge', side: 'left', edge: 'bottom' } }))
    const both = valid(Layouts.movePanel(stacked, { panel: processes, to: { _tag: 'DockEdge', side: 'left', edge: 'bottom' } }))
    const shown = valid(Layouts.activatePanel(both, { panel: terminal }))
    expect(Layouts.dockGroups(shown, 'left')).toHaveLength(2)
    expect(shownIn(shown)).toEqual([workspaces, terminal])
    const closed = valid(Layouts.closePanel(shown, { panel: terminal }))
    expect(shownIn(closed)).toEqual([workspaces])
    expect(railOf(closed)).toEqual([workspaces, processes])
  })

  it('a view the sidebar does not show closes alone, and a tab strip still shows the next tab', () => {
    const shown = valid(Layouts.activatePanel(base, { panel: workspaces }))
    expect(shownIn(valid(Layouts.closePanel(shown, { panel: processes })))).toEqual([workspaces])
    const main = Layouts.groupOf(shown, thread)?.id ?? ''
    const second = open(shown, 'usage', { _tag: 'Center', group: main })
    const strip = valid(Layouts.closePanel(second, { panel: idOf(second, 'usage') }))
    expect(strip.groups[main]?.active).toBe(thread)
  })
})
