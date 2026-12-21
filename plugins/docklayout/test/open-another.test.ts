// @vitest-environment happy-dom
import { assert, describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, type LayoutModel } from '../src/ui/model.ts'
import { makeLayoutPart } from '../src/ui/update.ts'
import { appeared, emptyDocument, mounted, registerDemoKinds } from './ui-host.ts'

/**
 * Open another in a tab (owner round 32): every panel's ⋯ menu opens a second instance of its kind in the main area's
 * tabs, with its own state and the same params (VS Code's split of one editor, a browser's Duplicate tab, Linear's Open
 * in new tab). A kind keyed by what it shows (a thread) keeps one tab per thing, so its menu does not offer it.
 */

const setup = async () => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  await Promise.all([registry.load('notes'), registry.load('counter')])
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  let model: LayoutModel = { ...part.layoutInit().model, restored: true }
  const send = (message: LayoutMessage) => {
    model = part.layoutUpdate(model, message).model
    return model
  }
  send(LayoutMessage.OpenedPanel({ kind: 'counter', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } }))
  send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't1' }, to: { _tag: 'Root', edge: 'right' } }))
  send(LayoutMessage.OpenedPanel({ kind: 'notes', params: { topic: 'a' }, to: { _tag: 'Center', group: Layouts.mainGroups(model.layout)[0] ?? '' } }))
  return { send, current: () => model }
}

const panelsOf = (model: LayoutModel, kind: string) => Object.values(model.layout.panels).filter(panel => panel.kind === kind)

describe('open another in a tab', () => {
  it('opens a sidebar view again in the main area, the original staying on the rail', async () => {
    const { send, current } = await setup()
    const counter = panelsOf(current(), 'counter')[0]?.id ?? ''
    const left = Layouts.docksOf(current().layout).left.group ?? ''
    send(LayoutMessage.ChoseGroupAction({ group: left, action: 'openCopy' }))
    const counters = panelsOf(current(), 'counter')
    expect(counters).toHaveLength(2)
    const copy = counters.find(panel => panel.id !== counter)
    expect(copy?.copy).toBe(true)
    expect(Layouts.groupOf(current().layout, counter)?.id, 'the original stays in the sidebar').toBe(left)
    expect(Layouts.mainGroups(current().layout), 'the copy is a main-area tab').toContain(Layouts.groupOf(current().layout, copy?.id ?? '')?.id)
    expect(Layouts.activePanel(current().layout)?.id, 'and is shown').toBe(copy?.id)
  })

  it('opens a main-area tab again right after it, with the same params', async () => {
    const { send, current } = await setup()
    const notes = panelsOf(current(), 'notes')[0]
    const group = Layouts.groupOf(current().layout, notes?.id ?? '')
    send(LayoutMessage.ActivatedTab({ panel: Object.values(current().layout.panels).find(panel => panel.kind === 'thread')?.id ?? '' }))
    send(LayoutMessage.ActivatedTab({ panel: notes?.id ?? '' }))
    send(LayoutMessage.ChoseGroupAction({ group: group?.id ?? '', action: 'openCopy' }))
    const copy = panelsOf(current(), 'notes').find(panel => panel.id !== notes?.id)
    expect(copy?.params).toEqual({ topic: 'a' })
    const strip = Layouts.groupOf(current().layout, copy?.id ?? '')
    expect(strip?.id).toBe(group?.id)
    expect(strip?.panels.indexOf(copy?.id ?? ''), 'beside the original, as a duplicated browser tab').toBe((strip?.panels.indexOf(notes?.id ?? '') ?? 0) + 1)
  })

  it('shows a thread instead of copying it: one tab per thread', async () => {
    const { send, current } = await setup()
    const thread = panelsOf(current(), 'thread')[0]?.id ?? ''
    send(LayoutMessage.ActivatedTab({ panel: thread }))
    send(LayoutMessage.ChoseGroupAction({ group: Layouts.groupOf(current().layout, thread)?.id ?? '', action: 'openCopy' }))
    expect(panelsOf(current(), 'thread')).toHaveLength(1)
  })

  it('copies the tab that was named, not the one the sidebar happens to show (a rail item\u2019s \u2318-click)', async () => {
    const { send, current } = await setup()
    const counter = panelsOf(current(), 'counter')[0]?.id ?? ''
    const left = Layouts.docksOf(current().layout).left.group ?? ''
    // The sidebar shows another view, as it does once a person picked the thread list there.
    send(LayoutMessage.ActivatedTab({ panel: Object.values(current().layout.panels).find(panel => panel.kind === 'thread')?.id ?? '' }))
    send(LayoutMessage.CopiedTab({ panel: counter }))
    const counters = panelsOf(current(), 'counter')
    expect(counters).toHaveLength(2)
    const copy = counters.find(panel => panel.id !== counter)
    expect(copy?.copy).toBe(true)
    expect(Layouts.groupOf(current().layout, counter)?.id, 'the sidebar keeps its own tab').toBe(left)
    expect(Layouts.mainGroups(current().layout), 'the copy is a main-area tab').toContain(Layouts.groupOf(current().layout, copy?.id ?? '')?.id)
  })

  it.effect("the sidebar's ⋯ offers Open in a new tab, and the second instance keeps its own text", () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const main = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
      const layout = Layouts.openPanel(main, { kind: 'notes', to: { _tag: 'Dock', side: 'left', index: 0 } })
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      yield* appeared(element, '[data-wb-body="p2"] [data-notes]')
      const menuButton = yield* appeared(element, '[data-wb-dock="left"] [data-wb-menu]')
      assert.instanceOf(menuButton, HTMLElement)
      menuButton.click()
      const entry = yield* appeared(element, '[data-wb-action="openCopy"]', 'Open in a new tab')
      assert.instanceOf(entry, HTMLElement)
      entry.click()
      const copyField = yield* appeared(element, '[data-wb-body]:not([data-wb-body="p2"]) [data-notes]')
      assert.instanceOf(copyField, HTMLTextAreaElement)
      const copyBody = copyField.closest('[data-wb-body]')?.getAttribute('data-wb-body') ?? ''
      copyField.value = 'filter: open'
      copyField.dispatchEvent(new Event('input', { bubbles: true }))
      yield* appeared(element, `[data-wb-body="${copyBody}"] [data-notes-text]`, 'filter: open')
      assert.strictEqual(element.querySelector('[data-wb-body="p2"] [data-notes-text]')?.textContent, '', 'the first instance keeps its own')
    }),
  )

  it.effect('\u2318-click on a rail item opens its view again in the main area, the rail keeping its tab', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const main = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
      const layout = Layouts.openPanel(main, { kind: 'notes', to: { _tag: 'Dock', side: 'left', index: 0 } })
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      yield* appeared(element, '[data-wb-body="p2"] [data-notes]')
      assert.strictEqual(element.querySelectorAll('[data-notes]').length, 1)
      const railItem = yield* appeared(element, '[data-wb-rail-item="p2"]')
      railItem.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
      yield* appeared(element, '[data-wb-body]:not([data-wb-body="p2"]) [data-notes]')
      assert.strictEqual(element.querySelectorAll('[data-notes]').length, 2, 'a second instance in the main area')
      assert.isNotNull(element.querySelector('[data-wb-rail-item="p2"]'), 'and the rail keeps its own tab')
    }),
  )
})
