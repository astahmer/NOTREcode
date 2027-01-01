// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { IslandEvents } from '@notrecode/web-plugin'
import { Schema } from 'effect'
import { pageSlotSource } from '../src/web/shell/page-registry.ts'
import { makeSlotRegions } from '../src/web/shell/slot-regions.ts'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'

/**
 * A slot item's `title` is what the slot draws as a label (a tab's name, a header's word): the page's slot source hands
 * it to the view that picks one, beside the item's id and what it requires.
 */

const body = {
  component: Html.component({ name: 'HistoryTab', model: Schema.Null, message: UiSchema.TaggedEnum({}), events: IslandEvents }).make({
    init: () => null,
    update: {},
    view: h => h.p.children('History'),
  }),
  events: IslandEvents,
}

describe('the page slot source', () => {
  it('hands the item’s title to the view that chooses the slot item', () => {
    const registry = createRegistry<ShellBodyRequirements>()
    registry.registerSlotItem({ slot: 'project.tabs', id: 'workspace.history', title: 'History', body: () => Promise.resolve(body) })
    assert.deepStrictEqual(pageSlotSource(registry).ordered('project.tabs', { project: '/repo' }), [
      { id: 'workspace.history', title: 'History', requires: undefined, fallback: undefined },
    ])
  })

  it('keeps an item that stands in for a control the view draws itself, and names that control as replaced', () => {
    const registry = createRegistry<ShellBodyRequirements>()
    registry.registerSlotItem({ slot: 'threads.list-toolbar', id: 'mine.filters', replace: 'threads:filters', body: () => Promise.resolve(body) })
    registry.registerSlotItem({ slot: 'threads.list-toolbar', id: 'mine.nothing', replace: 'threads:nothing', body: () => Promise.resolve(body) })
    const source = pageSlotSource(registry)
    assert.deepStrictEqual(
      source.ordered('threads.list-toolbar', { project: '' }).map(item => item.id),
      ['mine.filters'],
      'a claim on an id the view does not draw names nothing and is dropped',
    )
    assert.deepStrictEqual(source.replaced?.('threads.list-toolbar', { project: '' }), ['threads:filters'])
    assert.deepStrictEqual(source.replaced?.('project.tabs', {}), [])
  })

  it('leaves out an item web.regions hides in its slot, and redraws the slot when the setting changes', () => {
    const registry = createRegistry<ShellBodyRequirements>()
    registry.registerSlotItem({ slot: 'timeline.turn.footer', id: 'mine.cost', body: () => Promise.resolve(body) })
    registry.registerSlotItem({ slot: 'timeline.turn.footer', id: 'mine.time', body: () => Promise.resolve(body) })
    const regions = makeSlotRegions()
    const source = pageSlotSource(registry, regions)
    const ids = () => source.ordered('timeline.turn.footer', {}).map(item => item.id)
    assert.deepStrictEqual(ids(), ['mine.cost', 'mine.time'])
    let redraws = 0
    const stop = source.subscribe(() => (redraws += 1))
    const before = source.version()
    regions.follow({ 'timeline.turn.footer': { hidden: ['mine.cost'] }, 'other.slot': { order: ['x'] } })
    assert.deepStrictEqual(ids(), ['mine.time'])
    assert.isAbove(source.version(), before, 'a view drawing the slot sees a new version')
    regions.follow({ 'timeline.turn.footer': { hidden: ['mine.cost'] } })
    assert.strictEqual(redraws, 1, 'the same hidden ids redraw nothing')
    regions.follow({})
    assert.deepStrictEqual(ids(), ['mine.cost', 'mine.time'])
    stop()
    regions.follow({ 'timeline.turn.footer': { hidden: ['mine.time'] } })
    assert.strictEqual(redraws, 2, 'an unsubscribed view hears nothing more')
  })
})
