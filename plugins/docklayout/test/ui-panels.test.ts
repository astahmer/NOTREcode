// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, type Layout, layoutProblem, type LayoutDocument, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry, slotItemKey } from '../src/ui/body.ts'
import { LayoutMessage, type LayoutModel } from '../src/ui/model.ts'
import { LayoutMenus, RailPopoversChunk } from '../src/ui/view.ts'
import { ApplyPreset, FocusSelector, type LayoutStep, LoadLayout, LoadPresets, makeLayoutPart, SaveLayout, SavePreset } from '../src/ui/update.ts'
import { appeared, emptyDocument, instanceBody, labelBody, layoutHost, mounted, registerDemoKinds } from './ui-host.ts'

/**
 * `panels.test.ts` on the Effect UI layout part (`src/ui/`): the same Messages through `layoutUpdate`, the same
 * assertions. A body keeps its own state, so the cases about the layout holding a body's State read it from the
 * drawn body instead (the last describe).
 */

const setup = async (defaultDocument: () => LayoutDocument = emptyDocument) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  registry.registerSlotItem({ slot: 'statusbar.items', id: 'panels', body: () => Promise.resolve(labelBody('status')) })
  await Promise.all([registry.load('notes'), registry.load('counter')])
  const part = makeLayoutPart({ registry, defaultDocument })
  let model: LayoutModel = { ...part.layoutInit().model, restored: true }
  const names: Array<string> = []
  const issued: Array<LayoutStep['commands'][number]> = []
  const send = (message: LayoutMessage) => {
    const result = part.layoutUpdate(model, message)
    model = result.model
    for (const command of result.commands) {
      if ('name' in command) names.push(command.name)
      issued.push(command)
    }
    expect(layoutProblem(model.layout)).toBeUndefined()
    return model
  }
  return { registry, part, send, current: () => model, commands: () => names, issued: () => issued }
}

