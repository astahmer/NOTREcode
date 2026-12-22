// @vitest-environment happy-dom
import { Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { IslandInstance, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { type UsageRecordInput, usageRecord } from '@notrecode/runtime-contracts/usage'
import { memoryUsageStore } from '../src/usage-store.ts'
import { usagePlugin } from '../src/usage-plugin.ts'
import { ThreadMeter } from '../src/ui/thread-meter.ts'

/**
 * Two threads side by side, each with its composer's meter line (AGENTS.md, writing plugins rule 7): each meter reads
 * its own panel's `threadId`. Built once and shared, the second meter's `LoadUsage` read the first panel's params and
 * drew the first thread's figures.
 */

const call = (thread: string): UsageRecordInput => ({
  provider: 'scripted',
  model: 'small',
  inputTokens: 100,
  outputTokens: 20,
  cachedTokens: 40,
  cacheWriteTokens: 0,
  costMicros: 1_500,
  measured: true,
  thread,
})

const connection = (kernel: KernelShape) =>
  KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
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

/** A meter as the composer's slot provides it: its params and its panel id. */
const meterIn = (instance: string, threadId: string) =>
  ThreadMeter.pipe(
    Component.provide([
      Layer.succeed(IslandParams, IslandParams.of({ threadId })),
      Layer.succeed(IslandInstance, IslandInstance.of({ id: instance, live: () => true })),
    ]),
  )

const HostMessage = UiSchema.TaggedEnum({ Emitted: {} })

const twoMeters = () => {
  const first = meterIn('p1', 'th-1')
  const second = meterIn('p2', 'th-2')
  return Html.component({ name: 'TwoThreadMeters', model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { Emitted: $ => $ },
    view: h =>
      h.div.children(
        h.section.attr('data-panel', 'p1').children(first(h, { key: 'p1', props: {}, onEmit: () => HostMessage.Emitted() })),
        h.section.attr('data-panel', 'p2').children(second(h, { key: 'p2', props: {}, onEmit: () => HostMessage.Emitted() })),
      ),
  })
}

/** Resolves once `predicate` holds for `element`: the meters' Commands answer on their own fibers. */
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

const statsIn = (element: Element, panel: string) => element.querySelector(`[data-panel="${panel}"] [data-meter="stats"]`)?.textContent ?? ''

describe('two thread meters on one page', () => {
  it.live("each meter reads its own thread's figures", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      yield* kernel.invoke(usageRecord, call('th-1'))
      yield* kernel.invoke(usageRecord, call('th-2'))
      yield* kernel.invoke(usageRecord, call('th-2'))
      yield* kernel.invoke(usageRecord, call('th-2'))

      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(twoMeters(), {}, element, { head: false }).pipe(Effect.provideService(KernelClient, connection(kernel)))
      yield* settled(element, () => statsIn(element, 'p1') !== '' && statsIn(element, 'p2') !== '')

      assert.strictEqual(statsIn(element, 'p1'), '1 step')
      assert.strictEqual(statsIn(element, 'p2'), '3 steps', 'the second meter reads th-2, not the first panel’s th-1')
    }).pipe(Effect.scoped, Effect.provide(memoryUsageStore)),
  )
})
