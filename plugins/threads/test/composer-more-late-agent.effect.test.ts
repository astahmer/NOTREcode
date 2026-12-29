// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema, Stream } from 'effect'
import { ComposerMore } from '../src/ui/composer-more-component.ts'

/**
 * The agent chip of a new thread is another plugin's and can be drawn after the composer's ⋯ menu. The menu must look
 * again until an entry is offered, or the button stays away on a phone, the one way there to choose the agent.
 */
if (typeof HTMLElement.prototype.showPopover !== 'function') {
  Object.defineProperty(HTMLElement.prototype, 'showPopover', { configurable: true, value: () => undefined })
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', { configurable: true, value: () => undefined })
}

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

const HostMessage = UiSchema.TaggedEnum({ Emitted: {} })

const newThread = () =>
  Html.component({ name: 'NewThreadMenu', model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { Emitted: $ => $ },
    view: h =>
      h.section
        .attr('data-thread-panel', 'p1')
        .attr('data-thread-empty', 'true')
        .children(ComposerMore(h, { key: 'more-p1', props: { id: 'composer-more-p1', threadId: '', folderId: 'folder-p1' } })),
  })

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

describe('the composer ⋯ menu of a new thread', () => {
  it.live('draws its ⋯ once a folded agent chip arrives after the menu was drawn', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([])
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(newThread(), {}, element, { head: false }).pipe(Effect.provideService(KernelClient, connection(kernel)))
      // The read at mount finds nothing folded yet, and the menu goes: only a late entry brings it back.
      yield* settled(element, () => element.querySelector('#composer-more-p1') === null).pipe(Effect.timeout('2 seconds'))
      const panel = element.querySelector('[data-thread-panel="p1"]')
      assert.instanceOf(panel, HTMLElement)
      if (panel === null) return
      const chip = document.createElement('button')
      chip.setAttribute('data-thread-tools', '')
      chip.setAttribute('data-agent-default', '')
      chip.setAttribute('data-control', 'p1-agent')
      chip.setAttribute('hidden', '')
      const label = document.createElement('span')
      label.setAttribute('data-part', 'tools-label')
      chip.append(label)
      panel.append(chip)
      yield* Effect.promise(() => Promise.resolve())
      label.textContent = 'Agent'
      const trigger = yield* settled(element, () => element.querySelector('#composer-more-p1') !== null).pipe(
        Effect.timeoutOption('2 seconds'),
        Effect.map(() => element.querySelector<HTMLButtonElement>('#composer-more-p1')),
      )
      assert.instanceOf(trigger, HTMLButtonElement, 'the ⋯ is drawn once the agent chip is folded out of the row')
    }).pipe(Effect.scoped),
  )
})
