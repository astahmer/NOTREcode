// @vitest-environment happy-dom
import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { Deferred, Effect, Schema } from 'effect'
import { type Body, createRegistry, slotItemKey } from '../src/ui/body.ts'
import { appeared, emptyDocument, labelBody, layoutHost, mounted } from './ui-host.ts'

/** `slots.test.ts` on the Effect UI layout part: the same slot budgets, drawn by the part's view in a scene. */

type Fold = {
  readonly wide: number
  readonly phone: number
  readonly part: 'shown' | 'folded'
  readonly pinnedShown?: number
  readonly placement?: 'bar' | 'menu'
}

/** The thread header's budget as the shell declares it: five in the bar on a wide page, none on a phone. */
const header = { wide: 5, phone: 0 }

const testSlot = (
  name: string,
  options: {
    readonly item?: string
    readonly phone?: boolean
    readonly ranks?: ReadonlyArray<number>
    readonly fold?: Fold
    readonly pinned?: ReadonlyArray<number>
    readonly menu?: ReadonlyArray<number>
    readonly bar?: ReadonlyArray<number>
  } = {},
) =>
  Effect.gen(function* () {
    const registry = createRegistry<IslandParams>()
    for (const rank of options.ranks ?? [5, 1, 4, 2, 3]) {
      const item = {
        slot: name,
        id: `item-${rank}`,
        rank,
        before: rank === 4 ? ['item-3'] : [],
        pinned: options.pinned?.includes(rank) === true,
        body: () => Promise.resolve(labelBody(`${rank}`)),
      }
      const placement = options.menu?.includes(rank) === true ? 'menu' : options.bar?.includes(rank) === true ? 'bar' : undefined
      registry.registerSlotItem(placement === undefined ? item : { ...item, placement })
    }
    const keys = registry.slotItems(name).map(slotItemKey)
    yield* Effect.promise(() => Promise.all(keys.map(registry.load)))
    const every = { name, input: {}, fold: options.fold }
    const slot = options.item === undefined ? every : { ...every, item: options.item }
    const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument }, { slot })
    const s = yield* HtmlScene.make(Host, {})

    return s.given({ ...part.layoutInit().model, loaded: keys, phone: options.phone ?? false })
  })

const item = (rank: number) => Locator.attr('data-wb-slot-item', `item-${rank}`)

describe('slot item when', () => {
  // plugin-ui-kit S7: the layout reads `when` from the slot's input, so an item that holds no answer for it never loads.
  it.effect('leaves out an item whose when does not hold for the slot input, without loading its body', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      let hiddenLoads = 0
      registry.registerSlotItem({ slot: 'plugin.row', id: 'item-1', when: [{ param: 'mode', equals: 'wide' }], body: () => Promise.resolve(labelBody('1')) })
      registry.registerSlotItem({
        slot: 'plugin.row',
        id: 'item-2',
        when: [{ param: 'threadId', not: '' }],
        body: () => {
          hiddenLoads += 1
          return Promise.resolve(labelBody('2'))
        },
      })
      const shownKey = slotItemKey({ slot: 'plugin.row', id: 'item-1' })
      yield* Effect.promise(() => registry.load(shownKey))
      const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument }, { slot: { name: 'plugin.row', input: { mode: 'wide' } } })
      const s = yield* HtmlScene.make(Host, {})
      s.given({ ...part.layoutInit().model, loaded: [shownKey] })
      s.expect(item(1)).toExist().expect(item(2)).toBeAbsent()
      assert.strictEqual(hiddenLoads, 0)
    }),
  )

  // M36: the solo Share stands in for the invitations plugin's own. Where that plugin serves, the stand-in is not drawn
  // and its body never loads, so a shared home pays no `sharing.status` read per thread page.
  it.effect('leaves out an item while an operation in its unlessServed is served, without loading its body', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>({ servesAny: pageOperations.servesAny })
      let standInLoads = 0
      registry.registerSlotItem({ slot: 'plugin.row', id: 'item-1', body: () => Promise.resolve(labelBody('1')) })
      registry.registerSlotItem({
        slot: 'plugin.row',
        id: 'item-2',
        unlessServed: ['invites.create'],
        body: () => {
          standInLoads += 1
          return Promise.resolve(labelBody('2'))
        },
      })
      const shown = slotItemKey({ slot: 'plugin.row', id: 'item-1' })
      const standIn = slotItemKey({ slot: 'plugin.row', id: 'item-2' })
      yield* Effect.promise(() => registry.load(shown))
      const scene = (served: ReadonlySet<string>, loaded: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          pageOperations.provide(served)
          const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument }, { slot: { name: 'plugin.row', input: {} } })
          const s = yield* HtmlScene.make(Host, {})

          return s.given({ ...part.layoutInit().model, loaded })
        })
      ;(yield* scene(new Set(['invites.create', 'threads.list']), [shown])).expect(item(1)).toExist().expect(item(2)).toBeAbsent()
      assert.strictEqual(standInLoads, 0, 'a shared home never loads the stand-in')
      // A solo home: the invitations plugin is off, so the stand-in is drawn.
      yield* Effect.promise(() => registry.load(standIn))
      ;(yield* scene(new Set(['threads.list']), [shown, standIn])).expect(item(1)).toExist().expect(item(2)).toExist()
      pageOperations.provide(null)
    }),
  )

  // The thread's ⋯ (2026-12-23): a chip whose code came after the menu opened pushed every entry down under the pointer.
  it.effect('asks for the code of an item only the menu draws while the bar shows, and draws nothing for it', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      const asked = yield* Deferred.make<void>()
      const body = () => {
        Deferred.doneUnsafe(asked, Effect.void)
        return Promise.resolve(labelBody('1'))
      }
      registry.registerSlotItem({ slot: 'plugin.row', id: 'item-1', placement: 'menu', body })
      const slot = { name: 'plugin.row', input: {}, fold: { wide: 5, phone: 0, part: 'shown' as const } }
      const element = yield* mounted({ registry, defaultDocument: emptyDocument }, undefined, { slot })
      yield* Deferred.await(asked)
      assert.isNull(element.querySelector('[data-wb-slot-item="item-1"]'), 'the bar draws nothing for it')
    }),
  )

  // The thread header's `context`: folding the context column changes it, and a param change mounts every chip again.
  it.effect("reads `when` from the slot's when facts too, which never reach the item's params", () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registry.registerSlotItem({ slot: 'plugin.row', id: 'item-1', when: [{ param: 'context', equals: 'folded' }], body: () => Promise.resolve(paramsBody) })
      const key = slotItemKey({ slot: 'plugin.row', id: 'item-1' })
      yield* Effect.promise(() => registry.load(key))
      const slot = { name: 'plugin.row', input: { threadId: 't1' }, when: { context: 'folded' } }
      const element = yield* mounted({ registry, defaultDocument: emptyDocument }, undefined, { slot })
      const drawn = yield* appeared(element, '[data-wb-slot-item="item-1"] [data-params]:not([data-params=""])')
      assert.strictEqual(drawn.getAttribute('data-params'), JSON.stringify({ threadId: 't1' }))
    }),
  )
})

