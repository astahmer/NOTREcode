// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { Effect } from 'effect'
import type { SteerStatus, SteerWait } from '@notrecode/threads/timeline'
import { DragQueued, Queue, QueueEvents, QueueMessage } from '../src/ui/message-queue.ts'

/**
 * DSH's stack above the composer card (owner round 5): the queue (the Working row is
 * `plugins/agent-loop/test/live-work.effect.test.ts`, the goals plugin's Ongoing Goal row is `plugins/goals/test/goal-row.effect.test.ts`). Each row's action is its own message or Command: a queued row emits the `QueueChange` the panel runs as
 * `page.thread.queue`, so a click, a key, a drag and a driver change the queue the same way.
 */

const queued = (id: string, text: string, heldBy: string | null = null) => ({
  id,
  threadId: 't1',
  text,
  createdAt: 0,
  attachments: [],
  state: 'queued' as const,
  error: null,
  heldBy,
  retryAt: null,
  posted: false,
})
const three = [queued('q1', 'first'), queued('q2', 'second'), queued('q3', 'third')]
/** No Send now is on its way and no call runs. */
const unsent = { sends: {}, wait: null }
const row = (id: string) => Locator.attr('data-queued', id)
const act = (id: string, part: string) => Locator.inside(row(id), Locator.attr('data-queue-action', part))
const list = Locator.attr('data-part', 'queue-list')

const loadedQueue = (busy: boolean, paused: 'stopped' | 'failed' | null = null) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy, paused, pending: [], ...unsent })

    assert.deepStrictEqual(s.subscriptions, [Subscription.keyOf('queue', ['t1', 'v1'])])
    s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: three, paused: false, held: null })).expectMount(DragQueued({}))
    return s
  })

// The page and this browser keep a strip's fold: each test starts with neither.
beforeEach(() => {
  StripFold.forgetPage()
  globalThis.localStorage?.clear()
})

/** The queue with a Send now in some state: `sends` and `wait` are what the panel hands it. */
const sendingQueue = (input: {
  readonly busy: boolean
  readonly sends: Readonly<Record<string, SteerStatus>>
  readonly wait: SteerWait | null
  readonly messages?: ReadonlyArray<ReturnType<typeof queued>>
}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Queue, {
      panel: 'p1',
      threadId: 't1',
      version: 'v1',
      busy: input.busy,
      paused: null,
      pending: [],
      sends: input.sends,
      wait: input.wait,
    })
    s.subscription(
      Subscription.keyOf('queue', ['t1', 'v1']),
      QueueMessage.Loaded({ messages: [...(input.messages ?? three)], paused: false, held: null }),
    ).expectMount(DragQueued({}))

    return s
  })

