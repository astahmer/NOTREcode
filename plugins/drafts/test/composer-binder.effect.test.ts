// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { slotCatalog } from '@notrecode/runtime-contracts/slot-catalog'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect } from 'effect'
import { makeDraftsPlugin } from '../src/plugin.ts'
import { composerBinder } from '../src/ui-metadata.ts'
import { BinderMessage, ComposerBinderNoDeps, Configure, SharedDraft } from '../src/ui/composer-binder.ts'
import { database } from './harness.ts'

/**
 * The shared composer as the drafts plugin's own item (`thread.composer.binder`): the composer draws the slot inside its
 * form and imports nothing of drafts; the item binds the field of the form it is drawn in. The binding itself (presence
 * gate, CRDT, carets) is proven in `composer-cursors.test.ts`.
 */

/** The layout's place in a real kernel: it registers `ui.contributions`, and every plugin adds its entries to it. */
const uiBase = definePlugin({
  id: 'ui-base',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const draftsEntries = (options: Parameters<typeof makeDraftsPlugin>[0]) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([uiBase, makeDraftsPlugin(options)])

    return (yield* kernel.invoke(uiContributions, {})).filter(entry => entry.plugin === 'drafts')
  })

describe('the shared composer binder', () => {
  it.effect('contributes the composer binder slot item, and none while the composer may not be shared', () =>
    Effect.gen(function* () {
      assert.isTrue(slotCatalog.some(entry => entry.name === composerBinder.slot))
      const shared = yield* draftsEntries({})
      assert.deepStrictEqual(
        shared.map(entry => (entry._tag === 'SlotItem' ? [entry.slot, entry.id, entry.source] : entry._tag)),
        [['thread.composer.binder', 'drafts.composer-binder', { _tag: 'Island', module: '@notrecode/drafts/ui/composer-binder' }]],
      )
      assert.deepStrictEqual(yield* draftsEntries({ composer: 'off' }), [], 'composer off: the page never polls presence')
    }).pipe(Effect.provide(database)),
  )

  it.effect('scene: draws the caret host and binds nothing until the slot names a thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ComposerBinderNoDeps, {})
      s.expect(Locator.attr('data-part', 'composer-cursors'))
        .toHaveAttribute('aria-hidden', 'true')
        .expect(Locator.attr('data-thread', 'thread-a'))
        .toBeAbsent()
        // A slot with no thread answers the empty id: still nothing to bind.
        .resolve(Configure, BinderMessage.Configured({ threadId: '' }))
        .expect(Locator.attr('data-part', 'composer-cursors'))
        .toHaveAttribute('data-thread', false)
    }),
  )

  it.effect('scene: two composers each bind their own thread, and one binding leaves the other alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(ComposerBinderNoDeps, {})
      const second = yield* HtmlScene.make(ComposerBinderNoDeps, {})
      first
        .resolve(Configure, BinderMessage.Configured({ threadId: 'thread-a' }))
        .expectMount(SharedDraft({ threadId: 'thread-a' }))
        .expect(Locator.attr('data-part', 'composer-cursors'))
        .toHaveAttribute('data-thread', 'thread-a')
      second
        .expect(Locator.attr('data-thread', 'thread-a'))
        .toBeAbsent()
        .resolve(Configure, BinderMessage.Configured({ threadId: 'thread-b' }))
        .expectMount(SharedDraft({ threadId: 'thread-b' }))
        .expect(Locator.attr('data-part', 'composer-cursors'))
        .toHaveAttribute('data-thread', 'thread-b')
      first.expect(Locator.attr('data-part', 'composer-cursors')).toHaveAttribute('data-thread', 'thread-a')
    }),
  )
})