describe('layout update', () => {
  it('keeps two instances of one kind apart, and saves the layout without body states', async () => {
    const { send, current, issued } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'a' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'b' } }))
    expect(Object.values(current().layout.panels).map(panel => [panel.id, panel.kind, panel.params])).toEqual([
      ['p0', 'notes', { topic: 'a' }],
      ['p2', 'notes', { topic: 'b' }],
    ])
    send(LayoutMessage.SaveDue({ revision: current().revision }))
    const save = issued().find(command => 'name' in command && command.name === SaveLayout.key)
    expect(save).toMatchObject({ args: { document: { states: {} } } })
    send(LayoutMessage.ClosedTab({ panel: 'p0' }))
    expect(Object.keys(current().layout.panels)).toEqual(['p2'])
  })

  it('ignores a body event that asks for nothing, and opens the panel a body asks for', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    const before = current()
    send(LayoutMessage.BodyEmitted({ instance: 'p0', body: 'notes', event: { _tag: 'Edited', text: 3 } }))
    expect(current()).toBe(before)
    send(LayoutMessage.BodyEmitted({ instance: 'p0', body: 'notes', event: { _tag: 'OpenPanel', kind: 'thread', params: { threadId: 't9' } } }))
    expect(Object.values(current().layout.panels).map(panel => panel.params)).toEqual([{}, { threadId: 't9' }])
  })

  it('opens the panel a body asks for in its own place, and the body closes (a new tab launcher)', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'kept' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    const group = current().layout.active
    const launcher = Object.values(current().layout.panels).find(panel => Object.keys(panel.params).length === 0)?.id ?? ''
    send(
      LayoutMessage.BodyEmitted({ instance: launcher, body: 'notes', event: { _tag: 'OpenPanel', kind: 'thread', params: { threadId: 't9' }, replace: true } }),
    )
    const panels = Object.values(current().layout.panels)
    expect(panels.map(panel => panel.params)).toEqual([{ topic: 'kept' }, { threadId: 't9' }])
    const opened = panels.find(panel => panel.params['threadId'] === 't9')
    expect(opened === undefined ? undefined : Layouts.groupOf(current().layout, opened.id)?.id, 'the group the launcher was in').toBe(group)
  })

  it('opens the panel a body asks for beside it in a split, and in place on a phone', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    const group = current().layout.active
    send(LayoutMessage.BodyEmitted({ instance: 'p0', body: 'notes', event: { _tag: 'OpenPanel', kind: 'thread', params: { threadId: 't9' }, beside: true } }))
    const opened = Object.values(current().layout.panels).find(panel => panel.params['threadId'] === 't9')
    const into = opened === undefined ? undefined : Layouts.groupOf(current().layout, opened.id)
    expect(into?.id, 'a group of its own, not a tab of the one it was pressed in').not.toBe(group)
    expect(Object.keys(current().layout.groups)).toHaveLength(2)

    const phone = await setup()
    phone.send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    phone.send(LayoutMessage.ChangedViewport({ phone: true }))
    phone.send(
      LayoutMessage.BodyEmitted({ instance: 'p0', body: 'notes', event: { _tag: 'OpenPanel', kind: 'thread', params: { threadId: 't9' }, beside: true } }),
    )
    expect(Object.keys(phone.current().layout.groups)).toHaveLength(1)
  })

  it('lets a body name its own tab: the title is kept and saved with the layout, and an empty one gives the kind its own back', async () => {
    const { send, current, issued } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    const named = (title: string) => LayoutMessage.BodyEmitted({ instance: 'p0', body: 'notes', event: { _tag: 'TitleChanged', title } })
    send(named('Jujutsu'))
    expect(current().layout.panels.p0?.title).toBe('Jujutsu')
    const before = current()
    send(named('Jujutsu'))
    expect(current(), 'the same title changes nothing').toBe(before)
    send(LayoutMessage.SaveDue({ revision: current().revision }))
    const save = issued().find(command => 'name' in command && command.name === SaveLayout.key)
    expect(save).toMatchObject({ args: { document: { layout: { panels: { p0: { title: 'Jujutsu' } } } } } })
    send(named(''))
    expect(current().layout.panels.p0?.title).toBeUndefined()
    // A panel that closed meanwhile has nothing to rename.
    send(LayoutMessage.BodyEmitted({ instance: 'p9', body: 'notes', event: { _tag: 'TitleChanged', title: 'Git' } }))
    expect(current().layout.panels.p9).toBeUndefined()
  })

  it('lets a body change its own params: merged over the ones it has and saved with the layout', async () => {
    const { send, current, issued } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'a', url: 'http://localhost:1' } }))
    const changed = (params: Record<string, string | ReadonlyArray<string>>) =>
      LayoutMessage.BodyEmitted({ instance: 'p0', body: 'notes', event: { _tag: 'ParamsChanged', params } })
    send(changed({ url: 'http://localhost:2', back: ['http://localhost:1'] }))
    expect(current().layout.panels.p0?.params).toEqual({ topic: 'a', url: 'http://localhost:2', back: ['http://localhost:1'] })
    const before = current()
    send(changed({ url: 'http://localhost:2' }))
    expect(current(), 'the same params change nothing').toBe(before)
    send(LayoutMessage.SaveDue({ revision: current().revision }))
    const save = issued().find(command => 'name' in command && command.name === SaveLayout.key)
    expect(save).toMatchObject({ args: { document: { layout: { panels: { p0: { params: { url: 'http://localhost:2' } } } } } } })
    send(LayoutMessage.BodyEmitted({ instance: 'p9', body: 'notes', event: { _tag: 'ParamsChanged', params: { url: 'x' } } }))
    expect(current().layout.panels.p9, 'a panel that closed meanwhile has nothing to change').toBeUndefined()
  })

  it('gives an open panel of a retargeting kind the opener params and counts the reopen, so its body mounts again', async () => {
    const { registry, send, current } = await setup()
    registry.registerKind({ id: 'browser', title: 'Browser', params: ['threadId'], retargets: true })
    send(LayoutMessage.OpenedPanel({ kind: 'browser', params: { threadId: 't1', url: 'http://localhost:1', width: 'phone' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'browser', params: { threadId: 't1', url: 'http://localhost:2' } }))
    const browsers = Object.values(current().layout.panels).filter(panel => panel.kind === 'browser')
    expect(browsers.map(panel => panel.params)).toEqual([{ threadId: 't1', url: 'http://localhost:2', width: 'phone', reopened: 1 }])
    expect(current().layout.groups[current().layout.active ?? '']?.active, 'the retargeted panel is shown').toBe(browsers[0]?.id)
    send(LayoutMessage.OpenedPanel({ kind: 'browser', params: { threadId: 't1' } }))
    expect(current().layout.panels[browsers[0]?.id ?? '']?.params, 'a reopen with nothing new still mounts it again (a reload)').toEqual({
      threadId: 't1',
      url: 'http://localhost:2',
      width: 'phone',
      reopened: 2,
    })
    registry.registerKind({ id: 'plain', title: 'Plain', params: ['threadId'] })
    send(LayoutMessage.OpenedPanel({ kind: 'plain', params: { threadId: 't1', topic: 'a' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'plain', params: { threadId: 't1', topic: 'b' } }))
    expect(
      Object.values(current().layout.panels)
        .filter(panel => panel.kind === 'plain')
        .map(panel => panel.params),
      'a kind that does not declare it takes the new params as they are: no merge, no reopen count',
    ).toEqual([{ threadId: 't1', topic: 'b' }])
  })

  it('reopens a named explorer in its dock even without an instance key', async () => {
    const { registry, send, current } = await setup()
    registry.registerKind({ id: 'files', title: 'Files', params: ['threadId', 'path'], instanceKey: 'path' })
    const params = { threadId: 't1' }
    send(LayoutMessage.OpenedPanel({ kind: 'files', params, to: { _tag: 'Dock', side: 'right', index: 0 } }))
    send(LayoutMessage.PinnedTab({ panel: 'p0', pinned: true }))
    for (let i = 0; i < 2; i++) send(LayoutMessage.OpenedPanel({ kind: 'files', panel: 'p0', params: { ...params, goto: 'file' } }))
    expect(Object.keys(current().layout.panels)).toEqual(['p0'])
    expect(current().layout.panels.p0?.params).toEqual({ ...params, goto: 'file' })
  })

  it('keys a kind that declares params by its first param, or the param its instanceKey names', async () => {
    const { registry, send, current } = await setup()
    registry.registerKind({ id: 'per-thread', title: 'Per thread', params: ['threadId'] })
    registry.registerKind({ id: 'per-draft', title: 'Draft', params: ['threadId', 'draftId'], instanceKey: 'draftId' })
    send(LayoutMessage.OpenedPanel({ kind: 'per-thread', params: { threadId: 't1' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'per-thread', params: { threadId: 't2' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'per-thread', params: { threadId: 't1' } }))
    expect(Object.values(current().layout.panels).map(panel => panel.params)).toEqual([{ threadId: 't1' }, { threadId: 't2' }])
    expect(current().layout.groups.g1?.active, 'the open instance is focused').toBe('p0')
    send(LayoutMessage.OpenedPanel({ kind: 'per-draft', params: { threadId: 't1', draftId: 'd1' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'per-draft', params: { threadId: 't2', draftId: 'd1' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'per-draft', params: { threadId: 't1' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'per-draft', params: { threadId: 't1' } }))
    expect(
      Object.values(current().layout.panels).filter(panel => panel.kind === 'per-draft').length,
      'one panel per draft id; a panel without one is always new',
    ).toBe(3)
  })

  it('focuses the open instance for a single-instance kind or the same instance key', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'counter', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't1' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't2' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'counter', params: {} }))
    expect(current().layout.groups.g1?.active).toBe('p0')
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't1' } }))
    expect(Object.values(current().layout.panels).map(panel => panel.kind)).toEqual(['counter', 'thread', 'thread'])
    expect(current().layout.groups.g1?.active).toBe('p2')
  })

  it('goes to the params an open of a single-instance kind names, and keeps them on an open with none', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'counter', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'counter', params: { item: 'b1' } }))
    expect(Object.values(current().layout.panels).map(panel => [panel.kind, panel.params])).toEqual([
      ['counter', { item: 'b1' }],
      ['notes', {}],
    ])
    expect(current().layout.groups.g1?.active, 'the open instance is shown, not duplicated').toBe('p0')
    send(LayoutMessage.OpenedPanel({ kind: 'counter', params: {} }))
    expect(current().layout.panels.p0?.params, 'an open with no params only shows it').toEqual({ item: 'b1' })
  })

  it('shows another instance in the focused panel on replace, and opens a tab when the focused panel is another kind', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't1' }, title: 'One' }))
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't2' }, title: 'Two', replace: true }))
    expect(Object.values(current().layout.panels).map(panel => [panel.id, panel.params, panel.title])).toEqual([['p0', { threadId: 't2' }, 'Two']])
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't3' }, replace: true }))
    expect(current().layout.panels.p0?.title, 'a retarget without a title drops the old one').toBeUndefined()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't4' }, replace: true }))
    expect(Object.keys(current().layout.panels)).toEqual(['p0', 'p2', 'p3'])
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't3' }, replace: true }))
    expect(current().layout.groups.g1?.active, 'an open instance is focused, not duplicated').toBe('p0')
  })

  it('opens through the helpers the shell calls', async () => {
    const { part, current } = await setup()
    const opened = part.helpers.open(current(), { kind: 'notes', params: {} }).model
    expect(Object.keys(opened.layout.panels)).toEqual(['p0'])
    expect(part.helpers.reset(opened).model.layout).toEqual(emptyLayout)
    expect(part.helpers.apply(opened, emptyDocument()).model.layout.panels).toEqual({})
  })

  it('closes a second instance of a single-instance kind or key in a restored or applied document', async () => {
    const leaf = (group: string) => ({ size: 0.25, node: { _tag: 'Leaf' as const, group } })
    const layout: Layout = {
      ...emptyLayout,
      root: { _tag: 'Branch' as const, orientation: 'row' as const, children: ['g1', 'g2', 'g3', 'g4'].map(leaf) },
      groups: {
        g1: { id: 'g1', panels: ['p1'], active: 'p1' },
        g2: { id: 'g2', panels: ['p2', 'p5'], active: 'p2' },
        g3: { id: 'g3', panels: ['p3'], active: 'p3' },
        g4: { id: 'g4', panels: ['p4'], active: 'p4' },
      },
      panels: {
        p1: { id: 'p1', kind: 'counter', params: {} },
        p2: { id: 'p2', kind: 'counter', params: {} },
        p3: { id: 'p3', kind: 'thread', params: { threadId: 't1' } },
        p4: { id: 'p4', kind: 'thread', params: { threadId: 't1' } },
        p5: { id: 'p5', kind: 'notes', params: {} },
      },
      active: 'g1',
      seq: 6,
    }
    const document: LayoutDocument = { version: documentVersion, layout, states: {} }
    const { send, current } = await setup()
    send(LayoutMessage.Restored({ document, notice: '' }))
    expect(Object.keys(current().layout.panels).sort()).toEqual(['p1', 'p3', 'p5'])
    send(LayoutMessage.AppliedDocument({ document }))
    expect(Object.keys(current().layout.panels).sort()).toEqual(['p1', 'p3', 'p5'])
  })

  it('drags a tab past the threshold onto a group edge, and a click never moves it', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    const target = { _tag: 'Edge', group: 'g1', edge: 'right' } as const
    send(LayoutMessage.PressedTab({ panel: 'p0', x: 10, y: 10, button: 0 }))
    send(LayoutMessage.PointerMoved({ x: 12, y: 11, target, extent: 0, width: 800, height: 600 }))
    expect(current().gesture.value).toBe('pressed')
    send(LayoutMessage.PointerReleased())
    expect(current().layout.root).toEqual({ _tag: 'Leaf', group: 'g1' })
    send(LayoutMessage.PressedTab({ panel: 'p0', x: 10, y: 10, button: 0 }))
    send(LayoutMessage.PointerMoved({ x: 400, y: 300, target, extent: 0, width: 800, height: 600 }))
    expect(current().gesture).toMatchObject({ value: 'dragging', context: { panel: 'p0', target } })
    send(LayoutMessage.PointerReleased())
    expect(current().gesture.value).toBe('idle')
    expect(current().layout.root).toMatchObject({ _tag: 'Branch', orientation: 'row' })
    expect(current().layout.groups.g3?.panels).toEqual(['p0'])
  })

  it('drags a panel in from outside onto a group edge: a split opens it there, and a press without a drag opens nothing', async () => {
    const { part, send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    const source = { kind: 'thread', params: { threadId: 't7' }, title: 'Seven' }
    const target = { _tag: 'Edge', group: 'g1', edge: 'right' } as const
    send(LayoutMessage.PressedSource({ source, x: 10, y: 10 }))
    send(LayoutMessage.PointerMoved({ x: 12, y: 11, target, extent: 0, width: 800, height: 600 }))
    send(LayoutMessage.PointerReleased())
    expect(Object.keys(current().layout.panels), 'a click is not a drop').toEqual(['p0'])
    send(LayoutMessage.PressedSource({ source, x: 10, y: 10 }))
    send(LayoutMessage.PointerMoved({ x: 400, y: 300, target, extent: 0, width: 800, height: 600 }))
    expect(current().gesture).toMatchObject({ value: 'dragging', context: { panel: null, source, target } })
    expect(part.helpers.droppedSource(current(), LayoutMessage.PointerReleased())).toEqual({ source, to: target })
    expect(part.helpers.droppedSource(current(), LayoutMessage.GestureCancelled())).toBeUndefined()
    send(LayoutMessage.PointerReleased())
    expect(current().gesture.value).toBe('idle')
    expect(current().layout.root).toEqual({
      _tag: 'Branch',
      orientation: 'row',
      children: [
        { size: 0.5, node: { _tag: 'Leaf', group: 'g1' } },
        { size: 0.5, node: { _tag: 'Leaf', group: 'g3' } },
      ],
    })
    expect(current().layout.groups.g3).toEqual({ id: 'g3', panels: ['p2'], active: 'p2' })
    expect(current().layout.panels.p2).toEqual({ id: 'p2', kind: 'thread', params: { threadId: 't7' }, title: 'Seven' })
    expect(current().layout.active).toBe('g3')
  })

  it('moves the open instance of a dragged-in panel to the drop instead of opening a second one', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't1' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.PressedSource({ source: { kind: 'thread', params: { threadId: 't1' } }, x: 0, y: 0 }))
    send(LayoutMessage.PointerMoved({ x: 0, y: 300, target: { _tag: 'Edge', group: 'g1', edge: 'bottom' }, extent: 0, width: 800, height: 600 }))
    send(LayoutMessage.PointerReleased())
    expect(Object.keys(current().layout.panels)).toEqual(['p0', 'p2'])
    expect(current().layout.root).toMatchObject({ _tag: 'Branch', orientation: 'column' })
    expect(current().layout.groups.g1?.panels).toEqual(['p2'])
    expect(Layouts.activePanel(current().layout)?.id).toBe('p0')
  })

  it('offers no drag from outside on a phone, and Escape cancels one', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    const source = { kind: 'thread', params: { threadId: 't1' } }
    send(LayoutMessage.PressedSource({ source, x: 0, y: 0 }))
    send(LayoutMessage.PointerMoved({ x: 100, y: 0, target: { _tag: 'Root', edge: 'left' }, extent: 0, width: 800, height: 600 }))
    const layout = current().layout
    send(LayoutMessage.GestureCancelled())
    send(LayoutMessage.PointerReleased())
    expect(current().layout).toBe(layout)
    send(LayoutMessage.ChangedViewport({ phone: true }))
    send(LayoutMessage.PressedSource({ source, x: 0, y: 0 }))
    expect(current().gesture.value).toBe('idle')
  })

  it('cancels a drag with Escape and ignores a secondary button', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.PressedTab({ panel: 'p0', x: 0, y: 0, button: 2 }))
    expect(current().gesture.value).toBe('idle')
    send(LayoutMessage.PressedTab({ panel: 'p0', x: 0, y: 0, button: 0 }))
    send(LayoutMessage.PointerMoved({ x: 100, y: 0, target: { _tag: 'Root', edge: 'left' }, extent: 0, width: 800, height: 600 }))
    const layout = current().layout
    send(LayoutMessage.GestureCancelled())
    send(LayoutMessage.PointerReleased())
    expect(current().layout).toBe(layout)
  })

  it('resizes from the press position against the branch extent, and Escape restores the sizes', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {}, to: { _tag: 'Root', edge: 'bottom' } }))
    const sizes = () => {
      const root = current().layout.root
      return root?._tag === 'Branch' ? root.children.map(child => Number(child.size.toFixed(3))) : []
    }
    send(LayoutMessage.PressedSplitter({ path: [], index: 0, x: 0, y: 500 }))
    send(LayoutMessage.PointerMoved({ x: 0, y: 700, target: null, extent: 1000, width: 1000, height: 1000 }))
    expect(sizes()).toEqual([0.7, 0.3])
    const revision = current().revision
    send(LayoutMessage.PointerReleased())
    expect(current().revision).toBe(revision + 1)
    send(LayoutMessage.PressedSplitter({ path: [], index: 0, x: 0, y: 500 }))
    send(LayoutMessage.PointerMoved({ x: 0, y: 5000, target: null, extent: 1000, width: 1000, height: 1000 }))
    expect(sizes()).toEqual([0.95, 0.05])
    send(LayoutMessage.GestureCancelled())
    expect(sizes()).toEqual([0.7, 0.3])
    send(LayoutMessage.NudgedSplitter({ path: [], index: 0, delta: -0.2 }))
    expect(sizes()).toEqual([0.5, 0.5])
  })

  it('moves a tab to the bottom panel, resizes it from its top edge, collapses it and shows it again', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'counter', params: {}, to: { _tag: 'Root', edge: 'right' } }))
    const counterGroup = current().layout.active ?? ''
    send(LayoutMessage.ChoseGroupAction({ group: counterGroup, action: 'toBottom' }))
    const bottom = () => Layouts.bottomOf(current().layout)
    expect(bottom().group).not.toBeNull()
    expect(Layouts.mainGroups(current().layout)).toHaveLength(1)
    send(LayoutMessage.PressedBottomSplitter({ x: 0, y: 600 }))
    send(LayoutMessage.PointerMoved({ x: 0, y: 500, target: null, extent: 0, width: 1000, height: 1000 }))
    expect(bottom().height).toBe(380)
    send(LayoutMessage.GestureCancelled())
    expect(bottom().height).toBe(280)
    send(LayoutMessage.ResizedBottom({ height: 296 }))
    expect(bottom().height).toBe(296)
    send(LayoutMessage.ToggledBottom())
    expect(bottom().collapsed).toBe(true)
    send(LayoutMessage.Pressed({ command: 'toggleBottom' }))
    expect(bottom().collapsed).toBe(false)
  })

  it('draws the bottom panel under the stage with its strip, its resize edge, Maximize and Hide', () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const registry = createRegistry<IslandParams>()
          registerDemoKinds(registry)
          const withNotes = Layouts.openPanel(emptyLayout, { kind: 'notes' })
          const layout = Layouts.openPanel(withNotes, { kind: 'counter', to: { _tag: 'Bottom', index: 0 } })
          const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
          const bottom = yield* appeared(element, '[data-wb-center] > [data-wb-bottom]')
          assert.instanceOf(bottom, HTMLElement)
          expect(bottom.style.height).toBe('280px')
          expect(bottom.previousElementSibling?.querySelector('[data-wb-tab="p0"]')).not.toBeNull()
          expect(bottom.querySelector('[data-wb-tab="p2"]')).not.toBeNull()
          expect(bottom.querySelector('[data-wb-bottom-splitter]')?.getAttribute('aria-label')).toBe('Resize the bottom panel')
          expect(bottom.querySelector('[data-wb-bottom-hide]')?.getAttribute('aria-label')).toBe('Hide the bottom panel')
        }),
      ),
    ))

  it('restores a saved document', async () => {
    const layout = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'counter' }), { kind: 'notes', to: { _tag: 'Root', edge: 'right' } })
    const { send, current } = await setup()
    send(LayoutMessage.Restored({ document: { version: documentVersion, layout, states: { p0: { count: 5 } } }, notice: '' }))
    expect(current().layout).toEqual(layout)
  })

  it('keeps a change made before the saved layout arrived', async () => {
    const { current } = await setup()
    const fresh = { ...current(), restored: false }
    const part = makeLayoutPart({ registry: createRegistry(), defaultDocument: emptyDocument })
    const changed = part.layoutUpdate(fresh, LayoutMessage.OpenedPanel({ kind: 'notes', params: {} })).model
    const restored = part.layoutUpdate(changed, LayoutMessage.Restored({ document: emptyDocument(), notice: '' })).model
    expect(Object.keys(restored.layout.panels)).toEqual(['p0'])
    expect(restored.restored).toBe(true)
  })

  it('saves only the latest revision, after the layout was read', async () => {
    const { send, current, commands } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.SaveDue({ revision: 0 }))
    expect(commands()).not.toContain(SaveLayout.key)
    send(LayoutMessage.SaveDue({ revision: current().revision }))
    expect(commands()).toContain(SaveLayout.key)
    send(LayoutMessage.Saved({ revision: current().revision }))
    expect(current().saved).toBe(current().revision)
  })

  it('runs keyboard commands and group actions', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.Pressed({ command: 'splitRight' }))
    expect(current().layout.active).toBe('g3')
    send(LayoutMessage.Pressed({ command: 'focusNext' }))
    expect(current().layout.active).toBe('g1')
    send(LayoutMessage.Pressed({ command: 'maximize' }))
    expect(current().layout.maximized).toBe('g1')
    send(LayoutMessage.ChoseGroupAction({ group: 'g3', action: 'float' }))
    expect(current().layout.floating.map(entry => entry.group)).toEqual(['g3'])
    send(LayoutMessage.Pressed({ command: 'float' }))
    expect(current().layout.floating).toEqual([])
    send(LayoutMessage.Pressed({ command: 'closeTab' }))
    expect(Object.keys(current().layout.panels)).toEqual(['p0'])
    send(LayoutMessage.ResetLayout())
    expect(current().layout).toEqual(emptyLayout)
  })

  it('moves a floating group by the pointer, clamped inside the layout', async () => {
    const { send, current } = await setup()
    const layout = Layouts.movePanel(Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'notes' }), { kind: 'notes' }), {
      panel: 'p2',
      to: { _tag: 'Float', rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 } },
    })
    send(LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
    send(LayoutMessage.PressedFloating({ group: 'g3', x: 100, y: 100 }))
    send(LayoutMessage.PointerMoved({ x: 300, y: 2000, target: null, extent: 0, width: 1000, height: 1000 }))
    expect(current().layout.floating[0]?.rect).toEqual({ x: 0.30000000000000004, y: 0.6, width: 0.4, height: 0.4 })
  })

  /** Opens three Notes tabs in one group and shows A, then C: closing C goes back where the user was. */
  const closeBack = async (phone: boolean) => {
    const { send, current } = await setup()
    send(LayoutMessage.ChangedViewport({ phone }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'a' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'b' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'c' } }))
    const [a, b, c] = Object.keys(current().layout.panels)
    expect(current().layout.groups.g1?.panels).toEqual([a, b, c])
    send(LayoutMessage.ActivatedTab({ panel: a ?? '' }))
    send(LayoutMessage.ActivatedTab({ panel: c ?? '' }))
    send(LayoutMessage.ClosedTab({ panel: c ?? '' }))
    return { shown: Layouts.activePanel(current().layout)?.id, a, b }
  }

  it('goes back to the panel shown before on a phone, and to the group neighbour on a desktop', async () => {
    const onPhone = await closeBack(true)
    expect(onPhone.shown, 'a phone goes back to the panel shown before C').toBe(onPhone.a)
    const onDesktop = await closeBack(false)
    expect(onDesktop.shown, "a desktop close picks the closed tab's neighbour").toBe(onDesktop.b)
  })

  it('closes every panel of a phone, down to an empty layout', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.ChangedViewport({ phone: true }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    for (const panel of Object.keys(current().layout.panels)) send(LayoutMessage.ClosedTab({ panel }))
    expect(current().layout.root).toBeNull()
    expect(Object.keys(current().layout.panels)).toEqual([])
  })

  it('shows one panel alone in zen mode, holds the layout while it shows, and restores it on leaving', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.Pressed({ command: 'splitRight' }))
    const before = current().layout
    send(LayoutMessage.Pressed({ command: 'zen' }))
    expect(current().zen, 'the focused panel').toBe(Layouts.activePanel(before)?.id)
    send(LayoutMessage.Pressed({ command: 'splitDown' }))
    send(LayoutMessage.Pressed({ command: 'closeTab' }))
    expect(current().layout, 'layout commands wait until zen is left').toBe(before)
    send(LayoutMessage.Pressed({ command: 'zen' }))
    expect(current().zen).toBeNull()
    expect(current().layout).toBe(before)
  })

  it('keeps zen entered before the saved layout arrived while the restored layout still has its panel', async () => {
    const defaultDocument = (): LayoutDocument => ({ version: documentVersion, layout: Layouts.openPanel(emptyLayout, { kind: 'notes' }), states: {} })
    const { part } = await setup(defaultDocument)
    const fresh = part.layoutInit().model
    const zen = part.layoutUpdate(fresh, LayoutMessage.Pressed({ command: 'zen' })).model
    expect(zen.zen, 'the default panel').toBe('p0')
    expect(part.layoutUpdate(zen, LayoutMessage.Restored({ document: null, notice: '' })).model.zen, 'the same panel came back').toBe('p0')
    const elsewhere = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'counter' }), { kind: 'notes' })
    const without: LayoutDocument = { version: documentVersion, layout: Layouts.closePanel(elsewhere, { panel: 'p0' }), states: {} }
    expect(part.layoutUpdate(zen, LayoutMessage.Restored({ document: without, notice: '' })).model.zen, 'its panel is gone').toBeNull()
  })

  it('leaves zen when its panel closes or another panel shows, and opens it on a chosen group', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.Pressed({ command: 'splitRight' }))
    const first = Layouts.activePanel(current().layout)?.id ?? ''
    send(LayoutMessage.Pressed({ command: 'zen' }))
    expect(current().zen).toBe(first)
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    expect(current().zen, 'another panel shown leaves zen').toBeNull()
    send(LayoutMessage.Pressed({ command: 'zen' }))
    send(LayoutMessage.ClosedTab({ panel: current().zen ?? '' }))
    expect(current().zen, 'closing the shown panel leaves zen').toBeNull()
    send(LayoutMessage.ChoseGroupAction({ group: 'g1', action: 'zen' }))
    expect(current().zen).toBe(current().layout.groups.g1?.active)
  })
})

