// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { ShortcutKeys } from '@notrecode/web-plugin/shortcut-keys'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Option, Predicate } from 'effect'
import type { SteerStatus, SteerWait } from '@notrecode/threads/timeline'
import { openThread, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import type { Uploading } from '@notrecode/threads/web/uploading'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { DragRows } from '@notrecode/web-plugin/row-drag'
import { Queue, queueDrag, QueueEvents, QueueMessage } from '../src/ui/message-queue.ts'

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
  sender: null,
})
const three = [queued('q1', 'first'), queued('q2', 'second'), queued('q3', 'third')]
/** No Send now is on its way and no call runs. */
const unsent = { sends: {}, sendingAll: null, landed: [], wait: null }
const row = (id: string) => Locator.attr('data-queued', id)
/** What the card tells the panel after a read that changed what waits. */
const read = (...ids: ReadonlyArray<string>) => QueueEvents.Read({ ids: [...ids], sendable: ids.length })
/** The same where Send all sends fewer: some already failed, or none since the running turn refused the first. */
const readSending = (sendable: number, ...ids: ReadonlyArray<string>) => QueueEvents.Read({ ids: [...ids], sendable })
const act = (id: string, part: string) => Locator.inside(row(id), Locator.attr('data-queue-action', part))
const list = Locator.attr('data-part', 'queue-list')

/** The person opened the queue's row in this tab before: it stands open at the next mount. */
const opened = (panel = 'p1') => StripFold.press('queue', [{ panel, thread: 't1' }], true)

const loadedQueue = (busy: boolean, paused: 'stopped' | 'failed' | null = null) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy, paused, pending: [], ...unsent })

    assert.deepStrictEqual(s.subscriptions, [Subscription.keyOf('queue', ['t1', 'v1']), Subscription.keyOf('waited', '')])
    s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: three, paused: false, held: null }))
      .emitted(read('q1', 'q2', 'q3'))
      .expectMount(queueDrag)
    return s
  })

// The page and this browser keep a strip's fold: each test starts with neither.
beforeEach(() => {
  StripFold.forgetPage()
  globalThis.localStorage?.clear()
  opened()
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
      sendingAll: null,
      landed: [],
      wait: input.wait,
    })
    s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [...(input.messages ?? three)], paused: false, held: null }))
      .emitted(
        (input.messages?.[0]?.heldBy ?? null) === null
          ? read(...(input.messages ?? three).map(message => message.id))
          : readSending(0, ...(input.messages ?? three).map(message => message.id)),
      )
      .expectMount(queueDrag)

    return s
  })

