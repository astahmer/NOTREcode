// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { threadsCreate } from '@notrecode/threads/contracts'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Stream } from 'effect'
import { artifactsPut } from '../src/contracts.ts'
import { ArtifactRenderCard } from '../src/ui/render-card.ts'
import { alice, artifactsKernel, scratch } from './harness.ts'

/** A page connection to `kernel` that counts the operations it invokes. */
const countingClient = (kernel: KernelShape, calls: Array<string>) =>
  KernelClient.of({
    participant: alice.participant,
    invoke: (operation, input) => Effect.suspend(() => (calls.push(operation.id), kernel.invoke(operation, input))),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
    stream: (operation, input) => kernel.stream(operation, input),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/** Resolves once `predicate` holds for `element`: the card's Command answers on its own fiber. */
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

describe('the page card reads', () => {
  // 2026-12-18: each card read the thread's last 200 messages (up to 4.5 MB an answer) to find the result the timeline
  // already hands it as the slot's `output`.
  it.live('a finished call draws from the result the slot hands it, without reading the thread', () =>
    Effect.gen(function* () {
      const kernel = yield* artifactsKernel({ scratch: yield* scratch })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Release notes' })
      const stored = yield* kernel.invoke(artifactsPut, { text: '<h1>Notes</h1>', mediaType: 'text/html', name: 'notes.html', thread: thread.id })
      const calls: Array<string> = []
      const params = {
        threadId: thread.id,
        callId: 'call-1',
        input: '{}',
        output: JSON.stringify({ id: stored.id, mediaType: 'text/html', name: 'notes.html' }),
        isError: 'false',
      }

      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const card = ArtifactRenderCard.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of(params))]))
      yield* BrowserHost.mountEffect(card, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, countingClient(kernel, calls)))
      yield* settled(element, () => element.querySelector('[data-artifact-card]:not([data-artifact-card="loading"])') !== null)

      assert.strictEqual(element.querySelector('[data-artifact-card]')?.getAttribute('data-artifact-card'), 'html')
      assert.deepStrictEqual(calls, ['artifacts.get'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