describe('docks', () => {
  /** Notes in the left dock, a thread in the tree, the thread's group focused. */
  const docked = async () => {
    const harness = await setup()
    harness.send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } }))
    harness.send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't1' }, to: { _tag: 'Root', edge: 'right' } }))
    return harness
  }

  it('collapses the dock when its shown rail item is clicked, and a press on a rail item never activates it', async () => {
    const { send, current } = await docked()
    send(LayoutMessage.OpenedPanel({ kind: 'counter', params: {}, to: { _tag: 'Dock', side: 'left', index: 1 } }))
    expect(current().layout.groups.g1?.active).toBe('p4')
    send(LayoutMessage.PressedTab({ panel: 'p0', x: 10, y: 10, button: 0 }))
    send(LayoutMessage.PointerReleased())
    expect(current().layout.groups.g1?.active, 'the press leaves the shown item alone').toBe('p4')
    send(LayoutMessage.ClickedRail({ panel: 'p0' }))
    expect(current().layout.groups.g1?.active).toBe('p0')
    expect(Layouts.docksOf(current().layout).left.collapsed).toBe(false)
    send(LayoutMessage.ClickedRail({ panel: 'p0' }))
    expect(Layouts.docksOf(current().layout).left.collapsed).toBe(true)
    send(LayoutMessage.ClickedRail({ panel: 'p4' }))
    expect(Layouts.docksOf(current().layout).left.collapsed, 'another item opens it again').toBe(false)
    send(LayoutMessage.Pressed({ command: 'toggleLeft' }))
    expect(Layouts.docksOf(current().layout).left.collapsed).toBe(true)
  })

  it('drags a thread tab onto the rail and back into the tree', async () => {
    const { send, current } = await docked()
    send(LayoutMessage.PressedTab({ panel: 'p2', x: 300, y: 10, button: 0 }))
    send(LayoutMessage.PointerMoved({ x: 20, y: 80, target: { _tag: 'Dock', side: 'left', index: 1 }, extent: 0, width: 1000, height: 800 }))
    send(LayoutMessage.PointerReleased())
    expect(current().layout.groups.g1?.panels).toEqual(['p0', 'p2'])
    expect(current().layout.root).toBeNull()
    send(LayoutMessage.ChoseGroupAction({ group: 'g1', action: 'toMain' }))
    expect(current().layout.groups.g1?.panels).toEqual(['p0'])
    expect(current().layout.root?._tag).toBe('Leaf')
    send(LayoutMessage.ChoseGroupAction({ group: 'g1', action: 'toRight' }))
    expect(Layouts.docksOf(current().layout).left.group).toBeNull()
    expect(Layouts.docksOf(current().layout).right.group).not.toBeNull()
  })

  it("opens a panel in the main area while the sidebar has focus, and replaces the main area's panel, not the sidebar's", async () => {
    const { send, current } = await docked()
    send(LayoutMessage.FocusedGroup({ group: 'g1' }))
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't2' } }))
    expect(current().layout.groups.g1?.panels, 'the sidebar keeps its own tabs').toEqual(['p0'])
    expect(current().layout.groups.g3?.panels).toEqual(['p2', 'p4'])
    send(LayoutMessage.FocusedGroup({ group: 'g1' }))
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't3' }, replace: true }))
    expect(current().layout.panels.p4?.params).toEqual({ threadId: 't3' })
  })

  it('keeps a re-registered body drawn while asking for the next one, and forgets an unregistered one', async () => {
    const { send, registry, current, commands } = await setup()
    const key = slotItemKey({ slot: 'statusbar.items', id: 'panels' })
    await registry.load(key)
    send(LayoutMessage.ShownBody({ key }))
    expect(current().loaded).toContain(key)
    // A generation reload registers the slot item again: its previous body stays until the next one loaded.
    const unregister = registry.registerSlotItem({ slot: 'statusbar.items', id: 'panels', body: () => Promise.resolve(labelBody('next')) })
    expect(registry.loaded(key), 'the previous body is kept').toBeDefined()
    expect(registry.stale(key)).toBe(true)
    send(LayoutMessage.ChangedKinds({ version: registry.version() }))
    expect(current().loaded, 'the drawn body stays drawn').toContain(key)
    expect(commands(), 'the next body is asked for at once').toContain('LoadBody')
    unregister()
    send(LayoutMessage.ChangedKinds({ version: registry.version() }))
    expect(current().loaded, 'the unregistered code is forgotten').not.toContain(key)
  })

  it("keeps the layout's own chunks loaded when the plugins register again", async () => {
    const { send, current } = await setup()
    // The rail popovers' chunk is the layout's, no plugin's: a placeholder that fetched it is never asked again.
    send(LayoutMessage.LoadedBody({ key: 'docklayout:rail-popovers' }))
    send(LayoutMessage.ChangedKinds({ version: 1 }))
    expect(current().loaded).toContain('docklayout:rail-popovers')
  })

  it('resizes a dock by pointer from the press width, restores it on cancel, and nudges it by keyboard', async () => {
    const { send, current } = await docked()
    send(LayoutMessage.PressedDockSplitter({ side: 'left', x: 264, y: 100 }))
    send(LayoutMessage.PointerMoved({ x: 364, y: 100, target: null, extent: 0, width: 1000, height: 800 }))
    expect(Layouts.docksOf(current().layout).left.width).toBe(364)
    send(LayoutMessage.GestureCancelled())
    expect(Layouts.docksOf(current().layout).left.width).toBe(264)
    send(LayoutMessage.NudgedDock({ side: 'left', delta: 16 }))
    expect(Layouts.docksOf(current().layout).left.width).toBe(280)
  })

  it('lets a dock drag past 640 px up to half the room between the sidebars, and no further', async () => {
    const { send, current } = await docked()
    send(LayoutMessage.PressedDockSplitter({ side: 'left', x: 264, y: 100 }))
    send(LayoutMessage.PointerMoved({ x: 864, y: 100, target: null, extent: 0, width: 2000, height: 800, dockReach: 900 }))
    expect(Layouts.docksOf(current().layout).left.width, 'past the old 640 px cap').toBe(864)
    send(LayoutMessage.PointerMoved({ x: 1500, y: 100, target: null, extent: 0, width: 2000, height: 800, dockReach: 900 }))
    expect(Layouts.docksOf(current().layout).left.width, 'stopped at half the room').toBe(900)
    send(LayoutMessage.PointerReleased())
    // The window shrank under a wide list: a drag may narrow it, never widen it.
    send(LayoutMessage.PressedDockSplitter({ side: 'left', x: 900, y: 100 }))
    send(LayoutMessage.PointerMoved({ x: 950, y: 100, target: null, extent: 0, width: 1200, height: 800, dockReach: 500 }))
    expect(Layouts.docksOf(current().layout).left.width).toBe(900)
    send(LayoutMessage.PointerMoved({ x: 800, y: 100, target: null, extent: 0, width: 1200, height: 800, dockReach: 500 }))
    expect(Layouts.docksOf(current().layout).left.width).toBe(800)
  })

  it("drops a tab on the dock's lower half, drags the splitter between the two groups, and restores it on cancel", async () => {
    const { send, current } = await docked()
    send(LayoutMessage.PressedTab({ panel: 'p2', x: 300, y: 10, button: 0 }))
    send(LayoutMessage.PointerMoved({ x: 120, y: 700, target: { _tag: 'DockEdge', side: 'left', edge: 'bottom' }, extent: 0, width: 1000, height: 800 }))
    send(LayoutMessage.PointerReleased())
    expect(Layouts.dockGroups(current().layout, 'left')).toEqual(['g1', 'g4'])
    expect(Layouts.docksOf(current().layout).left.stack?.split).toBe(0.5)
    send(LayoutMessage.PressedDockStackSplitter({ side: 'left', x: 120, y: 400 }))
    send(LayoutMessage.PointerMoved({ x: 120, y: 240, target: null, extent: 800, width: 1000, height: 800 }))
    expect(Layouts.docksOf(current().layout).left.stack?.split).toBeCloseTo(0.3)
    send(LayoutMessage.GestureCancelled())
    expect(Layouts.docksOf(current().layout).left.stack?.split).toBe(0.5)
    send(LayoutMessage.PressedDockStackSplitter({ side: 'left', x: 120, y: 400 }))
    send(LayoutMessage.PointerMoved({ x: 120, y: 560, target: null, extent: 800, width: 1000, height: 800 }))
    send(LayoutMessage.PointerReleased())
    expect(Layouts.docksOf(current().layout).left.stack?.split).toBeCloseTo(0.7)
    send(LayoutMessage.ResizedDockStack({ side: 'left', split: 0.5 }))
    expect(Layouts.docksOf(current().layout).left.stack?.split).toBe(0.5)
    send(LayoutMessage.ClosedTab({ panel: 'p2' }))
    expect(Layouts.dockGroups(current().layout, 'left'), 'the sidebar is one group again').toEqual(['g1'])
  })

  it("moves a tab onto a sidebar's top half without a pointer, as page.layout.move does", async () => {
    const { send, current } = await docked()
    send(LayoutMessage.MovedPanel({ panel: 'p2', to: { _tag: 'DockEdge', side: 'left', edge: 'top' } }))
    const [top, bottom] = Layouts.dockGroups(current().layout, 'left')
    expect(bottom).toBe('g1')
    expect(current().layout.groups[top ?? '']?.panels).toEqual(['p2'])
  })
})

