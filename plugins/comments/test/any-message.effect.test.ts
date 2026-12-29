// @vitest-environment happy-dom
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import type { ThreadComments } from '@notrecode/comments/contracts'
import type { Item } from '@notrecode/threads/timeline'
import { Timeline } from '@notrecode/threads/web/timeline-component'
import { type TimelineFacts, timelineChannels } from '@notrecode/threads/web/timeline-facts'
import { type IslandModule } from '@notrecode/web-plugin'
import { OperationDenied } from '@notrecode/kernel/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { Effect, Stream } from 'effect'
import island from '../src/ui/message.ts'
import { messageComments } from '../src/ui-metadata.ts'

/**
 * Multiplayer M31 (plans/work/multiplayer.md section 9, VISION §6 item 30): a person opens a discussion on any message,
 * a person's own as well as an agent's reply. The real timeline is drawn with the real Comment island in its message
 * meta slot; Comment shows on both rows, and the discussion started on the person's message names that message. A
 * commenter only comments: the write is `comments.add`, never a message to the agent.
 */

const items: ReadonlyArray<Item> = [
  {
    _tag: 'User',
    key: 'm1:0',
    messageId: 'm1',
    author: 'sam',
    authorName: undefined,
    text: 'Please make the retry loop configurable',
    steer: undefined,
    files: [],
    quotes: [],
    at: 1_000,
  },
  {
    _tag: 'Prose',
    key: 'm2:0',
    messageId: 'm2',
    author: undefined,
    authorName: undefined,
    text: 'The retry loop now reads its limit from the config.',
    live: false,
    at: 2_000,
    media: {},
    unshown: {},
    sizes: {},
  },
]

const facts: TimelineFacts = {
  scope: '',
  threadId: 't1',
  items,
  earlier: false,
  later: null,
  landing: false,
  jumpedTo: '',
  newestAsked: false,
  opened: 1,
  late: null,
  above: 0,
  below: 0,
  expanded: [],
  thumbs: {},
  unreadable: {},
  files: {},
}

/** A commenter's view of the thread: no comment yet, may comment, may not write in the composer. */
const answer: ThreadComments = { thread: 't1', comments: [], canComment: true, editable: [], canSend: false }

/** The page's connection: the watch answers once, and every call is recorded. */
const connection = (calls: Array<{ readonly operation: string; readonly input: unknown }>) =>
  KernelClient.of({
    participant: { id: 'lee', kind: 'human' },
    invoke: (operation, input) => {
      calls.push({ operation: operation.id, input })
      return Effect.succeed({} as never)
    },
    invokeById: (operation, input) => {
      calls.push({ operation, input })
      return Effect.fail(new OperationDenied({ operationId: operation, by: 'guard', reason: 'not part of this test' }))
    },
    stream: operation => (operation.id === 'comments.watch' ? Stream.concat(Stream.make(answer as never), Stream.never) : Stream.never),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/** Resolves once `predicate` holds of the page: the timeline and its slot islands draw on their own fibers, a little after a mount. */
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

/** Lets the page's fibers run until `done` holds: a call the page makes leaves no mark on the page to wait for. */
const until = (done: () => boolean) => Effect.yieldNow.pipe(Effect.repeat({ until: done }))

const commentOn = (page: Element, turn: 'user' | 'agent', messageId: string) =>
  page.querySelector(`[data-turn="${turn}"][data-message-id="${messageId}"] [data-comments="open"]`)

describe('comments on any message', () => {
  it.live("a commenter opens a discussion on a person's message as on an agent's reply, and it never reaches the agent", () =>
    Effect.gen(function* () {
      const before = slotSource()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      pageSlots.provide({
        ordered: slot => (slot === messageComments.slot ? [{ id: messageComments.id }] : []),
        // SAFETY: the slot source holds islands of any events; this one is the Comment island the page loads at this slot,
        // whose events (`IslandEvents`) the timeline decodes through the module's own `events` codec.
        load: () => Promise.resolve(island as unknown as IslandModule<unknown, never>),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      const page = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const panel = document.body.appendChild(document.createElement('div'))
          panel.setAttribute('data-thread-panel', '')
          return panel
        }),
        created => Effect.sync(() => created.remove()),
      )
      const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
      timelineChannels.of('m31').publish(facts)
      yield* BrowserHost.mountEffect(Timeline, { panel: 'm31' }, page, { head: false }).pipe(Effect.provideService(KernelClient, connection(calls)))
      yield* settled(page, () => commentOn(page, 'user', 'm1') !== null && commentOn(page, 'agent', 'm2') !== null)

      const person = commentOn(page, 'user', 'm1')
      assert.instanceOf(person, HTMLElement)
      person.click()
      yield* settled(page, () => page.querySelector('[data-comments="field"]') !== null)
      assert.strictEqual(page.querySelector('[data-comments-excerpt]')?.textContent, 'Please make the retry loop configurable')
      const field = page.querySelector('[data-comments="field"]')
      assert.instanceOf(field, HTMLTextAreaElement)
      field.value = 'which limit should it default to?'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      yield* until(() => calls.some(call => call.operation === 'comments.add'))

      assert.deepStrictEqual(
        calls.filter(call => call.operation !== 'participants.resolve'),
        [{ operation: 'comments.add', input: { thread: 't1', message: 'm1', text: 'which limit should it default to?' } }],
        "the discussion hangs on the person's message, and nothing is sent to the agent",
      )
    }),
  )
})
