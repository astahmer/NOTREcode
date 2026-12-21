// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { resolveSlot, type SlotDiagnostic, type SlotOrderable } from '@notrecode/runtime-contracts/slot-order'
import { createRegistry, slotItemKey } from '../src/ui/body.ts'
import { emptyDocument, labelBody, layoutHost } from './ui-host.ts'

/**
 * One slot resolved as data: a `replace` claim stands its item in for another (same place, inherited rank and order
 * when it declares none), and every broken claim comes back as a diagnostic instead of being silently dropped.
 */

const ids = (ordered: ReadonlyArray<SlotOrderable>) => ordered.map(item => item.id)
const tags = (diagnostics: ReadonlyArray<SlotDiagnostic>) => diagnostics.map(diagnostic => diagnostic._tag)

/** Every ordering of `items`, so no result can depend on registration order. */
const permutations = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  items.length <= 1
    ? [[...items]]
    : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]))

describe('resolveSlot', () => {
  it('draws the replacement where the target was, hiding the target', () => {
    const resolved = resolveSlot([
      { id: 'clock', rank: -1 },
      { id: 'merged', replace: 'git' },
      { id: 'git', rank: 2 },
      { id: 'alpha', rank: 3 },
    ])
    expect(ids(resolved.ordered)).toEqual(['clock', 'merged', 'alpha'])
    expect(resolved.replaced).toEqual(['git'])
    expect(resolved.diagnostics).toEqual([])
  })

  it('inherits the target rank only when the replacement sets none of its own', () => {
    const inherited = resolveSlot([
      { id: 'target', rank: 7 },
      { id: 'replacement', replace: 'target' },
    ])
    expect(inherited.ordered[0]).toMatchObject({ id: 'replacement', rank: 7 })
    const own = resolveSlot([
      { id: 'target', rank: 7 },
      { id: 'replacement', rank: 1, replace: 'target' },
    ])
    expect(own.ordered[0]).toMatchObject({ id: 'replacement', rank: 1 })
  })

  it('moves another item that names the target to the replacement, and inherits its order when it declares none', () => {
    const followed = resolveSlot([{ id: 'target' }, { id: 'replacement', replace: 'target' }, { id: 'later', after: ['target'] }])
    expect(ids(followed.ordered)).toEqual(['replacement', 'later'])
    const declared = resolveSlot([{ id: 'target', before: ['first'] }, { id: 'first' }, { id: 'replacement', replace: 'target' }])
    expect(ids(declared.ordered)).toEqual(['replacement', 'first'])
    const ownOrder = resolveSlot([{ id: 'target', before: ['first'] }, { id: 'first' }, { id: 'replacement', replace: 'target', after: ['first'] }])
    expect(ids(ownOrder.ordered)).toEqual(['first', 'replacement'])
  })

  it('reports a replace that names no item and drops the replacement', () => {
    const resolved = resolveSlot([{ id: 'kept' }, { id: 'orphan', replace: 'missing' }])
    expect(ids(resolved.ordered)).toEqual(['kept'])
    expect(resolved.diagnostics).toEqual([{ _tag: 'UnknownTarget', item: 'orphan', field: 'replace', target: 'missing' }])
  })

  it('drops both of two items claiming one target, and keeps the target', () => {
    const resolved = resolveSlot([{ id: 'target' }, { id: 'zulu', replace: 'target' }, { id: 'alpha', replace: 'target' }])
    expect(ids(resolved.ordered)).toEqual(['target'])
    expect(resolved.replaced).toEqual([])
    expect(resolved.diagnostics).toEqual([{ _tag: 'ContestedReplace', target: 'target', items: ['alpha', 'zulu'] }])
  })

  it('reports a replacement of an item that itself replaces, and drops the chained one', () => {
    const resolved = resolveSlot([{ id: 'base' }, { id: 'middle', replace: 'base' }, { id: 'outer', replace: 'middle' }])
    expect(ids(resolved.ordered)).toEqual(['middle'])
    expect(resolved.replaced).toEqual(['base'])
    expect(resolved.diagnostics).toEqual([{ _tag: 'ReplaceChain', item: 'outer', target: 'middle' }])
  })

  it('still places every item of a cycle and reports it', () => {
    const resolved = resolveSlot([{ id: 'a', after: ['b'] }, { id: 'b', after: ['a'] }, { id: 'c' }])
    expect(ids(resolved.ordered)).toEqual(['c', 'a', 'b'])
    expect(resolved.diagnostics).toEqual([{ _tag: 'Cycle', items: ['a', 'b'] }])
  })

  it('keeps an item whose before/after names nothing, and reports it', () => {
    const resolved = resolveSlot([{ id: 'item', before: ['nothing'], after: ['nowhere'] }])
    expect(ids(resolved.ordered)).toEqual(['item'])
    expect(resolved.diagnostics).toEqual([
      { _tag: 'UnknownTarget', item: 'item', field: 'after', target: 'nowhere' },
      { _tag: 'UnknownTarget', item: 'item', field: 'before', target: 'nothing' },
    ])
  })

  it('resolves the same slot whatever order the items arrive in', () => {
    const items: ReadonlyArray<SlotOrderable> = [{ id: 'base' }, { id: 'repl', replace: 'base' }, { id: 'after', after: ['base'] }, { id: 'tail', rank: 5 }]
    const results = permutations(items).map(order => ids(resolveSlot(order).ordered).join())
    expect(new Set(results)).toEqual(new Set(['repl,after,tail']))
    expect(permutations(items)).toHaveLength(24)
  })

  it('sorts diagnostics by tag then item', () => {
    const resolved = resolveSlot([
      { id: 'z', replace: 'gone' },
      { id: 'a', after: ['nowhere'] },
      { id: 't1', replace: 'a2' },
      { id: 't2', replace: 'a2' },
      { id: 'a2' },
    ])
    expect(tags(resolved.diagnostics)).toEqual(['ContestedReplace', 'UnknownTarget', 'UnknownTarget'])
  })
})