describe('tab keyboard', () => {
  /**
   * Two Notes tabs, the first shown and the second only holding the keyboard: `role=tab` is a button, so Enter or
   * Space on the focused tab shows it. A tab that answers only the pointer and the arrow keys leaves the first
   * tab's body up.
   */
  const showOnKey = (key: string) =>
    Effect.gen(function* () {
      const { send, current, registry } = yield* Effect.promise(() => setup())
      send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'a' } }))
      send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'b' } }))
      const [first = '', second = ''] = Object.keys(current().layout.panels)
      send(LayoutMessage.ActivatedTab({ panel: first }))
      const tab = (panel: string) => Locator.attr('data-wb-tab', panel)
      // Bodies already loaded: no placeholder to mount, so the scene is only about the key.
      const { Host } = layoutHost({ registry, defaultDocument: emptyDocument })
      const s = yield* HtmlScene.make(Host, {})
      s.given({ ...current(), loaded: ['notes'] })
        .expect(tab(first))
        .toHaveAttribute('aria-selected', 'true')
        .expect(tab(second))
        .toHaveAttribute('aria-selected', 'false')
        .keydown(tab(second), key)
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(tab(second))
        .toHaveAttribute('aria-selected', 'true')
        .expect(tab(first))
        .toHaveAttribute('aria-selected', 'false')
    })

  it.effect('shows the focused tab on Enter', () => showOnKey('Enter'))

  it.effect('shows the focused tab on Space', () => showOnKey(' '))
})

