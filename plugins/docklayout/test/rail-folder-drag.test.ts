// @vitest-environment happy-dom
import { describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { emptyLayout, type Layout, layoutProblem, Layouts, Rails } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, type LayoutModel } from '../src/ui/model.ts'
import { makeLayoutPart } from '../src/ui/update.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * Reordering inside an open folder (owner round 31, r31-img5; iOS's open folder, Arc's sidebar folders): a view dragged
 * inside the folder's popover keeps the popover open and lands at the place it is dropped among the folder's views; dragged
 * out of it, the popover makes way so the rail takes the drop. `page.rail.folder.add` with an `index` is the same edit.
 */
const folded = () => {
  const main = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'main' } })
  const railed = ['t1', 't2', 't3'].reduce(
    (current: Layout, threadId, index) => Layouts.openPanel(current, { kind: 'thread', params: { threadId }, to: { _tag: 'Dock', side: 'left', index } }),
    main,
  )
  const panelOf = (thread: string) => Object.values(railed.panels).find(panel => panel.params['threadId'] === thread)?.id ?? ''
  const folder = `f${railed.seq}`
  const layout = Rails.apply(Rails.apply(railed, { _tag: 'Fold', panel: panelOf('t2'), onto: panelOf('t1') }), {
    _tag: 'Fold',
    panel: panelOf('t3'),
    onto: folder,
  })
  return { layout, folder, panelOf }
}

const membersOf = (layout: Layout, folder: string) => Layouts.docksOf(layout).left.folders?.find(each => each.id === folder)?.panels ?? []

describe('reordering inside a rail folder', () => {
  it('Fold with an index moves a member to that place among the folder’s views', () => {
    const { layout, folder, panelOf } = folded()
    expect(membersOf(layout, folder)).toEqual([panelOf('t1'), panelOf('t2'), panelOf('t3')])
    const moved = Rails.apply(layout, { _tag: 'Fold', panel: panelOf('t3'), onto: folder, index: 0 })
    expect(layoutProblem(moved)).toBeUndefined()
    expect(membersOf(moved, folder)).toEqual([panelOf('t3'), panelOf('t1'), panelOf('t2')])
  })

  it('keeps the popover open while the drag stays inside it, and drops at the place', async () => {
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
    const { layout, folder, panelOf } = folded()
    let model: LayoutModel = { ...part.layoutInit().model, restored: true, layout }
    const send = (message: LayoutMessage) => {
      model = part.layoutUpdate(model, message).model
      return model
    }
    send(LayoutMessage.ToggledMenu({ menu: `folder:${folder}` }))
    send(LayoutMessage.PressedTab({ panel: panelOf('t1'), x: 100, y: 100, button: 0 }))
    const inside = { _tag: 'Folder' as const, side: 'left' as const, onto: folder, index: 3 }
    send(LayoutMessage.PointerMoved({ x: 200, y: 110, target: inside, extent: 0, width: 1000, height: 800 }))
    expect(model.gesture.value).toBe('dragging')
    expect(model.menu, 'the popover stays open').toBe(`folder:${folder}`)
    send(LayoutMessage.PointerReleased())
    expect(membersOf(model.layout, folder)).toEqual([panelOf('t2'), panelOf('t3'), panelOf('t1')])
    // The browser's click after the release lands on the moved view, now under the pointer: it is not a click on it.
    send(LayoutMessage.ClickedRail({ panel: panelOf('t1') }))
    expect(model.menu).toBe(`folder:${folder}`)

    send(LayoutMessage.PressedTab({ panel: panelOf('t2'), x: 100, y: 100, button: 0 }))
    send(LayoutMessage.PointerMoved({ x: 30, y: 400, target: { _tag: 'Dock', side: 'left', index: 0 }, extent: 0, width: 1000, height: 800 }))
    expect(model.menu, 'out of the popover, the rail takes the drop').toBeNull()
  })
})
