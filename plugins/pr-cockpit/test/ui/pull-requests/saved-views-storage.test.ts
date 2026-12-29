import '../../support/no-network.ts'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { vi } from 'vitest'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import { defaultPullRequestListParams, writePullRequestListParams, writeProjectsParam } from '../../../src/ui/pull-requests/pull-request-list-params.ts'
import {
  changeSavedViews,
  newSavedViewId,
  readSavedViews,
  SAVED_VIEWS_STORAGE_KEY as key,
  savedViewsChanges,
} from '../../../src/ui/pull-requests/saved-views-storage.ts'
import type { SavedView } from '../../../src/ui/pull-requests/saved-views.ts'

const merged: SavedView = {
  id: 'merged',
  name: 'Merged',
  params: { ...defaultPullRequestListParams, state: 'merged', sort: 'newest', search: 'login', projects: writeProjectsParam(['/work/app', '/work/site']) },
}
const mine: SavedView = { id: 'mine', name: 'Mine', params: { ...defaultPullRequestListParams, involvement: 'authored' } }

const add = (view: SavedView) => changeSavedViews({ _tag: 'Add', ...view })
const keptViews = Effect.map(readSavedViews, kept => kept.views)

const heardDuring = (doing: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const listening = yield* savedViewsChanges.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
    yield* Effect.yieldNow
    yield* doing

    return [...(yield* Fiber.join(listening))]
  })

const storageEvent = (name: string | null) => Object.assign(new Event('storage'), { key: name, oldValue: null, newValue: null })

const elsewhere = (name: string | null) => Effect.sync(() => globalThis.window.dispatchEvent(storageEvent(name)))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('saved views storage', () => {
  it.effect('gives back the views kept, and adds to those another window wrote meanwhile', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      expect(yield* readSavedViews).toEqual({ views: [], setAsideAs: null })
      yield* add(merged)
      expect(yield* keptViews).toEqual([merged])
      held.set(key, JSON.stringify({ views: [{ ...mine, params: writePullRequestListParams(mine.params) }] }))
      expect(yield* add(merged)).toEqual({ _tag: 'Changed', views: [mine, merged] })
      expect(yield* keptViews).toEqual([mine, merged])
    }),
  )

  it.effect('writes nothing for a name taken or a view removed in another window', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      yield* add(merged)
      const before = held.get(key)
      expect((yield* add({ ...mine, name: 'MERGED' }))._tag).toBe('NameRefused')
      expect((yield* changeSavedViews({ _tag: 'Rename', id: 'mine', name: 'Ours' }))._tag).toBe('ViewMissing')
      expect(held.get(key)).toBe(before)
    }),
  )

  it.effect('reads each setting that is still valid, and keeps the entries it cannot read as they are', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      const odd = { id: 7, title: 'From a later version' }
      held.set(key, JSON.stringify({ views: [{ id: 'old', name: 'Old', params: { state: 'merged', project: '/work/app', checks: 'gone', sort: 3 } }, odd] }))
      const old: SavedView = {
        id: 'old',
        name: 'Old',
        params: { ...defaultPullRequestListParams, state: 'merged', projects: writeProjectsParam(['/work/app']) },
      }
      expect(yield* readSavedViews).toEqual({ views: [old], setAsideAs: null })
      yield* add(mine)
      expect(yield* keptViews).toEqual([old, mine])
      expect(JSON.parse(held.get(key) ?? '')).toMatchObject({ views: [{ id: 'old' }, { id: 'mine' }, odd] })
    }),
  )

  it.effect('sets views nobody can read aside, and writes over none it cannot set aside', () =>
    Effect.gen(function* () {
      let full = false
      const held = useBrowserPage(() => full)
      held.set(key, 'not json')
      full = true
      yield* Effect.flip(add(mine))
      expect(held.get(key)).toBe('not json')
      full = false
      expect(yield* readSavedViews).toEqual({ views: [], setAsideAs: `${key}:unreadable:1` })
      yield* add(mine)
      expect(held.get(`${key}:unreadable:1`)).toBe('not json')
      expect(yield* keptViews).toEqual([mine])
    }),
  )

  it.effect('fails when the browser refuses the write, and keeps what was there', () =>
    Effect.gen(function* () {
      let full = false
      useBrowserPage(() => full)
      yield* add(merged)
      full = true
      expect((yield* Effect.flip(add(mine)))._tag).toBe('BrowserStorageRefused')
      expect(yield* keptViews).toEqual([merged])
    }),
  )

  it.effect('tells the panels of the page, and hears the other windows and a cleared storage', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      expect(yield* heardDuring(add(merged))).toEqual([{ views: [merged], setAsideAs: null }])
      expect(yield* heardDuring(Effect.andThen(elsewhere('another-key'), elsewhere(key)))).toEqual([{ views: [merged], setAsideAs: null }])
      held.clear()
      expect(yield* heardDuring(elsewhere(null))).toEqual([{ views: [], setAsideAs: null }])
    }),
  )

  it('draws a new identifier each time', () => {
    expect(newSavedViewId()).not.toBe(newSavedViewId())
  })
})
