// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { idleContext } from '../src/gesture-schema.ts'
import { documentVersion, emptyLayout, type Layout, layoutProblem, Layouts, Rails } from '../src/layout/index.ts'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, type LayoutModel } from '../src/ui/model.ts'
import { makeLayoutPart } from '../src/ui/update.ts'
import { RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, layoutHost, registerDemoKinds } from './ui-host.ts'

/**
 * Rail polish (owner round 12): a rail icon's × hides it in one click; a ⌘- or Ctrl-drag opens a second instance where it
 * drops and leaves the icon where it was (VS Code's split of one editor, Finder's copy-drag cursor); a sidebar's new tab is
 * the rail's compact list; a press outside a rail popover closes it (the kit's Popover, pressed in `bar-popovers.system.test.ts`); a phone's sheet lists the rail's folders as sections.
 */

const setup = async () => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  // A view the host draws itself from one shared state (no body), as the shell's Usage is.
  registry.registerKind({ id: 'usage', title: 'Usage', multiple: false })
  await Promise.all([registry.load('notes'), registry.load('counter')])
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  let model: LayoutModel = { ...part.layoutInit().model, restored: true }
  const send = (message: LayoutMessage) => {
    model = part.layoutUpdate(model, message).model
    expect(layoutProblem(model.layout)).toBeUndefined()
    return model
  }
  // Notes and Counter (single-instance) on the left rail, a thread in the main area.
  send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } }))
  send(LayoutMessage.OpenedPanel({ kind: 'counter', params: {}, to: { _tag: 'Dock', side: 'left', index: 1 } }))
  send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't1' }, to: { _tag: 'Root', edge: 'right' } }))
  return { send, current: () => model }
}

const mainGroup = (layout: Layout) => Layouts.mainGroups(layout)[0] ?? ''
const copyDrag = (send: (message: LayoutMessage) => LayoutModel, panel: string, to: Parameters<typeof LayoutMessage.MovedPanel>[0]['to']) => {
  send(LayoutMessage.PressedTab({ panel, x: 20, y: 80, button: 0 }))
  send(LayoutMessage.PointerMoved({ x: 600, y: 300, target: to, extent: 0, width: 1000, height: 800, copy: true }))
  return send(LayoutMessage.PointerReleased())
}

describe('rail copy drag', () => {
  it('opens a second instance of a single-instance view where it drops and keeps the rail icon; opening the kind shows the first', async () => {
    const { send, current } = await setup()
    const counter = Object.values(current().layout.panels).find(panel => panel.kind === 'counter')?.id ?? ''
    const main = mainGroup(current().layout)
    copyDrag(send, counter, { _tag: 'Center', group: main })
    const counters = Object.values(current().layout.panels).filter(panel => panel.kind === 'counter')
    expect(counters).toHaveLength(2)
    const copy = counters.find(panel => panel.id !== counter)
    expect(copy?.copy).toBe(true)
    expect(Layouts.groupOf(current().layout, counter)?.id, 'the rail icon stays').toBe(Layouts.docksOf(current().layout).left.group)
    expect(Layouts.groupOf(current().layout, copy?.id ?? '')?.id, 'the copy lands where it was dropped').toBe(main)
    send(LayoutMessage.OpenedPanel({ kind: 'counter', params: {} }))
    expect(
      Object.values(current().layout.panels).filter(panel => panel.kind === 'counter'),
      'opening the kind adds none',
    ).toHaveLength(2)
    expect(Layouts.activePanel(current().layout)?.id, 'and shows the first').toBe(counter)
    // A restore keeps both: the copy never stands for its kind.
    send(LayoutMessage.AppliedDocument({ document: { version: documentVersion, layout: current().layout, states: {} } }))
    expect(Object.values(current().layout.panels).filter(panel => panel.kind === 'counter')).toHaveLength(2)
  })

  it('moves the icon when the copy key is let go before the drop, and copies when it is pressed mid-drag', async () => {
    const { send, current } = await setup()
    const notes = Object.values(current().layout.panels).find(panel => panel.kind === 'notes')?.id ?? ''
    const main = mainGroup(current().layout)
    send(LayoutMessage.PressedTab({ panel: notes, x: 20, y: 80, button: 0 }))
    send(LayoutMessage.PointerMoved({ x: 600, y: 300, target: { _tag: 'Center', group: main }, extent: 0, width: 1000, height: 800, copy: true }))
    expect(current().gesture.context.copy).toBe(true)
    send(LayoutMessage.ChangedDragCopy({ copy: false }))
    send(LayoutMessage.PointerReleased())
    expect(Object.values(current().layout.panels).filter(panel => panel.kind === 'notes')).toHaveLength(1)
    expect(Layouts.groupOf(current().layout, notes)?.id, 'moved, not copied').toBe(main)
    send(LayoutMessage.PressedTab({ panel: notes, x: 600, y: 10, button: 0 }))
    send(LayoutMessage.PointerMoved({ x: 20, y: 80, target: { _tag: 'Dock', side: 'left', index: 0 }, extent: 0, width: 1000, height: 800 }))
    send(LayoutMessage.ChangedDragCopy({ copy: true }))
    send(LayoutMessage.PointerReleased())
    expect(Object.values(current().layout.panels).filter(panel => panel.kind === 'notes')).toHaveLength(2)
  })

  it('shows a thread or a host-drawn single view instead of copying it, and page.layout.move copies without a pointer', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.OpenedPanel({ kind: 'usage', params: {}, to: { _tag: 'Dock', side: 'left', index: 2 } }))
    const usage = Object.values(current().layout.panels).find(panel => panel.kind === 'usage')?.id ?? ''
    copyDrag(send, usage, { _tag: 'Center', group: mainGroup(current().layout) })
    expect(
      Object.values(current().layout.panels).filter(panel => panel.kind === 'usage'),
      'a host-drawn single view is shown, not copied',
    ).toHaveLength(1)
    const thread = Object.values(current().layout.panels).find(panel => panel.kind === 'thread')?.id ?? ''
    copyDrag(send, thread, { _tag: 'Dock', side: 'left', index: 0 })
    expect(Object.values(current().layout.panels).filter(panel => panel.kind === 'thread')).toHaveLength(1)
    expect(Layouts.groupOf(current().layout, thread)?.id, 'nor moved').toBe(mainGroup(current().layout))
    const notes = Object.values(current().layout.panels).find(panel => panel.kind === 'notes')?.id ?? ''
    send(LayoutMessage.MovedPanel({ panel: notes, to: { _tag: 'Root', edge: 'left' }, copy: true }))
    expect(Object.values(current().layout.panels).filter(panel => panel.kind === 'notes')).toHaveLength(2)
  })
})