describe('group menu', () => {
  it.effect('reads the saved layout, lists the presets when it opens, saves the arrangement under a name and applies a preset', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const saved = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' }, title: 'Saved thread' })
      const preset = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't2' }, title: 'Preset thread' })
      const { Host } = layoutHost({ registry, defaultDocument: emptyDocument })
      const s = yield* HtmlScene.make(Host, {})
      const menu = Locator.attr('data-wb-menu', 'g1')
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: saved, states: {} }, notice: '' }))
        .expect(Locator.attr('data-wb-tab', 'p0'))
        .toHaveAttribute('data-tip', 'Saved thread')
        .click(menu)
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .mounted(LayoutMenus.keys)
        .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [{ name: 'Review', panels: 1 }] }))
        .expect(Locator.attr('data-wb-preset', 'Review'))
        .toHaveText('Review')
        .click(Locator.attr('data-wb-preset-new'))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .type(Locator.attr('data-wb-preset-name'), 'Mine')
        .submit(Locator.tag('form'))
        .resolve(SavePreset, LayoutMessage.PresetDone({ notice: '' }))
        .expect(Locator.attr('data-wb-preset', 'Review'))
        .toBeAbsent()
        .click(menu)
        .mounted(LayoutMenus.keys)
        .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [{ name: 'Review', panels: 1 }] }))
        .click(Locator.attr('data-wb-preset', 'Review'))
        .resolve(ApplyPreset, LayoutMessage.AppliedDocument({ document: { version: documentVersion, layout: preset, states: {} } }))
        .expect(Locator.attr('data-wb-tab', 'p0'))
        .toHaveAttribute('data-tip', 'Preset thread')
    }),
  )
})

