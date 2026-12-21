import { describe, expect, it } from '@effect/vitest'
import { orderContributions } from '@notrecode/runtime-contracts/slot-order'
import type { IslandParams } from '@notrecode/web-plugin'
import { createRegistry, slotItemKey } from '../src/ui/body.ts'
import { labelBody } from './ui-host.ts'

describe('contribution order', () => {
  it('honours before/after, breaks ties by rank then id, ignores unknown ids', () => {
    const { ordered, cycle } = orderContributions([
      { id: 'zeta' },
      { id: 'clock', rank: -1 },
      { id: 'git', after: ['clock'], before: ['zeta', 'missing'] },
      { id: 'alpha', after: ['git'] },
    ])
    expect(ordered.map(item => item.id)).toEqual(['clock', 'git', 'alpha', 'zeta'])
    expect(cycle).toEqual([])
  })

  it('reports a cycle and still places every item, in tie-break order', () => {
    const { ordered, cycle } = orderContributions([{ id: 'a', after: ['b'] }, { id: 'b', after: ['a'] }, { id: 'c' }])
    expect(ordered.map(item => item.id)).toEqual(['c', 'a', 'b'])
    expect(cycle).toEqual(['a', 'b'])
  })
})

describe('registry', () => {
  it('draws a kind under the name the person gave it, everywhere the kind is read, and its own name once the rename is removed', () => {
    const registry = createRegistry<IslandParams>()
    registry.registerKind({ id: 'vcs-history', title: 'VCS graph' })
    registry.registerKind({ id: 'usage', title: 'Usage' })
    const before = registry.version()
    registry.rename({ 'vcs-history': 'VCS', gone: 'Nothing' })
    expect(registry.kind('vcs-history')?.title).toBe('VCS')
    expect(registry.kinds().map(kind => kind.title)).toEqual(['VCS', 'Usage'])
    expect(registry.declaredTitle('vcs-history')).toBe('VCS graph')
    expect(registry.version()).toBeGreaterThan(before)
    // A plugin reloaded keeps the person's name over its own.
    registry.registerKind({ id: 'vcs-history', title: 'Revision graph' })
    expect(registry.kind('vcs-history')?.title).toBe('VCS')
    registry.rename({})
    expect(registry.kind('vcs-history')?.title).toBe('Revision graph')
    const version = registry.version()
    registry.rename({})
    expect(registry.version(), 'the same names twice change nothing').toBe(version)
  })

  it('resolves an old panel kind id to the kind that took it over, without listing the alias as a kind', () => {
    const registry = createRegistry<IslandParams>()
    registry.registerKind({ id: 'integration-queue', title: 'Landing queue', aliases: ['integration-queue-fleet'] })
    expect(registry.kind('integration-queue')?.id).toBe('integration-queue')
    expect(registry.kind('integration-queue-fleet')?.id).toBe('integration-queue')
    expect(registry.declaredTitle('integration-queue-fleet')).toBe('Landing queue')
    expect(registry.kinds().map(kind => kind.id)).toEqual(['integration-queue'])
  })

  it('leaves a hidden slot item out of its slot until it is registered again', () => {
    const registry = createRegistry<IslandParams>()
    const body = () => Promise.resolve(labelBody('plan'))
    const item = { slot: 'thread.composer.dock', id: 'agent-plan.pinned-step', body }
    registry.registerSlotItem(item)
    registry.registerSlotItem({ slot: 'thread.composer.dock', id: 'goals.row', body })
    const before = registry.version()
    registry.hideSlotItem(slotItemKey(item))
    expect(registry.slotItems('thread.composer.dock').map(each => each.id)).toEqual(['goals.row'])
    expect(registry.version()).toBeGreaterThan(before)
    registry.registerSlotItem(item)
    expect(registry.slotItems('thread.composer.dock').map(each => each.id)).toEqual(['agent-plan.pinned-step', 'goals.row'])
  })

  it('loads a body once for concurrent callers, retries after a failure, forgets it on unregister', async () => {
    const notes = labelBody('notes')
    const registry = createRegistry<IslandParams>()
    let calls = 0
    let fail = true
    const unregister = registry.registerKind({
      id: 'notes',
      title: 'Notes',
      body: () => {
        calls++
        return fail ? Promise.reject(new Error('chunk 404')) : Promise.resolve(notes)
      },
    })
    await expect(registry.load('notes')).rejects.toThrow('chunk 404')
    fail = false
    const [first, second] = await Promise.all([registry.load('notes'), registry.load('notes')])
    expect(first).toBe(notes)
    expect(second).toBe(notes)
    expect(calls).toBe(2)
    expect(registry.loaded('notes')).toBe(notes)
    const version = registry.version()
    unregister()
    expect(registry.version()).toBe(version + 1)
    expect(registry.kind('notes')).toBeUndefined()
    expect(await registry.load('notes')).toBeUndefined()
  })

  it('keeps the body of a registration that replaced the kind while its previous body was loading', async () => {
    const registry = createRegistry<IslandParams>()
    const before = labelBody('before')
    const after = labelBody('after')
    const firstLoad = Promise.withResolvers<typeof before>()
    registry.registerKind({ id: 'notes', title: 'Notes', body: () => firstLoad.promise })
    const loading = registry.load('notes')
    registry.registerKind({ id: 'notes', title: 'Notes', body: () => Promise.resolve(after) })
    firstLoad.resolve(before)
    expect(await loading).toBe(after)
    expect(registry.loaded('notes')).toBe(after)
  })

  it('lists a slot in declared order, and keeps slot keys apart from kind ids', () => {
    const registry = createRegistry<IslandParams>()
    const body = () => Promise.resolve(labelBody('item'))
    registry.registerSlotItem({ slot: 'statusbar.items', id: 'b', after: ['a'], body })
    registry.registerSlotItem({ slot: 'statusbar.items', id: 'a', body })
    registry.registerSlotItem({ slot: 'sidebar.sections', id: 'a', body })
    expect(orderContributions(registry.slotItems('statusbar.items')).ordered.map(item => item.id)).toEqual(['a', 'b'])
    expect(slotItemKey({ slot: 'statusbar.items', id: 'a' })).toBe('slot:statusbar.items/a')
  })
})