describe('rail polish', () => {
  it("a sidebar group's new tab opens the rail's add list, never a launcher there", async () => {
    const { send, current } = await setup()
    const left = Layouts.docksOf(current().layout).left.group ?? ''
    const before = Object.keys(current().layout.panels).length
    send(LayoutMessage.RequestedNewTab({ group: left }))
    expect(current().menu).toBe('add:left')
    expect(Object.keys(current().layout.panels)).toHaveLength(before)
  })
})

/** Notes, Counter and a thread on the left rail, Counter and the thread in a folder; a thread in the main area. */
const railed = () => {
  const opened = [
    { kind: 'notes', params: {} },
    { kind: 'counter', params: {} },
    { kind: 'thread', params: { threadId: 't2' } },
  ].reduce(
    (layout: Layout, panel, index) => Layouts.openPanel(layout, { ...panel, to: { _tag: 'Dock', side: 'left', index } }),
    Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } }),
  )
  const idOf = (kind: string) => Object.values(opened.panels).find(panel => panel.kind === kind && panel.params['threadId'] !== 't1')?.id ?? ''
  const folder = `f${opened.seq}`
  return { layout: Rails.apply(opened, { _tag: 'Fold', panel: idOf('thread'), onto: idOf('counter') }), folder, idOf }
}

const scene = (phone: boolean) =>
  Effect.gen(function* () {
    yield* Effect.promise(RailPopoversChunk.fetch)
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    yield* Effect.promise(() => Promise.all([registry.load('notes'), registry.load('counter')]))
    const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument })
    const s = yield* HtmlScene.make(Host, {})

    const { layout, folder, idOf } = railed()
    const model: LayoutModel = { ...part.layoutInit().model, phone, restored: true, layout, loaded: ['notes', 'counter'] }
    return { s: s.given(model), folder, idOf, model }
  })

describe('rail polish scenes', () => {
  // A hover × inside a 40 px tile took loose clicks meant to open it (owner, 2026-12-13): the whole tile opens, and
  // Hide from rail lives in the icon's own menu (VS Code's activity bar, Chrome's pinned tabs, the macOS Dock).
  it.effect('a rail icon holds no remove control, so a click anywhere on it only shows its view', () =>
    Effect.gen(function* () {
      const { s, idOf } = yield* scene(false)
      const notes = idOf('notes')
      s.expect(Locator.attr('data-wb-rail-item', notes))
        .toExist()
        .expect(Locator.attr('data-wb-rail-hide', notes))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-rail-item', notes))
        .toHaveAttribute('aria-haspopup', 'menu')
    }),
  )

  it.effect('a rail icon whose label shows its name tips only while that label is cut (VS Code’s activity bar has no label to repeat)', () =>
    Effect.gen(function* () {
      const { s, idOf } = yield* scene(false)
      s.expect(Locator.attr('data-wb-rail-item', idOf('notes')))
        .toHaveAttribute('data-tip', 'Notes')
        .expect(Locator.attr('data-wb-rail-item', idOf('notes')))
        .toHaveAttribute('data-tip-when', 'cut')
    }),
  )

  it.effect('a copy drag draws the copy cursor on the layout and a + in its ghost; a plain drag neither', () =>
    Effect.gen(function* () {
      const { s, idOf, model } = yield* scene(false)
      const dragging = (copy: boolean): LayoutModel => ({
        ...model,
        gesture: { value: 'dragging', context: { ...idleContext, panel: idOf('notes'), x: 300, y: 200, copy } },
      })
      s.given(dragging(true))
        .expect(Locator.attr('data-wb-root'))
        .toHaveAttribute('data-copy', '')
        .expect(Locator.attr('data-wb-ghost-copy'))
        .toExist()
        .given(dragging(false))
        .expect(Locator.attr('data-wb-ghost-copy'))
        .toBeAbsent()
    }),
  )

  it.effect("a phone's rail sheet lists the rail's views, its folders as sections that open in place", () =>
    Effect.gen(function* () {
      const { s, folder, idOf } = yield* scene(true)
      s.click(Locator.attr('data-wb-rail-add', 'left'))
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(Locator.attr('data-wb-rail-row', idOf('notes')))
        .toExist()
        .expect(Locator.attr('data-wb-rail-section', folder))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-wb-rail-section', folder), Locator.attr('data-wb-rail-row')))
        .toHaveCount(2)
        .expect(Locator.attr('data-wb-rail-section-head', folder))
        .toHaveText('Counter2')
    }),
  )
})