describe('the queue in the composer stack', () => {
  // Owner 2026-12-23: "shouldnt we have a way to send the whole queue at once? a button near these maybe".
  it.effect('Send all is on the folded row too while a turn runs, with its shortcut, and every row goes from the press on', () =>
    Effect.gen(function* () {
      const sendAll = Locator.attr('data-queue-action', 'send-all')
      const keys = Locator.attr('data-part', 'queue-send-all-keys')
      const key = Subscription.keyOf('queue', ['t1', 'v1'])
      const s = yield* loadedQueue(true)
      s.expect(keys).toHaveText(ShortcutKeys.sendNow())
      s.expect(sendAll).toHaveText(`Send all now${ShortcutKeys.sendNow()}`)
      assert.deepStrictEqual([ShortcutKeys.sendNow(true), ShortcutKeys.sendNow(false)], ['⌘ Enter', 'Ctrl Enter'])
      s.click(Locator.attr('data-queue-action', 'merge-all')).emitted(QueueEvents.SendAll({ mode: 'next' }))
      s.click(sendAll).emitted(QueueEvents.SendAll({}))
      s.click(Locator.attr('data-part', 'queue-header')).expect(sendAll).toHaveCount(1)
      s.subscription(key, QueueMessage.Loaded({ messages: [queued('q1', 'alone')], paused: false, held: null })).emitted(read('q1'))
      s.expect(sendAll).toBeAbsent()
      s.subscription(key, QueueMessage.Loaded({ messages: [queued('q1', 'first', 'run-1'), queued('q2', 'second')], paused: false, held: null })).emitted(
        readSending(0, 'q1', 'q2'),
      )
      s.expect(sendAll).toBeAbsent()
      s.expect(Locator.attr('data-queue-action', 'merge-all')).toHaveText('Merge all')
      s.subscription(key, QueueMessage.Loaded({ messages: three.map(row => ({ ...row, grouped: true })), paused: false, held: null })).emitted(
        QueueEvents.Read({ grouped: true, ids: ['q1', 'q2', 'q3'], sendable: 0 }),
      )
      s.expect(Locator.attr('data-queue-action', 'split')).toHaveText('Split')
      s.expect(sendAll).toBeAbsent()

      opened('p4')
      const going = yield* HtmlScene.make(Queue, {
        panel: 'p4',
        threadId: 't1',
        version: 'v1',
        busy: true,
        paused: null,
        pending: [],
        ...unsent,
        sendingAll: 'sending',
      })
      going
        .subscription(key, QueueMessage.Loaded({ messages: three, paused: false, held: null }))
        .emitted(read('q1', 'q2', 'q3'))
        .expectMount(queueDrag)
      going.expect(sendAll).toHaveText('Sending…')
      going.expect(sendAll).toHaveAttribute('disabled', '')
      going.expect(Locator.attr('data-taking', 'sending')).toHaveCount(3)
    }),
  )

  it.effect('an invitation’s guest has Send all, folded or open, beside each message’s own Send', () =>
    Effect.gen(function* () {
      const before = viewer.participant
      yield* Effect.addFinalizer(() => Effect.sync(() => (viewer.participant = before)))
      viewer.participant = Option.some('guest:inv:1')
      const sendAll = Locator.attr('data-queue-action', 'send-all')
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: three, paused: false, held: null }))
        .emitted(readSending(3, 'q1', 'q2', 'q3'))
        .expectMount(queueDrag)
      s.expect(sendAll).toHaveCount(1)
      s.expect(act('q1', 'steer')).toHaveCount(1)
      s.click(Locator.attr('data-part', 'queue-header')).expect(sendAll).toHaveCount(1)
    }).pipe(Effect.scoped),
  )

  it.effect('a row whose message the thread already shows says it goes until the queue is read without it', () =>
    Effect.gen(function* () {
      const key = Subscription.keyOf('queue', ['t1', 'v1'])
      const s = yield* HtmlScene.make(Queue, {
        panel: 'p1',
        threadId: 't1',
        version: 'v1',
        busy: true,
        paused: null,
        pending: [],
        ...unsent,
        landed: ['q1', 'typed-in-the-composer'],
      })
      s.subscription(key, QueueMessage.Loaded({ messages: three, paused: false, held: null }))
        .emitted(read('q1', 'q2', 'q3'))
        .expectMount(queueDrag)
      s.expect(Locator.attr('data-taking', 'sending')).toHaveCount(1)
      s.expect(row('q1')).toHaveAttribute('data-taking', 'sending')
      s.click(Locator.attr('data-queue-action', 'send-all')).emitted(QueueEvents.SendAll({}))
      // The turn's end sends one: no Send all shows up for a single row on its way out.
      s.subscription(key, QueueMessage.Loaded({ messages: [queued('q1', 'first')], paused: false, held: null })).emitted(read('q1'))
      s.expect(Locator.attr('data-queue-action', 'send-all')).toBeAbsent()
    }),
  )

  it.effect('is one row like the others until a person opens it: its name, how many wait, the first one', () =>
    Effect.gen(function* () {
      const header = Locator.attr('data-part', 'queue-header')
      const first = Locator.attr('data-part', 'queue-next')
      const pause = Locator.attr('data-queue-action', 'pause')
      StripFold.forgetPage()
      globalThis.localStorage?.clear()
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      const key = Subscription.keyOf('queue', ['t1', 'v1'])
      s.subscription(key, QueueMessage.Loaded({ messages: three, paused: false, held: null })).emitted(read('q1', 'q2', 'q3'))
      s.expect(header).toHaveText('Queue3 queuedfirst')
      s.expect(header).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-queued')).toHaveCount(0)
      s.expect(pause).toBeAbsent()
      s.click(header).expectMount(queueDrag)
      s.expect(header).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-queued')).toHaveCount(3)
      s.expect(first).toBeAbsent()
      s.expect(pause).toHaveAttribute('aria-label', 'Pause')
      s.expect(pause).toHaveAttribute('data-tip', 'Pause')
      s.click(header).expect(Locator.attr('data-queued')).toHaveCount(0)
    }),
  )

  it.effect('a new read, a new turn or a hold never opens or folds it: only a press does, tab by tab', () =>
    Effect.gen(function* () {
      const header = Locator.attr('data-part', 'queue-header')
      const key = Subscription.keyOf('queue', ['t1', 'v1'])
      const s = yield* loadedQueue(true)
      yield* HtmlScene.make(Queue, { panel: 'p2', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      s.click(header)
      // Folded, no row draws, so nothing mounts the drag.
      const again = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: false, paused: 'failed', pending: [], ...unsent })
      again
        .subscription(
          key,
          QueueMessage.Loaded({
            messages: three,
            paused: false,
            held: { runId: 'run-1', reason: 'no network', limit: false, continuesAt: null, sendWaitsUntil: null },
          }),
        )
        .emitted(read('q1', 'q2', 'q3'))
      again.expect(header).toHaveAttribute('aria-expanded', 'false')
      again.subscription(key, QueueMessage.Loaded({ messages: [queued('q9', 'new')], paused: false, held: null })).emitted(read('q9'))
      again.expect(header).toHaveAttribute('aria-expanded', 'false')
      opened('p2')
      const otherTab = yield* HtmlScene.make(Queue, { panel: 'p2', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      otherTab
        .subscription(key, QueueMessage.Loaded({ messages: three, paused: false, held: null }))
        .emitted(read('q1', 'q2', 'q3'))
        .expectMount(queueDrag)
      otherTab.expect(header).toHaveAttribute('aria-expanded', 'true')
      const newTab = yield* HtmlScene.make(Queue, { panel: 'p3', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      // A tab that never pressed it starts from the thread's last press.
      newTab
        .subscription(key, QueueMessage.Loaded({ messages: three, paused: false, held: null }))
        .emitted(read('q1', 'q2', 'q3'))
        .expectMount(queueDrag)
      newTab.expect(header).toHaveAttribute('aria-expanded', 'true')
      again.click(header).expectMount(queueDrag)
      again.expect(Locator.attr('data-queued')).toHaveCount(1)
    }),
  )

  it.effect('says that a message was not sent, or may have been, before it is opened', () =>
    Effect.gen(function* () {
      const state = Locator.attr('data-part', 'queue-state')
      const s = yield* loadedQueue(true)
      const key = Subscription.keyOf('queue', ['t1', 'v1'])
      s.expect(state).toBeAbsent()
      s.subscription(
        key,
        QueueMessage.Loaded({ messages: [queued('q1', 'first'), { ...queued('q2', 'second'), state: 'uncertain' }], paused: false, held: null }),
      ).emitted(readSending(1, 'q1', 'q2'))
      s.expect(state).toHaveText('1 to check')
      s.subscription(key, QueueMessage.Loaded({ messages: [{ ...queued('q1', 'first'), state: 'failed' }], paused: false, held: null })).emitted(
        readSending(0, 'q1'),
      )
      s.expect(state).toHaveText('1 not sent')
      s.expect(state).toHaveAttribute('data-needs', '')
    }),
  )

  it.effect('a drag to the top draws the new order at once and emits the move', () =>
    Effect.gen(function* () {
      const s = yield* loadedQueue(true)
      // The handle's pointer reports where the row would land: the line shows above the first row.
      s.mounted(DragRows, { _tag: 'Over', id: 'q3', index: 0 })
      s.expect(row('q3')).toHaveAttribute('data-dragging', 'true')
      s.expect(row('q1')).toHaveAttribute('data-drop', 'before')
      s.mounted(DragRows, { _tag: 'Drop', id: 'q3', index: 0 }).emitted(QueueEvents.Change({ id: 'q3', change: { _tag: 'Move', index: 0 } }))
      s.expect(list).toHaveText(/third.*first.*second/u)
      s.expect(row('q3')).toHaveAttribute('data-dragging', 'false')
      // A drop where it started, or a cancelled touch, moves nothing.
      s.mounted(DragRows, { _tag: 'Over', id: 'q1', index: 1 }).mounted(DragRows, { _tag: 'Cancel' })
      s.expect(row('q1')).toHaveAttribute('data-dragging', 'false')
    }),
  )

  it.effect('a drag to the bottom draws the line under the last row', () =>
    Effect.gen(function* () {
      const s = yield* loadedQueue(true)
      // The landing counts the rows without the dragged one: dragging q1 past q3 lands it at 2, under q3.
      s.mounted(DragRows, { _tag: 'Over', id: 'q1', index: 2 })
      s.expect(row('q3')).toHaveAttribute('data-drop', 'after')
      s.expect(row('q2')).toHaveAttribute('data-drop', '')
      s.mounted(DragRows, { _tag: 'Over', id: 'q1', index: 1 })
      s.expect(row('q2')).toHaveAttribute('data-drop', 'after')
      s.expect(row('q3')).toHaveAttribute('data-drop', '')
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
      s.expect(act('q1', 'steer')).toHaveAttribute(
        'data-tip',
        'Send now: the agent reads this message now. The command it waits for goes on in the background, or stops where it cannot.',
      )
      s.click(act('q1', 'steer')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'SendNow' } }))
      s.expect(act('q1', 'send-now')).toBeAbsent()
      // The panel reads the queue again after a change: the stored order wins over the drawn one.
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [three[1]!, three[2]!], paused: false, held: null })).emitted(
        read('q2', 'q3'),
      )
      s.expect(Locator.attr('data-queued')).toHaveCount(2)
    }),
  )

  // Six icons on every row, and on a phone the text cut for four of them: a finger gets Send now and one menu.
  it.effect('"…" opens one menu with the other actions, which runs the same changes, and a row on its way has none', () =>
    Effect.gen(function* () {
      const s = yield* loadedQueue(true)
      const entry = (part: string) => Locator.attr('data-queue-more', part)
      s.expect(act('q1', 'more')).toHaveAttribute('aria-expanded', 'false')
      s.expect(entry('edit')).toBeAbsent()
      s.click(act('q1', 'more'))
      s.expect(act('q1', 'more')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-queue-more')).toHaveCount(5)
      s.expect(entry('up')).toHaveAttribute('data-disabled')
      s.childEmit(Menu, 'queue-more', MenuEvents.Picked({ value: 'edit' })).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'Edit' } }))
      s.expect(entry('edit')).toBeAbsent()
      s.click(act('q2', 'more'))
        .childEmit(Menu, 'queue-more', MenuEvents.Picked({ value: 'up' }))
        .emitted(QueueEvents.Change({ id: 'q2', change: { _tag: 'Move', index: 0 } }))
      s.click(act('q3', 'more')).childEmit(Menu, 'queue-more', MenuEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-queue-more')).toBeAbsent()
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
      s.expect(reason).toHaveText('This turn can’t take messages while it works. Stop it to send now, or they wait their turn.')
      s.expect(act('q1', 'stop-and-send')).toHaveCount(1)
      s.expect(act('q1', 'steer')).toBeAbsent()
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

  // QA 2026-12-12 #8, owner 2026-12-15, lead 2026-12-24: a queue that waits says so and why, with the one step that sends it.
  it.effect('behind a stopped or failed turn the row says On hold and why, and Send now sends the top message, folded or open', () =>
    Effect.gen(function* () {
      const reason = 'the model refused the request'
      const header = Locator.attr('data-part', 'queue-header')
      const state = Locator.attr('data-part', 'queue-state')
      const why = Locator.attr('data-part', 'queue-paused')
      const send = Locator.attr('data-queue-action', 'send-paused')
      const held = (paused: 'stopped' | 'failed', busy = false, limit = false) =>
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy, paused, pending: [], ...unsent })
          s.subscription(
            Subscription.keyOf('queue', ['t1', 'v1']),
            QueueMessage.Loaded({ messages: three, paused: false, held: { runId: 'run-1', reason, limit, continuesAt: null, sendWaitsUntil: null } }),
          )
            .emitted(read('q1', 'q2', 'q3'))
            .expectMount(queueDrag)

          return s
        })
      const failed = yield* held('failed')
      failed.expect(why).toHaveText(`Send to go on. The turn failed: ${reason}`)
      failed.expect(send).toHaveCount(1)
      failed.click(send).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'RunNext' } }))
      failed.click(header).expect(why).toBeAbsent()
      failed.expect(header).toHaveText(`Queue3 queuedOn holdthe turn failed · send to go on`)
      failed.expect(Locator.attr('data-part', 'queue-hold')).toHaveAttribute('data-tip', `Send to go on. The turn failed: ${reason}`)
      failed.expect(state).toHaveAttribute('data-needs', '')
      failed.click(send).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'RunNext' } }))
      opened()
      // A limit says so, with what gets past it; the failed turn's own line has the provider's words.
      const limited = yield* held('failed', false, true)
      limited.expect(why).toHaveText('The turn reached a limit, and nothing goes on by itself. Switch the account, or send to try again.')
      limited.click(header).expect(header).toHaveText('Queue3 queuedOn holdlimit reached · switch account')
      opened()
      // A person's Stop is its own reason.
      const stopped = yield* held('stopped')
      stopped.expect(why).toHaveText('You stopped the turn. Send to go on.')
      stopped.click(header).expect(header).toHaveText('Queue3 queuedOn holdyou stopped it · send to go on')
      opened()
      // A running turn, or a turn that ended on its own, keeps the queue moving.
      const running = yield* held('failed', true)
      running.expect(state).toBeAbsent()
      running.expect(send).toBeAbsent()
      const idle = yield* loadedQueue(false)
      idle.expect(state).toBeAbsent()
    }),
  )

  // Lead 2026-12-24: a spent limit goes on by itself after the refill, and the card did not say so.
  it.effect('while a spent limit refills the row names the time it goes on, and Send now sends at once', () =>
    Effect.gen(function* () {
      const header = Locator.attr('data-part', 'queue-header')
      const why = Locator.attr('data-part', 'queue-paused')
      const now = WallClock.currentTimeMillis()
      const at = (continuesAt: number, sendWaitsUntil: number | null = null) =>
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
          const held = { runId: 'quota-resume-1-run', reason: 'the usage limit is reached', limit: true, continuesAt, sendWaitsUntil }
          s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: three, paused: false, held }))
            .emitted(read('q1', 'q2', 'q3'))
            .expectMount(queueDrag)

          return s
        })
      const clock = (time: number) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      const today = yield* at(now)
      today.expect(why).toHaveText(`Goes on by itself at ${clock(now)}, when the usage limit refills.`)
      today.expect(Locator.attr('data-queue-action', 'pause')).toBeAbsent()
      today.click(Locator.attr('data-queue-action', 'send-paused')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'SendNow' } }))
      today
        .click(header)
        .expect(header)
        .toHaveText(`Queue3 queuedOn holduntil ${clock(now)} · usage limit`)
      opened()
      const waits = Locator.attr('data-part', 'queue-send-waits')
      today.expect(waits).toBeAbsent()
      // Lead 2026-12-24: with no account that has room, Send now waits for the refill too, and the row says so, folded or open.
      const spent = yield* at(now, now)
      spent.expect(waits).toHaveText(`Send now also waits until ${clock(now)}`)
      spent
        .click(header)
        .expect(waits)
        .toHaveText(`Send now also waits until ${clock(now)}`)
      opened()
      const later = now + 3 * 24 * 60 * 60 * 1_000
      const day = new Date(later).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
      const week = yield* at(later)
      week.expect(why).toHaveText(`Goes on by itself at ${day}, ${clock(later)}, when the usage limit refills.`)
    }),
  )

  // Owner 2026-12-15 (thread dbe0ea6f): Steer on a picture during a running turn was refused, and nothing on the row led
  // anywhere. A row the running turn refused offers one way out: stop that turn and send this message as the next one.
  it.effect('a row the running turn refused offers Stop and send, which stops that turn and sends it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [], ...unsent })
      const held = { ...queued('q1', 'look at this'), heldBy: 'run-1' }
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [held, queued('q2', 'second')], paused: false, held: null }))
        .emitted(readSending(0, 'q1', 'q2'))
        .expectMount(queueDrag)
      s.expect(act('q1', 'stop-and-send')).toHaveText('Stop and send')
      s.expect(act('q2', 'stop-and-send')).toBeAbsent()
      s.click(act('q1', 'stop-and-send')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'StopAndSend', runId: 'run-1' } }))
      // Once no turn runs, Send now is the way: nothing is left to stop.
      const idle = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: false, paused: null, pending: [], ...unsent })
      idle
        .subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [held], paused: false, held: null }))
        .emitted(readSending(0, 'q1'))
        .expectMount(queueDrag)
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
      )
        .emitted(readSending(1, 'q1', 'q2', 'q3'))
        .expectMount(queueDrag)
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
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [waiting, queued('q2', 'second')], paused: false, held: null }))
        .emitted(read('q1', 'q2'))
        .expectMount(queueDrag)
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
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [carrying, queued('q2', 'plain')], paused: false, held: null }))
        .emitted(read('q1', 'q2'))
        .expectMount(queueDrag)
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
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [carrying], paused: false, held: null }))
        .emitted(read('q1'))
        .expectMount(queueDrag)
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
      s.subscription(key, QueueMessage.Loaded({ messages: three, paused: false, held: null }))
        .emitted(read('q1', 'q2', 'q3'))
        .expectMount(queueDrag)
      s.expect(Locator.attr('data-part', 'queue-header')).toHaveText('Queue3 queued')
      s.click(Locator.attr('data-queue-action', 'pause')).emitted(QueueEvents.Pause({ paused: true }))
      s.subscription(key, QueueMessage.Loaded({ messages: three, paused: true, held: null }))
      s.expect(Locator.attr('data-part', 'queue-header')).toHaveText('Queue3 queuedPaused')
      // The rows stay editable and Send now still sends while paused.
      s.click(act('q1', 'remove')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'Remove' } }))
      s.click(act('q1', 'steer')).emitted(QueueEvents.Change({ id: 'q1', change: { _tag: 'RunNext' } }))
      s.subscription(key, QueueMessage.Loaded({ messages: [], paused: true, held: null })).emitted(read())
      s.expect(Locator.attr('data-part', 'queue-header')).toHaveText('Queue0 queuedPaused')
      s.expect(Locator.attr('data-queue-action', 'resume')).toHaveAttribute('aria-label', 'Resume')
      s.expect(Locator.attr('data-queue-action', 'resume')).toHaveAttribute('data-tip', 'Resume')
      s.click(Locator.attr('data-queue-action', 'resume')).emitted(QueueEvents.Pause({ paused: false }))
    }),
  )

  it.effect('an empty queue draws nothing but its anchor', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: false, paused: null, pending: [], ...unsent })
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [], paused: false, held: null })).emitted(read())
      s.expect(Locator.attr('data-part', 'queue-header')).toBeAbsent()
    }),
  )

  const entry = (
    state: 'sending' | 'queued' | 'checking' | 'unconfirmed',
    more: { readonly uploading?: Uploading; readonly kept?: boolean; readonly lost?: number } = {},
  ) => ({
    id: 'q1',
    text: 'check the subagents',
    state,
    uploading: null,
    kept: true,
    lost: 0,
    ...more,
  })
  const drawn = (pending: ReadonlyArray<ReturnType<typeof entry>>) =>
    HtmlScene.make(Queue, { panel: 'p1', threadId: 't1', version: 'v1', busy: true, paused: null, pending: [...pending], ...unsent })

  it.effect('a press whose files are still going up says how far they are, however long that takes', () =>
    Effect.gen(function* () {
      const s = yield* drawn([entry('sending', { uploading: { done: 1, total: 4 } })])
      s.expectMount(queueDrag).subscription(Subscription.keyOf('waited', 'q1'), QueueMessage.Waited({ ids: ['q1'] }))
      s.expect(Locator.attr('data-queue-pending', 'sending')).toHaveText(/Uploading 2 of 4…/u)
      s.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/1 queued.*Uploading 2 of 4…/u)
      const cut = yield* drawn([entry('sending', { uploading: { done: 1, total: 4, offline: true } })])
      cut.expectMount(queueDrag).subscription(Subscription.keyOf('waited', 'q1'), QueueMessage.Waited({ ids: ['q1'] }))
      cut.expect(Locator.attr('data-queue-pending', 'sending')).toHaveText(/Waiting for the connection…/u)
    }),
  )

  // Owner 2026-12-24: messages queued on a busy machine "dont appear anywhere".
  it.effect('a press the server leaves unanswered says where the message is, and what the saved copy goes without', () =>
    Effect.gen(function* () {
      for (const [sent, words] of [
        [entry('sending'), 'Not sent yet, saved on this device'],
        [entry('sending', { lost: 2 }), 'Not sent yet, saved on this device without 2 files'],
        [entry('sending', { kept: false }), 'Keep this page open'],
      ] as const) {
        const s = yield* drawn([sent])
        s.expectMount(queueDrag).subscription(Subscription.keyOf('waited', 'q1'), QueueMessage.Waited({ ids: ['q1'] }))
        s.expect(Locator.attr('data-queue-pending', 'sending')).toHaveText(new RegExp(words, 'u'))
        s.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/1 queued.*Not sent yet/u)
      }
    }),
  )

  // Connected, but the server answers nothing: the page has no failure to react to, only silence.
  it.effect('messages behind a first one the server is silent about say so on their rows, and go once each, in order, at its turn', () =>
    Effect.gen(function* () {
      const press = (model: ThreadViewModel, draft: string, message: ThreadViewMessage) => ThreadViewPart.update({ ...model, draft }, message)
      const first = press(openThread(ThreadViewPart.init().model, 't1', 'Silent', undefined), 'first', ThreadViewMessage.Submitted({}))
      const second = press(first.model, 'second', ThreadViewMessage.SubmittedQueue())
      const third = press(second.model, 'third', ThreadViewMessage.SubmittedQueue())
      assert.deepStrictEqual([...second.commands, ...third.commands], [], 'neither may overtake the first')

      const pending = ThreadViewPart.ownQueuing(third.model).map(({ id, text, state, uploading, kept, lost }) => ({ id, text, state, uploading, kept, lost }))
      const ids = pending.map(each => each.id)
      const s = yield* drawn(pending)
      s.expectMount(queueDrag).subscription(Subscription.keyOf('waited', ids.join(' ')), QueueMessage.Waited({ ids }))
      for (const label of ['Queued 1 of 2 (Not sent yet, saved on this device): second', 'Queued 2 of 2 (Not sent yet, saved on this device): third'])
        s.expect(Locator.attr('aria-label', label)).toHaveCount(1)
      s.expect(Locator.attr('data-queue-action', 'send-unconfirmed')).toBeAbsent()

      const running = ThreadViewPart.update(third.model, ThreadViewMessage.StartedRun({ runId: 'run-1' }))
      const sent = running.commands.flatMap(command => (command._tag === 'Interrupt' || command.name !== 'QueueTurn' ? [] : [command.args]))
      assert.deepStrictEqual(
        sent.map(args => (Predicate.hasProperty(args, 'id') ? args.id : '')),
        ids,
      )
      assert.deepStrictEqual(ThreadViewPart.update(running.model, ThreadViewMessage.StartedRun({ runId: 'run-1' })).commands, [])
    }),
  )

  it.effect('an unconfirmed message has Send again on its row and on the folded line, and Delete', () =>
    Effect.gen(function* () {
      const s = yield* drawn([entry('unconfirmed')])
      s.expectMount(queueDrag)
        .expect(Locator.attr('data-part', 'queue-header'))
        .toHaveText(/Not confirmed/u)
      s.click(Locator.attr('data-queue-action', 'send-unconfirmed')).emitted(QueueEvents.SendAgain({ id: 'q1' }))
      s.click(Locator.attr('data-queue-action', 'discard')).emitted(QueueEvents.Discard({ id: 'q1' }))
      s.click(Locator.attr('data-part', 'queue-header'))
      s.click(Locator.attr('data-queue-action', 'send-unconfirmed')).emitted(QueueEvents.SendAgain({ id: 'q1' }))
    }),
  )

  it.effect('the folded line has one button while a message is unconfirmed: Send all waits for the open queue', () =>
    Effect.gen(function* () {
      const s = yield* drawn([entry('unconfirmed')])
      const sendAll = Locator.attr('data-queue-action', 'send-all')
      s.expectMount(queueDrag)
      s.subscription(
        Subscription.keyOf('queue', ['t1', 'v1']),
        QueueMessage.Loaded({ messages: [queued('q2', 'second'), queued('q3', 'third')], paused: false, held: null }),
      ).emitted(read('q2', 'q3'))
      s.expect(sendAll).toHaveCount(1)
      s.click(Locator.attr('data-part', 'queue-header')).expect(sendAll).toBeAbsent()
      s.expect(Locator.attr('data-queue-action', 'send-unconfirmed')).toHaveCount(1)
    }),
  )

  it.effect('a queue the server has not answered for says it is being checked, never that it is empty', () =>
    Effect.gen(function* () {
      const s = yield* drawn([])
      s.subscription(Subscription.keyOf('waited', ''), QueueMessage.Waited({ ids: [] }))
      s.expect(Locator.attr('data-queue-shown')).toHaveText(/Checking for queued messages…/u)
      s.subscription(Subscription.keyOf('queue', ['t1', 'v1']), QueueMessage.Loaded({ messages: [], paused: false, held: null })).emitted(read())
      s.expect(Locator.attr('data-queue-shown')).toBeAbsent()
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
        pending: [entry('sending')],
        ...unsent,
      })
      pressed
        .expectMount(queueDrag)
        .expect(pending)
        .toHaveText(/check the subagents.*Sending…/u)
      pressed.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/1 queued/u)
      // The server may be slow: what the person can do with the message does not wait for it.
      pressed.click(Locator.inside(pending, Locator.attr('data-queue-action', 'take-back'))).emitted(QueueEvents.TakeBack({ id: 'q1' }))
      pressed.click(Locator.inside(pending, Locator.attr('data-queue-action', 'discard'))).emitted(QueueEvents.Discard({ id: 'q1' }))
      pressed.expect(Locator.inside(pending, Locator.attr('data-queue-action'))).toHaveCount(2)

      // Answered, then read back: the stored row stands for it, drawn once; the read tells the panel to drop it.
      const answered = yield* HtmlScene.make(Queue, {
        panel: 'p1',
        threadId: 't1',
        version: 'v2',
        busy: true,
        paused: null,
        pending: [entry('queued')],
        ...unsent,
      })
      answered.expectMount(queueDrag).expect(pending).toHaveCount(1)
      answered.expect(Locator.inside(pending, Locator.attr('data-queue-action'))).toBeAbsent()
      answered
        .subscription(
          Subscription.keyOf('queue', ['t1', 'v2']),
          QueueMessage.Loaded({ messages: [queued('q1', 'check the subagents')], paused: false, held: null }),
        )
        .emitted(read('q1'))
      answered.expect(pending).toBeAbsent()
      answered.expect(Locator.attr('data-queued')).toHaveCount(1)
      answered.expect(Locator.attr('data-part', 'queue-header')).toHaveText(/1 queued/u)
    }),
  )

  // Owner 2026-12-26: a guest's message waits for a turn of its own, and the owner sees whose it is.
  it.effect('a row somebody else wrote names them, and a person’s own row names nobody', () =>
    Effect.gen(function* () {
      const key = Subscription.keyOf('queue', ['t1', 'v1'])
      const writer = Locator.attr('data-queue-writer')
      const s = yield* drawn([])
      const theirs = { ...queued('q1', 'from the guest'), sender: { id: 'guest:inv_t:1', kind: 'human' as const } }
      const mine = { ...queued('q2', 'from me'), sender: { id: 'local', kind: 'human' as const } }
      s.subscription(key, QueueMessage.Loaded({ messages: [theirs, mine], paused: false, held: null }))
        .emitted(read('q1', 'q2'))
        .expectMount(queueDrag)
      s.expect(writer).toBeAbsent()
      s.subscription(key, QueueMessage.Named({ writers: { 'guest:inv_t:1': 'Bea' } }))
      s.expect(Locator.inside(row('q1'), writer)).toHaveText('Bea')
      s.expect(row('q1')).toHaveAttribute('aria-label', /^Queued 1 of 2, from Bea: from the guest/u)
      s.expect(Locator.inside(row('q2'), writer)).toBeAbsent()
    }),
  )
})