describe('group menu icons', () => {
  it.effect('draws an icon left of every action, as DSH’s pane menu does, and Restore’s own on a maximized group', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const { Host } = layoutHost({ registry, defaultDocument: emptyDocument })
      const s = yield* HtmlScene.make(Host, {})
      const menu = Locator.attr('data-wb-menu', 'g1')
      const icon = (action: string, glyph: string) => Locator.inside(Locator.attr('data-wb-action', action), Locator.attr('data-wb-menu-icon', glyph))
      const layout = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' }, title: 'A thread' })
      const opened = s
        .resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
        .click(menu)
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .mounted(LayoutMenus.keys)
        .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [{ name: 'Review', panels: 1 }] }))
      const pairs = [
        ['splitRight', 'splitRight'],
        ['splitDown', 'splitDown'],
        ['float', 'float'],
        ['maximize', 'maximize'],
        ['zen', 'zen'],
        ['close', 'close'],
        ['toLeft', 'toLeft'],
        ['toRight', 'toRight'],
      ] as const
      const checked = pairs.reduce((scene, [action, glyph]) => scene.expect(icon(action, glyph)).toExist(), opened)
      checked
        .expect(Locator.inside(Locator.attr('data-wb-preset', 'Review'), Locator.attr('data-wb-menu-icon', 'layout')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-wb-reset'), Locator.attr('data-wb-menu-icon', 'reset')))
        .toExist()
        .click(Locator.attr('data-wb-action', 'maximize'))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .click(menu)
        .mounted(LayoutMenus.keys)
        .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [] }))
        .expect(icon('maximize', 'restore'))
        .toExist()
    }),
  )
})

describe('two panels of one kind on the page', () => {
  it.effect('keep their own text: typing in one leaves the other as it was', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const layout = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'notes' }), { kind: 'notes', to: { _tag: 'Root', edge: 'right' } })
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      yield* appeared(element, '[data-wb-body="p2"] [data-notes]')
      const field = yield* appeared(element, '[data-wb-body="p0"] [data-notes]')
      assert.instanceOf(field, HTMLTextAreaElement)
      field.value = 'alpha'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      yield* appeared(element, '[data-wb-body="p0"] [data-notes-text]', 'alpha')
      assert.strictEqual(element.querySelector('[data-wb-body="p2"] [data-notes-text]')?.textContent, '')
    }),
  )

  it.effect('each body is told its own panel id (`IslandInstance`), so state it keeps outside its Model finds its own', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registry.registerKind({ id: 'instance', title: 'Instance', body: () => Promise.resolve(instanceBody) })
      const layout = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'instance' }), { kind: 'instance', to: { _tag: 'Root', edge: 'right' } })
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      yield* appeared(element, '[data-wb-body="p0"] [data-instance="p0"]')
      yield* appeared(element, '[data-wb-body="p2"] [data-instance="p2"]')
    }),
  )
})
