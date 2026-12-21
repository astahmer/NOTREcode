import { assert, describe, it } from '@effect/vitest'
import { type Layout, LayoutStore } from '@notrecode/docklayout'
import { KernelClient } from '@notrecode/web-plugin/client'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Layer, Option } from 'effect'
import { layoutStoreLayer } from '../src/web/shell/layout-store.ts'

const layout: Layout = {
  root: { _tag: 'Leaf', group: 'g1' },
  groups: { g1: { id: 'g1', panels: ['p1'], active: 'p1' } },
  panels: { p1: { id: 'p1', kind: 'thread', params: { threadId: 'thr-1' } } },
  floating: [],
  active: 'g1',
  maximized: null,
  seq: 1,
}

/**
 * A connection that only knows who it speaks for: any call is a failure, since a guest's layout must never reach the
 * kernel (`@guest` has no `docklayout.set`).
 */
const connectionAs = (id: string, calls: Array<string>) =>
  Layer.succeed(
    KernelClient,
    KernelClient.of({
      participant: { id, kind: 'human' },
      invoke: (operation: { readonly id: string }) =>
        Effect.sync(() => void calls.push(operation.id)).pipe(Effect.andThen(Effect.die(`${operation.id} called`))),
    } as never),
  )

/** This browser's storage; Node has none, so the test lends a map-backed one. */
const memoryStorage = (): Storage => {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    clear: () => items.clear(),
    getItem: key => items.get(key) ?? null,
    key: index => [...items.keys()][index] ?? null,
    removeItem: key => void items.delete(key),
    setItem: (key, value) => void items.set(key, value),
  }
}

describe('the layout store of a phone paired through the relay as a guest (M48, D122)', () => {
  it.effect('keeps the layout in this browser before the page has adopted its viewer, so no "not saved" notice', () =>
    Effect.gen(function* () {
      // The relay page learns who it is from its connection; the served page's sign-in sets `viewer` earlier.
      viewer.participant = Option.none()
      const storage = memoryStorage()
      const lent = globalThis.localStorage === undefined
      if (lent) Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
      const participant = 'guest:inv_relay:1'
      const calls: Array<string> = []
      const store = yield* LayoutStore.pipe(Effect.provide(Layer.provide(layoutStoreLayer, connectionAs(participant, calls))))
      yield* store.save({ version: 2, layout, states: {} })
      assert.deepStrictEqual(calls, [])
      assert.isNotNull(globalThis.localStorage.getItem(`notrecode.layout.${participant}`))
      assert.isUndefined(store.presets, 'a guest has no named layouts to list')
      globalThis.localStorage.removeItem(`notrecode.layout.${participant}`)
      if (lent) Reflect.deleteProperty(globalThis, 'localStorage')
    }),
  )
})