const ParamsMessage = UiSchema.TaggedEnum({ Read: { params: Schema.String } })

class ReadParams extends Command.Service<ReadParams>()('test/ReadParams', { args: {}, success: ParamsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(ParamsMessage.Read({ params: JSON.stringify(params) }))
    }),
  )
}

/** A body that draws the params the layout gave it (`IslandParams`). */
const paramsBody: Body<IslandParams> = {
  component: Html.component({ name: 'ParamsBody', model: Schema.String, message: ParamsMessage, events: IslandEvents })
    .make({
      init: $ => $.set('').run(ReadParams.make()),
      update: { Read: ($, { params }) => $.set(params) },
      view: (h, params) => h.p.attr('data-params', params).children(params),
    })
    .pipe(Component.provide([ReadParams.layer], { local: true })),
  events: IslandEvents,
}

describe('docked slot budgets', () => {
  // The bar draws the items within the budget, by rank; the host's own menu draws the rest (the thread header's ⋯).
  it.effect('splits a budgeted slot into the items within the budget and the folded rest, by rank', () =>
    Effect.gen(function* () {
      const ranks = [7, 1, 6, 4, 2, 5, 3]
      const shown = yield* testSlot('thread.header.actions', { ranks, fold: { ...header, part: 'shown' } })
      for (const rank of [1, 2, 3, 4, 5]) shown.expect(item(rank)).toExist()
      shown.expect(item(6)).toBeAbsent().expect(item(7)).toBeAbsent()
      const folded = yield* testSlot('thread.header.actions', { ranks, fold: { ...header, part: 'folded' } })
      folded.expect(item(6)).toExist().expect(item(7)).toExist().expect(item(5)).toBeAbsent()
    }),
  )

  // A phone's header folds every item but a pinned one, which stays drawn and takes none of the budget.
  it.effect('folds every item on a phone but a pinned one', () =>
    Effect.gen(function* () {
      const shown = yield* testSlot('thread.header.actions', { phone: true, pinned: [4], fold: { ...header, part: 'shown' } })
      shown.expect(item(4)).toExist().expect(item(1)).toBeAbsent().expect(item(5)).toBeAbsent()
      const folded = yield* testSlot('thread.header.actions', { phone: true, pinned: [4], fold: { ...header, part: 'folded' } })
      for (const rank of [1, 2, 3, 5]) folded.expect(item(rank)).toExist()
      folded.expect(item(4)).toBeAbsent()
    }),
  )

  // The priority+ bar of GitHub's and Linear's phone headers: pinned items the host measured no room for move into its
  // menu, by rank, instead of wrapping onto a line the bar clips; the bar keeps each mounted in a hidden marker naming it.
  it.effect('folds the pinned items past the room the host measured, leaving a marker for each in the bar', () =>
    Effect.gen(function* () {
      const fold = { ...header, pinnedShown: 1 }
      const shown = yield* testSlot('thread.header.actions', { phone: true, pinned: [2, 4], fold: { ...fold, part: 'shown' } })
      shown.expect(item(2)).toExist().expect(item(4)).toBeAbsent().expect(Locator.attr('data-wb-slot-spilled', 'item-4')).toExist()
      const folded = yield* testSlot('thread.header.actions', { phone: true, pinned: [2, 4], fold: { ...fold, part: 'folded' } })
      folded.expect(item(4)).toExist().expect(item(2)).toBeAbsent()
      const wide = yield* testSlot('thread.header.actions', { pinned: [2, 4], fold: { ...fold, part: 'shown' } })
      wide.expect(item(4)).toExist().expect(Locator.attr('data-wb-slot-spilled', 'item-4')).toBeAbsent()
    }),
  )

  // Owner round 38: VS Code's editor title draws its `navigation` group and puts the rest in its `…`. An item placed in
  // the menu folds on every width and takes none of the budget, so the bar keeps room for what carries news.
  it.effect('folds an item placed in the menu on a wide page too, and gives its budget slot to the next item', () =>
    Effect.gen(function* () {
      const ranks = [7, 1, 6, 4, 2, 5, 3]
      const shown = yield* testSlot('thread.header.actions', { ranks, menu: [1, 2], fold: { ...header, part: 'shown' } })
      for (const rank of [3, 4, 5, 6, 7]) shown.expect(item(rank)).toExist()
      shown.expect(item(1)).toBeAbsent().expect(item(2)).toBeAbsent()
      const folded = yield* testSlot('thread.header.actions', { ranks, menu: [1, 2], fold: { ...header, part: 'folded' } })
      folded.expect(item(1)).toExist().expect(item(2)).toExist().expect(item(3)).toBeAbsent()
      // A pinned item placed in the menu is in the menu: the placement is the plugin's word for every width.
      const phone = yield* testSlot('thread.header.actions', { phone: true, pinned: [4], menu: [4], fold: { ...header, part: 'shown' } })
      phone.expect(item(4)).toBeAbsent()
    }),
  )

  // The council's rule (owner round 38): a plugin's header action defaults to the menu and earns the bar by declaring it;
  // a pinned item that declares nothing stays in the bar.
  it.effect('folds every item of a menu-default slot but those placed in the bar and the pinned ones', () =>
    Effect.gen(function* () {
      const fold = { ...header, placement: 'menu' as const }
      const shown = yield* testSlot('thread.header.actions', { bar: [2, 5], pinned: [4], fold: { ...fold, part: 'shown' } })
      shown.expect(item(2)).toExist().expect(item(5)).toExist().expect(item(4)).toExist()
      shown.expect(item(1)).toBeAbsent().expect(item(3)).toBeAbsent()
      const folded = yield* testSlot('thread.header.actions', { bar: [2, 5], pinned: [4], fold: { ...fold, part: 'folded' } })
      folded.expect(item(1)).toExist().expect(item(3)).toExist().expect(item(2)).toBeAbsent()
      // A phone with one free place gives it to the first bar item, and folds the next.
      const phone = yield* testSlot('thread.header.actions', { phone: true, bar: [2, 5], pinned: [4], fold: { ...fold, phone: 1, part: 'shown' } })
      phone.expect(item(2)).toExist().expect(item(4)).toExist().expect(item(5)).toBeAbsent()
    }),
  )

  // Owner round 9: the status bar folded the chips that draw nothing at rest. A slot with no budget draws every item.
  it.effect('draws every item of a slot that declares no budget, on a wide page and a phone', () =>
    Effect.gen(function* () {
      const ranks = [7, 1, 6, 4, 2, 5, 3]
      const s = yield* testSlot('statusbar.items', { ranks })
      for (const rank of ranks) s.expect(item(rank)).toExist()
      const phone = yield* testSlot('statusbar.items', { ranks, phone: true })
      phone.expect(item(7)).toExist()
    }),
  )

  it.effect('draws only the selected item of a slot', () =>
    Effect.gen(function* () {
      const selected = yield* testSlot('thread.header.actions', { item: 'item-5' })
      selected.expect(item(5)).toExist().expect(item(1)).toBeAbsent()
    }),
  )
})
