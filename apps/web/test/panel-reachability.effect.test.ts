// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { PanelOffers } from '@notrecode/web-plugin/panel-offers'
import { Effect } from 'effect'

/**
 * Every panel a built-in plugin contributes is reachable from both views menus: the rail `+` and the new tab's
 * "Choose a view" launcher. Both read the same registry through `PanelOffers`; this test reads every `ui-metadata`
 * module the plugins ship, so a new kind that neither menu would list fails here the day it lands.
 *
 * Three kinds of declaration are deliberately not bare offers: the new-tab picker itself (`newTab`: the launcher), a
 * kind that needs a named value (`plugin`: its detail view opens from a plugin row), and a view of one thread that is not
 * a work surface (`workSurface`): it lives beside its thread (context cards, the thread header, the palette), not in the
 * menus of views (owner 2026-12-18).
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
  readonly workSurface?: boolean | undefined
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

const bareOffer = (kind: PanelKindEntry) =>
  kind.newTab !== true && !(kind.needs ?? []).some(param => param !== 'threadId') && (!threadView(kind) || kind.workSurface === true)

const workSurfaces = ['files', 'review', 'agent-browser', 'preview', 'branch-map', 'side-chat']

describe('panel reachability', () => {
  it.effect('every contributed panel is offered by the rail + and the new tab launcher, from the same registry policy', () =>
    Effect.gen(function* () {
      const kinds = yield* kindsLoaded
      assert.isAbove(kinds.length, 40, `only ${kinds.length} panel kinds were read from the plugins`)
      const expected = kinds.filter(bareOffer)
      const launcher = PanelOffers.of(kinds, { threadId: 'thread-1' })
      const rail = PanelOffers.railAdd(kinds, { onRail: [] })
      const launcherIds = new Set(launcher.map(kind => kind.id))
      const railIds = new Set(rail.map(kind => kind.id))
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
      // The Branch map (params: ['threadId']) is the case the owner found missing: it opens on the focused thread.
      assert.include(launcherIds, 'branch-map')
      assert.include(railIds, 'branch-map')
      // With no thread focused the launcher leaves a thread view out (it would open pinned to nothing); the rail `+` keeps
      // it, since a rail view follows whichever thread is focused next. The two non-bare kinds stay out of both.
      const bare = PanelOffers.of(kinds, { threadId: '' }).map(kind => kind.id)
      assert.notInclude(bare, 'branch-map')
      assert.include(railIds, 'branch-map')
      assert.notInclude(bare, 'launcher')
      assert.notInclude(bare, 'plugin')
      assert.include(bare, 'discover')
    }),
  )

  it.effect('a view of one thread is offered by the menus of views only when it is a work surface', () =>
    Effect.gen(function* () {
      const kinds = yield* kindsLoaded
      const launcherIds = PanelOffers.of(kinds, { threadId: 'thread-1' }).map(kind => kind.id)
      const railIds = PanelOffers.railAdd(kinds, { onRail: [] }).map(kind => kind.id)
      const offered = new Set([...launcherIds, ...railIds])
      assert.deepStrictEqual(
        kinds.filter(kind => threadView(kind) && kind.workSurface !== true && offered.has(kind.id)).map(kind => kind.id),
        [],
        'a thread-only view is still offered by the rail + or the new tab launcher',
      )
      for (const id of workSurfaces) {
        assert.include(launcherIds, id)
        assert.include(railIds, id)
      }
      for (const id of ['annotations', 'checkpoints', 'portals', 'approval-mode', 'threads.holds']) {
        assert.notInclude(launcherIds, id)
        assert.notInclude(railIds, id)
      }
    }),
  )
})

/** A title stem: case and a trailing plural apart, so `Review` and `Reviews` collide. */
const stem = (title: string) => title.toLowerCase().replace(/s$/u, '')

describe('panel titles in a menu of views', () => {
  it.effect('a view of one thread reads "Thread …", and no two offered views differ only by a plural (owner, 2026-12-18)', () =>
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
      const review = titles.find(entry => entry.id === 'review')
      assert.strictEqual(review?.title, 'Thread review')
      assert.isUndefined(
        titles.find(entry => entry.id === 'reviews'),
        'a review waiting for a person is a card, not a view',
      )
      assert.isUndefined(
        titles.find(entry => entry.id === 'thread'),
        'the thread view is no work surface, so it never sits beside Threads',
      )
    }),
  )
})