describe('the queue in the composer stack', () => {
  it.effect('says how many wait and that the top runs first, and folds', () =>
    Effect.gen(function* () {
      const s = yield* loadedQueue(true)
      s.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/3 queued.*top runs first/u)
      s.expect(Locator.attr('data-queued')).toHaveCount(3)
      s.click(Locator.attr('data-part', 'queue-header')).expect(Locator.attr('data-queued')).toHaveCount(0)
      s.expect(Locator.attr('data-part', 'queue-header')).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('mounted again, a queue the person folded stays folded', () =>
    Effect.gen(function* () {
      const header = Locator.attr('data-part', 'queue-header')
      const s = yield* loadedQueue(true)
      yield* HtmlScene.make(Queue, { panel: 'p2', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      s.click(header)
      // Folded, no row draws, so nothing mounts the drag.
      const again = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      again.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: three, paused: false, held: null }))
      again.expect(header).toHaveAttribute('aria-expanded', 'false')
      const otherTab = yield* HtmlScene.make(Queue, { panel: 'p2', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      otherTab
        .subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: three, paused: false, held: null }))
        .expectMount(DragQueued({}))
      otherTab.expect(header).toHaveAttribute('aria-expanded', 'true')
      const newTab = yield* HtmlScene.make(Queue, { panel: 'p3', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      newTab.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: three, paused: false, held: null }))
      newTab.expect(header).toHaveAttribute('aria-expanded', 'false')
      again.click(header).expectMount(DragQueued({}))
      again.expect(Locator.attr('data-queued')).toHaveCount(3)
    }),
  )

  it.effect('a drag to the top draws the new order at once and emits the move', () =>
    Effect.gen(function* () {
      const s = yield* loadedQueue(true)
      // The handle's pointer reports where the row would land: the line shows above the first row.
      s.mounted(DragQueued, { _tag: 'Over', id: 'q3', index: 0 })
      s.expect(row('q3')).toHaveAttribute('data-dragging', 'true')
      s.expect(row('q1')).toHaveAttribute('data-drop', 'before')
      s.mounted(DragQueued, { _tag: 'Drop', id: 'q3', index: 0 }).emitted(QueueEvents.Change({ id: 'q3', change: { _tag: 'Move', index: 0 } }))
      s.expect(list).toHaveText(/third.*first.*second/u)
      s.expect(row('q3')).toHaveAttribute('data-dragging', 'false')
      // A drop where it started, or a cancelled touch, moves nothing.
      s.mounted(DragQueued, { _tag: 'Over', id: 'q1', index: 1 }).mounted(DragQueued, { _tag: 'Cancel' })
      s.expect(row('q1')).toHaveAttribute('data-dragging', 'false')
    }),
  )

  it.effect('↑ ↓ and Alt+↑/↓ move a row; edit, delete, send now and run next each emit their change', () =>
    Effect.gen(function* () {
      const s = yield* loadedQueue(true)
      s.expect(act('q1', 'up')).toBeDisabled()
      s.expect(act('q3', 'down')).toBeDisabled()
      s.click(act('q2', 'up')).emitted(QueueEvents.Change({ id: 'q2', change: { _tag: 'Move', index: 0 } }))
      s.expect(list).toHaveText(/second.*first.*third/u)
      s.click(act('q2', 'down')).emitted(QueueEvents.Change({ id: 'q2', change: { _tag: 'Move', index: 1 } }))
      s.keydown(row('q3'), 'ArrowUp', { alt: true })
        .expectDefaultPrevented()
        .emitted(QueueEvents.Change({ id: 'q3', change: { _tag: 'Move', index: 1 } }))
      // Without Alt the row keeps the arrow keys for the page.
      s.keydown(row('q3'), 'ArrowUp').expectIgnored()
      s.click(act('q1', 'edit')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'Edit' } }))
      s.click(act('q1', 'remove')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'Remove' } }))
      // The same words as under a sent message: the paper plane is Send now.
      s.expect(act('q1', 'steer')).toHaveAttribute('data-tip', 'Send now: the agent reads this message now, without waiting for the command it runs')
      s.click(act('q1', 'steer')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'SendNow' } }))
      s.expect(act('q1', 'send-now')).toBeAbsent()
      // The panel reads the queue again after a change: the stored order wins over the drawn one.
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [three[1]!, three[2]!], paused: false, held: null }))
      s.expect(Locator.attr('data-queued')).toHaveCount(2)
    }),
  )

  // Owner 2026-12-24: Send now here and under a sent message are one action to a person, so they say the same things.
  it.effect('Send now on a row says at once that it is sending, its tip which command the turn leaves, and the row takes no second press', () =>
    Effect.gen(function* () {
      const s = yield* sendingQueue({
        busy: true,
        sends: { q2: { state: 'queued', mode: 'next-step', taking: 'sending', row: true } },
        wait: { state: 'running', tool: 'Bash', input: { command: 'cd /repo && pnpm run test --all' }, since: 1 },
      })
      const going = Locator.inside(row('q2'), Locator.attr('data-part', 'queue-going'))
      s.expect(going).toHaveText('Sending…')
      s.expect(going).toHaveAttribute('data-tip', 'Not waiting for: cd /repo && pnpm run test --all')
      s.expect(row('q2')).toHaveAttribute('aria-label', /Sending… Not waiting for: cd .repo && pnpm run test/u)
      for (const part of ['steer', 'up', 'down', 'edit', 'remove']) s.expect(act('q2', part)).toBeAbsent()
      s.expect(act('q1', 'steer')).toHaveCount(1)
      s.expect(Locator.inside(row('q1'), Locator.attr('data-part', 'queue-going'))).toBeAbsent()
    }),
  )

  it.effect('a Send now the server is slow to answer says so, and one that was refused says why and can be pressed again', () =>
    Effect.gen(function* () {
      const slow = yield* sendingQueue({ busy: true, sends: { q1: { state: 'queued', mode: 'next-step', taking: 'slow', row: true } }, wait: null })
      slow.expect(Locator.inside(row('q1'), Locator.attr('data-part', 'queue-going'))).toHaveText('Waiting for the server.')
      const refused = yield* sendingQueue({
        busy: true,
        sends: { q1: { state: 'queued', mode: 'next-step', refused: 'Still queued: the turn takes no pictures', row: true } },
        wait: null,
      })
      refused.expect(Locator.inside(row('q1'), Locator.attr('data-part', 'queue-reason'))).toHaveText('Still queued: the turn takes no pictures')
      refused.click(act('q1', 'steer')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'SendNow' } }))
    }),
  )

  it.effect('a row the running turn refused still says so after a reload, beside Stop and send', () =>
    Effect.gen(function* () {
      const s = yield* sendingQueue({ busy: true, ...unsent, messages: [queued('q1', 'look at this', 'run-1')] })
      const reason = Locator.inside(row('q1'), Locator.attr('data-part', 'queue-reason'))
      s.expect(reason).toHaveText('Can’t interrupt this turn. The message keeps its place.')
      s.expect(act('q1', 'stop-and-send')).toHaveCount(1)
      const idle = yield* sendingQueue({ busy: false, ...unsent, messages: [queued('q1', 'look at this', 'run-1')] })
      idle.expect(reason).toBeAbsent()
    }),
  )

  it.effect('with no turn running, the paper plane sends the message at once', () =>
    Effect.gen(function* () {
      const s = yield* loadedQueue(false)
      s.expect(act('q1', 'steer')).toHaveAttribute('data-tip', 'Send now')
      s.click(act('q1', 'steer')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'RunNext' } }))
    }),
  )

  // QA 2026-12-12 #8: after Stop the queue kept `1 queued` and never said why nothing went out.
  it.effect('after Stop the queue says it is paused, once, and Send now sends the top message', () =>
    Effect.gen(function* () {
      const s = yield* loadedQueue(false, 'stopped')
      const paused = Locator.attr('data-part', 'queue-paused')
      s.expect(paused).toHaveCount(1)
      s.expect(paused).toHaveText(/^Queue paused after Stop.*Send now$/u)
      s.click(Locator.inside(paused, Locator.attr('data-queue-action', 'send-paused'))).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'RunNext' } }))
      // A running turn, or a turn that ended on its own, keeps the queue moving: no line.
      const running = yield* loadedQueue(true, 'stopped')
      running.expect(paused).toBeAbsent()
      const idle = yield* loadedQueue(false)
      idle.expect(paused).toBeAbsent()
    }),
  )

  // Owner 2026-12-15 (council decision 9): a turn that failed sends nothing from the queue either, and nothing said so.
  it.effect('after a failed turn the queue says it is paused, once, and Send now sends the top message', () =>
    Effect.gen(function* () {
      const s = yield* loadedQueue(false, 'failed')
      const paused = Locator.attr('data-part', 'queue-paused')
      s.expect(paused).toHaveCount(1)
      s.expect(paused).toHaveText(/^Queue paused after the turn failed.*Send now$/u)
      s.click(Locator.inside(paused, Locator.attr('data-queue-action', 'send-paused'))).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'RunNext' } }))
      const running = yield* loadedQueue(true, 'failed')
      running.expect(paused).toBeAbsent()
    }),
  )

  // Lead 2026-12-24: the line said that the turn failed and not why, so nobody knew whether Send now would help.
  it.effect('after a failed turn the queue says why the turn failed, beside Send now', () =>
    Effect.gen(function* () {
      const reason = 'Claude reached its limit; it resets at 14:00'
      const held = (paused: 'stopped' | 'failed') =>
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: false, paused, pending: [], ...unsent })
          s.subscription(
            Subscription.keyOf('queue', ['t1', 'v1']),
            QueueMessage.Loaded({ messages: three, paused: false, held: { runId: 'run-1', reason } }),
          ).expectMount(DragQueued({}))

          return s
        })
      const line = Locator.attr('data-part', 'queue-paused')
      const failed = yield* held('failed')
      failed.expect(line).toHaveText(/^Queue paused after the turn failed: Claude reached its limit; it resets at 14:00.*Send now$/u)
      // A person's Stop is its own reason.
      const stopped = yield* held('stopped')
      stopped.expect(line).toHaveText(/^Queue paused after Stop.*Send now$/u)
    }),
  )

  // Owner 2026-12-15 (thread dbe0ea6f): Steer on a picture during a running turn was refused, and nothing on the row led
  // anywhere. A row the running turn refused offers one way out: stop that turn and send this message as the next one.
  it.effect('a row the running turn refused offers Stop and send, which stops that turn and sends it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      const held = { ...queued('q1', 'look at this'), heldBy: 'run-1' }
      s.subscription(
        Subscription.keyOf('queue', ['t1', 'v1']),
        QueueMessage.Loaded({ messages: [held, queued('q2', 'second')], paused: false, held: null }),
      ).expectMount(DragQueued({}))
      s.expect(act('q1', 'stop-and-send')).toHaveText('Stop and send')
      s.expect(act('q2', 'stop-and-send')).toBeAbsent()
      s.click(act('q1', 'stop-and-send')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'StopAndSend', runId: 'run-1' } }))
      // Once no turn runs, Send now is the way: nothing is left to stop.
      const idle = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: false, paused: null, pending: [], ...unsent })
      idle
        .subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [held], paused: false, held: null }))
        .expectMount(DragQueued({}))
      idle.expect(act('q1', 'stop-and-send')).toBeAbsent()
    }),
  )

  it.effect('a failed row says why and offers Retry; an uncertain row offers Send again, which the panel asks about first', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: false, paused: null, pending: [], ...unsent })
      const failed = { ...queued('q1', 'first'), state: 'failed' as const, error: 'the turn could not start' }
      const uncertain = { ...queued('q2', 'second'), state: 'uncertain' as const, error: 'The server stopped after this message was posted.' }
      s.subscription(
        Subscription.keyOf('queue', ['t1', 'v1']),
        QueueMessage.Loaded({ messages: [failed, uncertain, queued('q3', 'third')], paused: false, held: null }),
      ).expectMount(DragQueued({}))
      s.expect(Locator.inside(row('q1'), Locator.attr('data-state', 'failed'))).toHaveText('the turn could not start')
      s.expect(Locator.inside(row('q2'), Locator.attr('data-state', 'uncertain'))).toHaveText('Maybe sent')
      // A waiting row says nothing about itself and offers neither action.
      s.expect(Locator.inside(row('q3'), Locator.attr('data-state'))).toBeAbsent()
      s.expect(act('q3', 'retry')).toBeAbsent()
      s.expect(act('q1', 'send-again')).toBeAbsent()
      s.click(act('q1', 'retry')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'Retry' } }))
      s.click(act('q2', 'send-again')).emitted(QueueEvents.Change({ id: 'q2', change: { _tag: 'SendAgain' } }))
    }),
  )

  it.effect('a row refused for now says it tries again by itself, and words already in the thread are not edited', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: false, paused: null, pending: [], ...unsent })
      const waiting = { ...queued('q1', 'first'), error: 'The server is restarting and starts no new turn', retryAt: 5_000, posted: true }
      s.subscription(
        Subscription.keyOf('queue', ['t1', 'v1']),
        QueueMessage.Loaded({ messages: [waiting, queued('q2', 'second')], paused: false, held: null }),
      ).expectMount(DragQueued({}))
      const said = Locator.inside(row('q1'), Locator.attr('data-state', 'queued'))
      s.expect(said).toHaveText('Tries again by itself')
      s.expect(said).toHaveAttribute('data-tip', 'The server is restarting and starts no new turn')
      s.expect(act('q1', 'retry')).toBeAbsent()
      s.expect(act('q1', 'edit')).toBeAbsent()
      s.expect(act('q2', 'edit')).toHaveCount(1)
    }),
  )

  it.effect('a row names the pictures, files and annotations it carries, which go out with it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      const picture = (n: number) => ({ _tag: 'AttachmentRef' as const, uri: `artifact:${n}`, mediaType: 'image/png', imageRef: `@Image${n}` })
      const quote = (text: string) => ({ _tag: 'Extension' as const, kind: 'quote', data: { text, comment: '', messageId: '' } })
      const carrying = {
        ...queued('q1', 'look at these'),
        attachments: [
          picture(1),
          picture(2),
          { _tag: 'AttachmentRef' as const, uri: 'artifact:3', mediaType: 'text/plain' },
          quote('a'),
          quote('b'),
          quote('c'),
          quote('d'),
        ],
      }
      s.subscription(
        Subscription.keyOf('queue', ['t1', 'v1']),
        QueueMessage.Loaded({ messages: [carrying, queued('q2', 'plain')], paused: false, held: null }),
      ).expectMount(DragQueued({}))
      // Owner 2026-12-14: the bordered "6 images · 1 annotation" pill read badly; dshfiles draws muted icon and count glyphs.
      s.expect(Locator.inside(row('q1'), Locator.attr('data-queue-carries'))).toHaveText('214')
      s.expect(Locator.inside(row('q1'), Locator.attr('data-queue-carries'))).toHaveAttribute('data-tip', '2 images · 1 file · 4 annotations')
      s.expect(row('q1')).toHaveAttribute('aria-label', 'Queued 1 of 2: look at these, with 2 images · 1 file · 4 annotations')
      s.expect(Locator.inside(row('q2'), Locator.attr('data-queue-carries'))).toBeAbsent()
    }),
  )

  // Owner 2026-12-12: a queued row showed "@Image1" as plain words and its "1 image" opened nothing.
  it.effect('a row draws each @ImageN it carries as the composer does, and its pictures open in the gallery', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      const picture = (n: number) => ({
        _tag: 'AttachmentRef' as const,
        uri: `artifact:${n}`,
        mediaType: 'image/png',
        name: `shot-${n}.png`,
        imageRef: `@Image${n}`,
      })
      const carrying = { ...queued('q1', 'compare @Image1 with @Image2 and @Image9'), attachments: [picture(1), picture(2)] }
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [carrying], paused: false, held: null })).expectMount(
        DragQueued({}),
      )
      s.expect(Locator.inside(row('q1'), Locator.attr('data-image-reference'))).toHaveCount(2)
      s.expect(row('q1')).toHaveText(/compare @Image1 with @Image2 and @Image9/u)
      s.click(Locator.inside(row('q1'), Locator.attr('data-image-reference', '@Image2'))).emitted(
        QueueEvents.OpenImages({
          images: [
            { uri: 'artifact:2', name: 'shot-2.png' },
            { uri: 'artifact:1', name: 'shot-1.png' },
          ],
        }),
      )
      s.click(Locator.inside(row('q1'), Locator.attr('data-queue-carries'))).emitted(
        QueueEvents.OpenImages({
          images: [
            { uri: 'artifact:1', name: 'shot-1.png' },
            { uri: 'artifact:2', name: 'shot-2.png' },
          ],
        }),
      )
    }),
  )

  it.effect('the header pauses and resumes the queue, and a paused empty queue stays drawn', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: false, paused: null, pending: [], ...unsent })
      const key = Subscription.keyOf('queue', ['t1', 'v1'])
      s.subscription(key, QueueMessage.Loaded({ messages: three, paused: false, held: null })).expectMount(DragQueued({}))
      s.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/3 queued · top runs first/u)
      s.expect(Locator.attr('data-queue-action', 'pause')).toHaveAttribute('data-tip', 'Pause the queue')
      s.click(Locator.attr('data-queue-action', 'pause')).emitted(QueueEvents.Pause({ paused: true }))
      s.subscription(key, QueueMessage.Loaded({ messages: three, paused: true, held: null }))
      s.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/Paused · 3 queued/u)
      // The rows stay editable and Send now still sends while paused.
      s.click(act('q1', 'remove')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'Remove' } }))
      s.click(act('q1', 'steer')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'RunNext' } }))
      s.subscription(key, QueueMessage.Loaded({ messages: [], paused: true, held: null }))
      s.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/Paused · 0 queued/u)
      s.expect(Locator.attr('data-queue-action', 'resume')).toHaveText(/Resume$/u)
      s.expect(Locator.attr('data-queue-action', 'resume')).toHaveAttribute('data-tip', 'Resume the queue')
      s.click(Locator.attr('data-queue-action', 'resume')).emitted(QueueEvents.Pause({ paused: false }))
    }),
  )

  it.effect('an empty queue draws nothing but its anchor', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: false, paused: null, pending: [], ...unsent })
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [], paused: false, held: null }))
      s.expect(Locator.attr('data-part', 'queue-header')).toBeAbsent()
    }),
  )

  // Owner 2026-12-15: Enter on a running turn left no trace until the server answered. The pressed draft is a row at once.
  it.effect('a draft pressed into the queue shows at once as a pending row, and its stored row takes its place', () =>
    Effect.gen(function* () {
      const pending = Locator.attr('data-queue-pending')
      const pressed = yield* HtmlScene.make(Queue, {
        panel: 'p1',
        threadId: 't1',
        version: 'v1',
        busy: true,
        paused: null,
        pending: [{ text: 'check the subagents', settled: false }],
        ...unsent,
      })
      pressed
        .expectMount(DragQueued({}))
        .expect(pending)
        .toHaveText(/check the subagents.*Queuing…/u)
      pressed.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/1 queued/u)
      pressed.expect(Locator.inside(pending, Locator.attr('data-queue-action'))).toBeAbsent()

      // Answered, then read back: the stored row stands for it, drawn once; the read tells the panel to drop it.
      const answered = yield* HtmlScene.make(Queue, {
        panel: 'p1',
        threadId: 't1',
        version: 'v2',
        busy: true,
        paused: null,
        pending: [{ text: 'check the subagents', settled: true }],
        ...unsent,
      })
      answered.expectMount(DragQueued({})).expect(pending).toHaveCount(1)
      answered
        .subscription(
          Subscription.keyOf('queue', ['t1', 'v2']),
          QueueMessage.Loaded({ messages: [queued('q1', 'check the subagents')], paused: false, held: null }),
        )
        .emitted(QueueEvents.Read())
      answered.expect(pending).toBeAbsent()
      answered.expect(Locator.attr('data-queued')).toHaveCount(1)
      answered.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/1 queued/u)
    }),
  )
})
