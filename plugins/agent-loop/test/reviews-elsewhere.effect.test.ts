// @vitest-environment happy-dom
import { Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { threadsCreate } from '@notrecode/threads/contracts'
import { IslandInstance, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { questionsAsk } from '../src/question-contracts.ts'
import { Reviews } from '../src/ui/reviews.ts'
import { scratch, session } from './harness.ts'

/**
 * The end screen of the Visual reviews tab lists the reviews other threads wait on (the owner, 29 December: "i dont see
 * the older ones here"): a press opens one in the tab, "Open the next visual review" goes on through them, and two tabs on one
 * page each keep their own place.
 */

const alice = human('alice')
const Stored = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))
const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const connection = (kernel: KernelShape) =>
  KernelClient.of({
    participant: alice.participant,
    invoke: (operation, input) => kernel.invoke(operation, input).pipe(withInvocation(alice)),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input).pipe(withInvocation(alice)),
    stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, alice)),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/** A thread with two reviews that wait, named after it. */
const reviewed = Effect.fn('test thread with two reviews')(function* (kernel: KernelShape, title: string) {
  const thread = yield* kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))
  const shot = yield* Effect.flatMap(
    kernel.invokeEncoded('artifacts.put', { base64: btoa(`${atob(picture)}${title}`), name: `${title}.png` }).pipe(withInvocation(alice)),
    Stored,
  )
  for (const which of ['first', 'second'])
    yield* kernel
      .invoke(questionsAsk, {
        threadId: thread.id,
        questions: [{ question: `${title}, ${which}?`, review: { changes: [{ title: `${title} ${which}`, after: shot.id }] } }],
      })
      .pipe(withInvocation(agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread: thread.id } })))

  return thread.id
})

const panelBody = (instance: string, params: Readonly<Record<string, string>>) =>
  Reviews.pipe(
    Component.provide([
      Layer.succeed(IslandParams, IslandParams.of(params)),
      Layer.succeed(IslandInstance, IslandInstance.of({ id: instance, live: () => true })),
    ]),
  )

const HostMessage = UiSchema.TaggedEnum({ Emitted: {} })

/** A thread with nothing to review. */
const quiet = (kernel: KernelShape, title: string) =>
  kernel.invoke(threadsCreate, { title }).pipe(
    withInvocation(alice),
    Effect.map(thread => thread.id),
  )

const twoPanels = (one: string, other: string) => {
  const left = panelBody('p8', { thread: one })
  const right = panelBody('p9', { thread: other })
  return Html.component({ name: 'TwoReviewsPanels', model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { Emitted: $ => $ },
    view: h =>
      h.div.children(
        h.section.attr('data-panel', 'p8').children(left(h, { key: 'p8', props: {}, onEmit: () => HostMessage.Emitted() })),
        h.section.attr('data-panel', 'p9').children(right(h, { key: 'p9', props: {}, onEmit: () => HostMessage.Emitted() })),
      ),
  })
}

/** Resolves once `predicate` holds for `element`: the panels' Commands answer on their own fibers. */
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

const mounted = Effect.fn('two panels mounted')(function* (kernel: KernelShape, one: string, other: string) {
  const element = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement('div'))),
    created => Effect.sync(() => created.remove()),
  )
  yield* BrowserHost.mountEffect(twoPanels(one, other), {}, element, { head: false }).pipe(Effect.provideService(KernelClient, connection(kernel)))

  const inPanel = (panel: string, selector: string) => element.querySelector<HTMLElement>(`[data-panel="${panel}"] ${selector}`)
  const others = (panel: string) => [...element.querySelectorAll<HTMLElement>(`[data-panel="${panel}"] [data-reviews-other]`)].map(row => row.textContent ?? '')
  const titleOf = (panel: string) => inPanel(panel, '[data-review-title]')?.textContent ?? ''
  const placeOf = (panel: string) => inPanel(panel, '[data-review-all]')?.textContent ?? ''
  return { element, inPanel, others, titleOf, placeOf }
})

describe('the end screen of the Visual reviews tab', () => {
  it.live('lists the reviews other threads wait on, and opens them one after the other', () =>
    Effect.gen(function* () {
      const { home, workspace } = yield* scratch
      yield* session(
        { home, workspace, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const machines = yield* quiet(kernel, 'Machines')
          const docs = yield* quiet(kernel, 'Docs')
          yield* reviewed(kernel, 'Settings')
          const { element, inPanel, others, titleOf, placeOf } = yield* mounted(kernel, machines, docs)
          yield* settled(element, () => others('p8').length === 2 && others('p9').length === 2)
          assert.include(inPanel('p8', '[data-reviews-others]')?.textContent ?? '', 'In other threads')
          assert.deepStrictEqual(others('p8'), ['Settings, first?Settings · 1 picture', 'Settings, second?Settings · 1 picture'])
          assert.include(inPanel('p8', '[data-reviews-end]')?.textContent ?? '', 'No visual review waits in this thread')

          // A press opens that one in this tab; the other tab stays on its end screen.
          inPanel('p8', '[data-reviews-other]')?.click()
          yield* settled(element, () => titleOf('p8') !== '')
          assert.include(titleOf('p8'), 'Settings first')
          assert.strictEqual(placeOf('p8'), 'Visual review 1 of 2', 'its place in the list across threads, not in this sitting of one')
          assert.strictEqual(titleOf('p9'), '')
          assert.strictEqual(others('p9').length, 2)

          // "Open the next visual review" goes on through those of the other threads.
          inPanel('p9', '[data-reviews-next]')?.click()
          yield* settled(element, () => titleOf('p9') !== '')
          assert.include(titleOf('p9'), 'Settings first')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('across threads, the tab is named for what it shows, and an opened review says its place among them', () =>
    Effect.gen(function* () {
      const { home, workspace } = yield* scratch
      yield* session(
        { home, workspace, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* reviewed(kernel, 'Settings')
          const element = yield* Effect.acquireRelease(
            Effect.sync(() => document.body.appendChild(document.createElement('div'))),
            created => Effect.sync(() => created.remove()),
          )
          yield* BrowserHost.mountEffect(
            Html.component({ name: 'OneReviewsPanel', model: Schema.Null, message: HostMessage }).make({
              init: () => null,
              update: { Emitted: $ => $ },
              view: h => h.section.attr('data-panel', 'p7').children(panelBody('p7', {})(h, { key: 'p7', props: {}, onEmit: () => HostMessage.Emitted() })),
            }),
            {},
            element,
            { head: false },
          ).pipe(Effect.provideService(KernelClient, connection(kernel)))
          const inPanel = (selector: string) => element.querySelector<HTMLElement>(`[data-panel="p7"] ${selector}`)
          yield* settled(element, () => element.querySelectorAll('[data-reviews-other]').length === 2)
          assert.include(inPanel('[data-reviews-end] h2, [data-reviews-end] h3')?.textContent ?? '', 'Visual reviews', 'not "No thread" over a list of reviews')
          assert.notInclude(inPanel('[data-reviews-end]')?.textContent ?? '', 'No thread')

          element.querySelectorAll<HTMLElement>('[data-reviews-other]').item(1).click()
          yield* settled(element, () => (inPanel('[data-review-all]')?.textContent ?? '') !== '')
          assert.strictEqual(inPanel('[data-review-all]')?.textContent, 'Visual review 2 of 2')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
