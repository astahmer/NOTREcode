// @vitest-environment happy-dom
import { Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { IslandInstance, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { leftoversList } from '../src/contracts.ts'
import { LeftoversPanel } from '../src/ui/panel.ts'

/**
 * The Leftovers panel as the layout hosts it: the thread a Clean-up card opened it with reaches the read, and the address
 * bar then carries it. The scenes in `panel.effect.test.ts` start after that step, so they cannot hold this claim.
 */

const HostMessage = UiSchema.TaggedEnum({ Emitted: {} })

const panelBody = (instance: string, params: Readonly<Record<string, string>>) =>
  LeftoversPanel.pipe(
    Component.provide([
      Layer.succeed(IslandParams, IslandParams.of(params)),
      Layer.succeed(IslandInstance, IslandInstance.of({ id: instance, live: () => true })),
    ]),
  )

const twoPanels = () => {
  const narrowed = panelBody('p8', { thread: 't1' })
  const whole = panelBody('p9', {})
  return Html.component({ name: 'TwoLeftoversPanels', model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { Emitted: $ => $ },
    view: h =>
      h.div.children(
        h.section.attr('data-panel', 'p8').children(narrowed(h, { key: 'p8', props: {}, onEmit: () => HostMessage.Emitted() })),
        h.section.attr('data-panel', 'p9').children(whole(h, { key: 'p9', props: {}, onEmit: () => HostMessage.Emitted() })),
      ),
  })
}

const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

describe('the Leftovers panel opened with a thread', () => {
  it.live('reads that thread only and names it in the address bar; the panel beside it shows the whole installation', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const read: Array<string | null> = []
      const ledger = definePlugin({
        id: 'fixed-ledger',
        version: '0.0.0',
        operations: [leftoversList],
        setup: Effect.succeed([
          contribute(leftoversList).impl({
            name: 'fixed',
            run: input =>
              Effect.sync(() => {
                read.push(input.thread ?? null)
                return { items: [], kinds: [], overBudget: [], asOf: 1, cached: false }
              }),
          }),
        ]),
      })
      const kernel = yield* makeKernel([ledger], {})
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: (operation, input) => kernel.invoke(operation, input),
        invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
        stream: (operation, input) => kernel.stream(operation, input),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      yield* BrowserHost.mountEffect(twoPanels(), {}, element, { head: false }).pipe(Effect.provideService(KernelClient, client))
      const text = (panel: string) => element.querySelector(`[data-panel="${panel}"]`)?.textContent ?? ''
      yield* settled(element, () => text('p8').includes('This thread has nothing to clean up.') && text('p9').includes('Nothing left over.'))

      assert.isNotNull(element.querySelector('[data-panel="p8"] [data-leftovers-thread="t1"]'))
      assert.isNull(element.querySelector('[data-panel="p9"] [data-leftovers-thread]'))
      assert.sameMembers(read, ['t1', null], 'one read each: a panel opened for a thread never scans the whole installation first')
      const address = new URLSearchParams(globalThis.location.search)
      assert.strictEqual(address.get('p.leftovers.p8.thread'), 't1')
      assert.isNull(address.get('p.leftovers.p9.thread'))
    }).pipe(Effect.scoped),
  )
})
