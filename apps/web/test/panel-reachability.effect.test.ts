// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { PanelOffers } from '@notrecode/web-plugin/panel-offers'
import { Effect } from 'effect'

/**
 * Every panel a built-in plugin contributes is reachable: the rail `+` and the new tab's launcher offer every view of the
 * whole installation, and a view of one thread opens from its thread's ⋯ › Views (owner 2026-12-18: the menus of views
 * no longer list thread views). Both read the same registry through `PanelOffers`; this test reads every `ui-metadata`
 * module the plugins ship, so a new kind that no menu would list fails here the day it lands.
 *
 * Two kinds of declaration are deliberately not bare offers: the new-tab picker itself (`newTab`: the launcher) and a
 * kind that needs a named value (`plugin`: its detail view opens from a plugin row).
 */

declare global {
  interface ImportMeta {
    readonly glob: (pattern: string) => Record<string, () => Promise<object>>
  }
}

const metadata: Record<string, () => Promise<object>> = import.meta.glob('/plugins/*/src/ui-metadata.ts')

interface PanelKindEntry {
  readonly _tag: 'PanelKind'
  readonly plugin: string
  readonly id: string
  readonly title: string
  readonly newTab?: boolean | undefined
  readonly params?: ReadonlyArray<string> | undefined
  readonly needs?: ReadonlyArray<string> | undefined
  readonly instanceKey?: string | undefined
  readonly rail?: boolean | undefined
}

const isPanelKind = (entry: unknown): entry is PanelKindEntry =>
  typeof entry === 'object' && entry !== null && '_tag' in entry && entry._tag === 'PanelKind' && 'id' in entry && typeof entry.id === 'string'

const kindsLoaded = Effect.promise(() =>
  Promise.all(Object.values(metadata).map(load => load())).then(modules =>
    modules.flatMap(module => (typeof module === 'object' && module !== null ? Object.values(module) : [])).filter(isPanelKind),
  ),
)

const threadView = (kind: PanelKindEntry) =>
  (kind.params ?? []).includes('threadId') || (kind.needs ?? []).includes('threadId') || kind.instanceKey === 'threadId'

const namedValue = (kind: PanelKindEntry) => kind.newTab === true || (kind.needs ?? []).some(param => param !== 'threadId')

describe('panel reachability', () => {
  it.effect('every view of the installation is offered by the rail + and the new tab launcher, from the same registry policy', () =>
    Effect.gen(function* () {
      const kinds = yield* kindsLoaded
      assert.isAbove(kinds.length, 40, `only ${kinds.length} panel kinds were read from the plugins`)
      const expected = kinds.filter(kind => !namedValue(kind) && !threadView(kind))
      const launcherIds = new Set(PanelOffers.of(kinds).map(kind => kind.id))
      const railIds = new Set(PanelOffers.railAdd(kinds, { onRail: [] }).map(kind => kind.id))
      assert.deepStrictEqual(
        expected.filter(kind => !launcherIds.has(kind.id)).map(kind => kind.id),
        [],
        'the new tab launcher is missing a contributed panel',
      )
      assert.deepStrictEqual(
        expected.filter(kind => !railIds.has(kind.id)).map(kind => kind.id),
        [],
        'the rail + menu is missing a contributed panel',
      )
      assert.notInclude([...launcherIds], 'launcher')
      assert.notInclude([...launcherIds], 'plugin')
      assert.include([...launcherIds], 'discover')
    }),
  )

  it.effect("a view of one thread is never offered by a menu of views and is listed in its thread's Views", () =>
    Effect.gen(function* () {
      const kinds = yield* kindsLoaded
      const offered = new Set([...PanelOffers.of(kinds), ...PanelOffers.railAdd(kinds, { onRail: [] })].map(kind => kind.id))
      assert.deepStrictEqual(
        kinds.filter(kind => threadView(kind) && offered.has(kind.id)).map(kind => kind.id),
        [],
        'a thread view is still offered by the rail + or the new tab launcher',
      )
      const views = new Set(PanelOffers.ofThread(kinds, { threadKind: 'thread' }).map(kind => kind.id))
      assert.deepStrictEqual(
        kinds.filter(kind => threadView(kind) && !namedValue(kind) && !views.has(kind.id)).map(kind => kind.id),
        [],
        "a thread view is missing from its thread's Views",
      )
      for (const id of ['files', 'review', 'agent-browser', 'preview', 'branch-map', 'side-chat', 'portals', 'checkpoints']) assert.include([...views], id)
    }),
  )
})

/** A title stem: case and a trailing plural apart, so `Review` and `Reviews` collide. */
const stem = (title: string) => title.toLowerCase().replace(/s$/u, '')

describe('panel titles in a menu of views', () => {
  it.effect('no two offered views differ only by a plural (owner, 2026-12-18)', () =>
    Effect.gen(function* () {
      const kinds = yield* kindsLoaded
      // The shell's own thread view joins the plugins' (`shell-layout.ts`); a kind exported twice counts once.
      const shellThread: PanelKindEntry = { _tag: 'PanelKind', plugin: 'shell', id: 'thread', title: 'Thread', instanceKey: 'threadId' }
      const unique = [...new Map([shellThread, ...kinds].map(kind => [kind.id, kind])).values()]
      const offered = PanelOffers.railAdd(unique, { onRail: [] })
      const titles = offered.map(kind => ({ id: kind.id, title: PanelOffers.title(kind) }))
      const byStem = Map.groupBy(titles, entry => stem(entry.title))
      assert.deepStrictEqual(
        [...byStem.values()].filter(group => group.length > 1).map(group => group.map(entry => `${entry.id}: ${entry.title}`)),
        [],
        'two offered views read alike',
      )
      assert.isUndefined(
        titles.find(entry => entry.id === 'reviews'),
        'a review waiting for a person is a card, not a view',
      )
      assert.isUndefined(
        titles.find(entry => entry.id === 'thread'),
        'the thread view opens from the thread list, so it never sits beside Threads',
      )
    }),
  )
})
