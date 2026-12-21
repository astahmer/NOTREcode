import { describe, expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import {
  Documents,
  emptyLayout,
  type Layout,
  LayoutDocument,
  layoutProblem,
  Layouts,
  type RailEdit,
  type RailEntry,
  Rails,
  ValidLayout,
} from '../src/layout/index.ts'

const valid = (layout: Layout) => {
  expect(layoutProblem(layout)).toBeUndefined()
  expect(Schema.is(ValidLayout)(layout)).toBe(true)
  return layout
}

/** A main tab p0 and a left rail of four views: p1 threads, p2 usage, p3 traces, p4 notes. */
const railed = (): Layout =>
  valid({
    ...emptyLayout,
    root: { _tag: 'Leaf', group: 'g1' },
    groups: { g1: { id: 'g1', panels: ['p0'], active: 'p0' }, g2: { id: 'g2', panels: ['p1', 'p2', 'p3', 'p4'], active: 'p1' } },
    panels: Object.fromEntries(['thread', 'threads', 'usage', 'traces', 'notes'].map((kind, index) => [`p${index}`, { id: `p${index}`, kind, params: {} }])),
    active: 'g1',
    docks: { left: { group: 'g2', collapsed: false, width: 264 }, right: { group: null, collapsed: false, width: 320 } },
    seq: 5,
  })

const edit = (layout: Layout, change: RailEdit) => valid(Rails.apply(layout, change))

/** The rail as text: `p1 [f6: p2 p3] p4`. */
const drawn = (layout: Layout, hidden: 'skip' | 'keep' = 'skip') =>
  Rails.entries(layout, { side: 'left', hidden })
    .map((entry: RailEntry) => (entry._tag === 'Panel' ? entry.panel : `[${entry.folder.id}: ${entry.folder.panels.join(' ')}]`))
    .join(' ')

const leftFolders = (layout: Layout) => Layouts.docksOf(layout).left.folders ?? []

describe('rail folders', () => {
  it('drops a view on another view to make a folder there, named after its first view until renamed', () => {
    const layout = railed()
    expect(drawn(layout)).toBe('p1 p2 p3 p4')
    const folded = valid(Layouts.movePanel(layout, { panel: 'p4', to: { _tag: 'Folder', side: 'left', onto: 'p2' } }))
    expect(drawn(folded)).toBe('p1 [f5: p2 p4] p3')
    expect(leftFolders(folded)).toEqual([{ id: 'f5', name: '', panels: ['p2', 'p4'] }])
    const renamed = edit(folded, { _tag: 'RenameFolder', folder: 'f5', name: '  Readouts ' })
    expect(leftFolders(renamed)[0]?.name).toBe('Readouts')
  })

  it('adds a view dropped on a folder or on one of its views, and ignores a drop on its own folder', () => {
    const folded = edit(railed(), { _tag: 'Fold', panel: 'p3', onto: 'p2' })
    const added = edit(folded, { _tag: 'Fold', panel: 'p1', onto: 'f5' })
    expect(drawn(added)).toBe('[f5: p2 p3 p1] p4')
    expect(Rails.apply(added, { _tag: 'Fold', panel: 'p1', onto: 'p3' })).toBe(added)
    expect(Rails.apply(added, { _tag: 'Fold', panel: 'p1', onto: 'p1' })).toBe(added)
  })

  it('takes a view out of its folder; a folder left with one view dissolves into it', () => {
    const three = edit(edit(railed(), { _tag: 'Fold', panel: 'p3', onto: 'p2' }), { _tag: 'Fold', panel: 'p4', onto: 'f5' })
    const two = edit(three, { _tag: 'RemoveFromFolder', panel: 'p3' })
    expect(drawn(two)).toBe('p1 [f5: p2 p4] p3')
    const none = edit(two, { _tag: 'RemoveFromFolder', panel: 'p2' })
    expect(drawn(none)).toBe('p1 p4 p2 p3')
    expect(Layouts.docksOf(none).left.folders).toBeUndefined()
  })

  it('a view dragged out of its folder onto the rail leaves it, even dropped where it was', () => {
    const folded = edit(railed(), { _tag: 'Fold', panel: 'p3', onto: 'p2' })
    const out = valid(Layouts.movePanel(folded, { panel: 'p3', to: { _tag: 'Dock', side: 'left', index: 3 } }))
    expect(drawn(out)).toBe('p1 p2 p3 p4')
  })

  it('a view closed or moved off the rail leaves its folder, which dissolves at one view', () => {
    const folded = edit(edit(railed(), { _tag: 'Fold', panel: 'p3', onto: 'p2' }), { _tag: 'Fold', panel: 'p4', onto: 'f5' })
    const closed = valid(Layouts.closePanel(folded, { panel: 'p4' }))
    expect(drawn(closed)).toBe('p1 [f5: p2 p3]')
    const moved = valid(Layouts.movePanel(closed, { panel: 'p3', to: { _tag: 'Root', edge: 'right' } }))
    expect(drawn(moved)).toBe('p1 p2')
    expect(leftFolders(moved)).toEqual([])
  })

  it('a main-area tab dropped on a rail view joins it in a folder on the rail', () => {
    const layout = valid(Layouts.openPanel(railed(), { kind: 'notes' }))
    const folded = valid(Layouts.movePanel(layout, { panel: 'p5', to: { _tag: 'Folder', side: 'left', onto: 'p1' } }))
    expect(drawn(folded)).toBe('[f6: p1 p5] p2 p3 p4')
  })

  it('creates an empty folder at the rail end that views are dropped into, and deletes a folder keeping its views', () => {
    const created = edit(railed(), { _tag: 'CreateFolder', side: 'left', name: 'New folder' })
    expect(drawn(created)).toBe('p1 p2 p3 p4 [f5: ]')
    const filled = edit(created, { _tag: 'Fold', panel: 'p2', onto: 'f5' })
    // The folder stays where its tile was: the view joins it at the rail's end.
    expect(drawn(filled)).toBe('p1 p3 p4 [f5: p2]')
    const deleted = edit(filled, { _tag: 'DeleteFolder', folder: 'f5' })
    expect(drawn(deleted)).toBe('p1 p3 p4 p2')
    const withViews = edit(railed(), { _tag: 'CreateFolder', side: 'left', name: 'Ops', panels: ['p4', 'p2'] })
    expect(drawn(withViews)).toBe('p1 [f5: p4 p2] p3')
  })

  it('reorders views and folders, hides and shows a view, and resets the rail', () => {
    const folded = edit(railed(), { _tag: 'Fold', panel: 'p3', onto: 'p2' })
    const moved = edit(folded, { _tag: 'Reorder', item: 'f5', index: 0 })
    expect(drawn(moved)).toBe('[f5: p2 p3] p1 p4')
    const last = edit(moved, { _tag: 'Reorder', item: 'p1', index: 9 })
    expect(drawn(last)).toBe('[f5: p2 p3] p4 p1')
    const hidden = edit(last, { _tag: 'SetHidden', panel: 'p4', hidden: true })
    expect(drawn(hidden)).toBe('[f5: p2 p3] p1')
    expect(drawn(hidden, 'keep')).toBe('[f5: p2 p3] p4 p1')
    expect(Rails.apply(hidden, { _tag: 'SetHidden', panel: 'p4', hidden: true })).toBe(hidden)
    const reset = edit(hidden, { _tag: 'Reset', side: 'left' })
    expect(drawn(reset)).toBe('p2 p3 p4 p1')
    expect(Layouts.docksOf(reset).left).toEqual({ group: Layouts.docksOf(railed()).left.group, collapsed: false, width: 264 })
  })

  it('refuses a rail naming views off its rail or a view in two folders', () => {
    const layout = edit(railed(), { _tag: 'Fold', panel: 'p3', onto: 'p2' })
    const left = Layouts.docksOf(layout).left
    const broken = (change: Partial<typeof left>) => layoutProblem({ ...layout, docks: { ...Layouts.docksOf(layout), left: { ...left, ...change } } })
    expect(broken({ folders: [{ id: 'f5', name: '', panels: ['p0'] }] })).toMatch(/not on its rail/)
    expect(broken({ folders: [...(left.folders ?? []), { id: 'f6', name: '', panels: ['p2'] }] })).toMatch(/two folders/)
    expect(broken({ hidden: ['p0'] })).toMatch(/not on its rail/)
  })

  it('keeps folders and hidden views through a saved document', () => {
    const layout = edit(edit(railed(), { _tag: 'Fold', panel: 'p3', onto: 'p2' }), { _tag: 'SetHidden', panel: 'p4', hidden: true })
    const document = { version: 2 as const, layout, states: {} }
    const encoded = JSON.parse(JSON.stringify(Schema.encodeSync(LayoutDocument)(document)))
    const decoded = Effect.runSync(Documents.decodeDocument(encoded))
    expect(decoded.layout).toEqual(layout)
    expect(drawn(decoded.layout)).toBe('p1 [f5: p2 p3]')
  })
})
