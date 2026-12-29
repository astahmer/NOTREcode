// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { sharedPanelsPlugin } from '@notrecode/shared-panels'
import { threadsCreate } from '@notrecode/threads/contracts'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Exit, Layer, Scope, Stream } from 'effect'
import { makeDevice } from '../../shared-panels/test/device.ts'
import { artifactsPut } from '../src/contracts.ts'
import { ArtifactRenderCard } from '../src/ui/render-card.ts'
import { alice, artifactsKernel, scratch } from './harness.ts'

/** `client`, with the id of every operation it is asked for in `calls`. */
const counting = (client: typeof KernelClient.Service, calls: Array<string>) =>
  KernelClient.of({
    ...client,
    invoke: (operation, input) => Effect.suspend(() => (calls.push(operation.id), client.invoke(operation, input))),
    stream: (operation, input) => Stream.suspend(() => (calls.push(operation.id), client.stream(operation, input))),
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

const checklist = '<!doctype html><html><head><META NAME="Notre-Page" content="trip"></head><body>Checklist</body></html>'
const drawn = '[data-artifact-card]:not([data-artifact-card="loading"])'

/** A thread with one stored page, and the card of the call that stored it, mounted on a device. */
const mountCard = Effect.fnUntraced(function* (text: string, providers: ReadonlyArray<ReturnType<typeof sharedPanelsPlugin>> = []) {
  const kernel = yield* artifactsKernel({ scratch: yield* scratch, providers })
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Release notes' }).pipe(withInvocation(alice))
  const stored = yield* kernel.invoke(artifactsPut, { text, mediaType: 'text/html', name: 'notes.html', thread: thread.id }).pipe(withInvocation(alice))
  const device = yield* makeDevice(kernel)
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
  const scope = yield* Effect.acquireRelease(Scope.make(), made => Scope.close(made, Exit.void))
  const card = ArtifactRenderCard.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of(params))]))
  yield* BrowserHost.mountEffect(card, {}, element, { head: false }).pipe(
    Effect.provideService(KernelClient, counting(device.client, calls)),
    Scope.provide(scope),
  )
  yield* settled(element, () => element.querySelector(drawn) !== null)

  return { element, calls, device, unmount: Scope.close(scope, Exit.void) }
})

const press = (element: Element, selector: string) =>
  Effect.sync(() => {
    const button = element.querySelector(selector)
    if (!(button instanceof HTMLElement)) throw new Error(`no ${selector} to press`)
    button.click()
  })

describe('the page card reads', () => {
  // 2026-12-18: each card read the thread's last 200 messages (up to 4.5 MB an answer) to find the result the timeline
  // already hands it as the slot's `output`.
  it.live('a finished call draws from the result the slot hands it, without reading the thread or following anything', () =>
    Effect.gen(function* () {
      // The name in the text of a page is no tag.
      const { element, calls } = yield* mountCard('<h1>Notes</h1><p>notre-page</p>', [sharedPanelsPlugin()])
      assert.strictEqual(element.querySelector('[data-artifact-card]')?.getAttribute('data-artifact-card'), 'html')
      assert.deepStrictEqual(calls, ['artifacts.get'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a page that keeps what people set is followed once, through full screen, until its card goes', () =>
    Effect.gen(function* () {
      const { element, calls, device, unmount } = yield* mountCard(checklist, [sharedPanelsPlugin()])
      yield* device.watching(1)
      yield* press(element, '[data-artifact-open-fullscreen]')
      yield* settled(element, () => element.querySelector('[data-artifact-fullscreen] iframe') !== null)
      yield* press(element, '[data-artifact-close-fullscreen]')
      yield* settled(element, () => element.querySelector('[data-artifact-fullscreen]') === null)
      assert.isNotNull(element.querySelector('figure iframe'))
      assert.isNull(element.querySelector('[data-artifact-notice]'))
      yield* unmount
      yield* device.watching(0)
      assert.lengthOf(
        calls.filter(id => id === 'sharedPanels.watch'),
        1,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('the page still draws while the plugin that keeps it is off, and the card says so without drawing it anew', () =>
    Effect.gen(function* () {
      const { element } = yield* mountCard(checklist)
      const frame = element.querySelector('figure iframe')
      assert.isNotNull(frame)
      yield* settled(element, () => element.querySelector('[data-artifact-notice]') !== null)
      assert.include(element.querySelector('[data-artifact-notice]')?.textContent ?? '', 'notre plugins enable shared-panels')
      assert.strictEqual(element.querySelector('[data-hint-action]')?.textContent, 'Enable shared-panels')
      assert.strictEqual(element.querySelector('figure iframe'), frame)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