describe('SlotItem replace', () => {
  const entry = (replace: string) => ({
    _tag: 'SlotItem' as const,
    plugin: 'demo',
    slot: 'statusbar.items',
    id: 'merged',
    source: { _tag: 'Island' as const, module: '@notrecode/demo/ui/merged' },
    replace,
  })

  it('decodes the id of the item it stands in for', () => {
    const decoded = Schema.decodeUnknownSync(UiContribution)(entry('git'))
    expect(decoded._tag === 'SlotItem' ? decoded.replace : undefined).toBe('git')
  })

  it('rejects an empty replace', () => {
    expect(() => Schema.decodeUnknownSync(UiContribution)(entry(''))).toThrow()
  })
})

describe('a drawn slot', () => {
  it.effect('draws the replacement and hides the item it replaces', () =>
    Effect.gen(function* () {
      const name = 'thread.composer.accessories'
      const registry = createRegistry<IslandParams>()
      registry.registerSlotItem({ slot: name, id: 'target', rank: 1, body: () => Promise.resolve(labelBody('target')) })
      registry.registerSlotItem({ slot: name, id: 'replacement', replace: 'target', body: () => Promise.resolve(labelBody('replacement')) })
      const keys = [slotItemKey({ slot: name, id: 'replacement' })]
      yield* Effect.promise(() => Promise.all(keys.map(registry.load)))
      const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument }, { slot: { name, input: {} } })
      const s = yield* HtmlScene.make(Host, {})
      const scene = s.given({ ...part.layoutInit().model, loaded: keys })
      scene.expect(Locator.attr('data-wb-slot-item', 'replacement')).toExist().expect(Locator.attr('data-wb-slot-item', 'target')).toBeAbsent()
    }),
  )
})
