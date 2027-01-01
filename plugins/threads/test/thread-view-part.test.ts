import type { Command } from '@effect/ui'
import { assert, beforeAll, beforeEach, describe, it } from '@effect/vitest'
import type { Message as ThreadMessage, MessagesEvent, TurnSummary } from '@notrecode/threads/contracts'
import { Effect, Option, Schema, Stream } from 'effect'
import { KernelClient } from '@notrecode/web-plugin/client'
import { attachmentReads } from '@notrecode/web-plugin/attachment-reads'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { ThreadPictures } from '../src/ui/thread-pictures.ts'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { viewer } from '@notrecode/web-plugin/viewer'
import { earlyDrops } from '@notrecode/threads/web/attachments'
import { SteerAnswer } from '@notrecode/threads/web/thread-send'
import { openThread, Recording, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { timelinePage, windowItems } from '@notrecode/threads/timeline'
import { FindInThread } from '@notrecode/threads/find-in-thread'

const threadViewInitial = (threadId: string, title: string) => openThread(ThreadViewPart.init().model, threadId, title, undefined)

/** What a Command was issued with; an `Interrupt` carries none. */
const argsOf = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined || command._tag === 'Interrupt' ? undefined : command.args)
// The find bar's code loads the way the bar's first open loads it; these tests send the bar's messages straight to `update`.
beforeAll(() => Effect.runPromise(ThreadViewPart.loadFind))

/** Which part of the find question a `FindMessages` asks, and from where. */
const argsField = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined ? undefined : decodeAsked(argsOf(command)))
const decodeAsked = Schema.decodeUnknownSync(
  Schema.Struct({ part: Schema.String, before: Schema.optional(Schema.Number), after: Schema.optional(Schema.Number) }),
)

const message = (seq: number): ThreadMessage => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text', text: `#${seq}` }],
  author: { id: 'alice', kind: 'human', installation: null },
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at: seq,
})

const send = (model: ThreadViewModel, message: ThreadViewMessage) => ThreadViewPart.update(model, message)

const received = (event: MessagesEvent) => Schema.decodeUnknownSync(ThreadViewMessage)({ _tag: 'ReceivedMessages', event })

describe('thread view preferences', () => {
  it.effect('reads `web.threadMarks` when the shell names pageSettings after this module loaded', () => {
    const none: KernelClient['Service'] = {
      participant: { id: 'local', kind: 'human' },
      invoke: operation => Effect.die(`no ${operation.id} in this test`),
      invokeById: operation => Effect.die(`no ${operation} in this test`),
      stream: operation => Stream.die(`no ${operation.id} in this test`),
      generations: Stream.empty,
      status: Stream.empty,
      nextAttempt: Stream.empty,
      retryNow: Effect.void,
      protocol: Effect.succeed(2),
      backlog: Effect.succeed({ streams: 0, queued: 0 }),
    }
    return Effect.gen(function* () {
      const previous = pageSettings.of()
      pageSettings.provide({
        follow: keys => Stream.succeed(keys.map(key => (key === 'web.threadMarks' ? 'list' : undefined))),
        thread: () => Effect.succeed(undefined),
        threadSets: () => Effect.succeed(false),
        setThread: () => Effect.void,
        unsetThread: () => Effect.void,
        setInstallation: () => Effect.void,
        unsetInstallation: () => Effect.void,
      })
      try {
        const model = openThread(ThreadViewPart.init().model, 't1', 'Fix login', undefined)
        const subscription = ThreadViewPart.subscriptions(model, message => message, 'p').find(each => each.name === 'p/preferences')
        assert.ok(subscription !== undefined, 'the preferences subscription is listed')
        const messages = yield* Stream.runCollect(subscription.stream).pipe(Effect.provideService(KernelClient, KernelClient.of(none)))
        const preferences = [...messages].flatMap(each => (each._tag === 'ReceivedPreferences' ? [each] : []))
        assert.deepStrictEqual(
          preferences.map(each => each.threadMarks),
          ['list'],
        )
      } finally {
        pageSettings.provide(previous)
      }
    })
  })

  it('follows `web.fontSize` within 13–18 px and keeps 14 for anything else', () => {
    const sized = (fontSize: Schema.Json | undefined) => ThreadViewPart.preferencesOf({ toolCalls: undefined, busyEnter: undefined, fontSize }).fontSize
    assert.deepStrictEqual([13, 16, 18].map(sized), [13, 16, 18])
    assert.deepStrictEqual([undefined, 12, 19, 15.5, '16', null].map(sized), [14, 14, 14, 14, 14, 14])
    const model = ThreadViewPart.init().model
    assert.strictEqual(model.fontSize, 14, 'the default before the setting is read')
    assert.strictEqual(send(model, ThreadViewPart.preferencesOf({ toolCalls: 'open', busyEnter: 'steer', fontSize: 17 })).model.fontSize, 17)
  })

  it('tints your messages unless you choose grey', () => {
    const chosen = (tintOwnMessages: Schema.Json | undefined) =>
      ThreadViewPart.preferencesOf({ toolCalls: undefined, busyEnter: undefined, fontSize: undefined, tintOwnMessages }).tintOwnMessages
    assert.deepStrictEqual([undefined, true, false].map(chosen), [true, true, false])
  })

  it('goes to the message after a send, unless the setting says to stay', () => {
    const chosen = (afterSend: Schema.Json | undefined) =>
      ThreadViewPart.preferencesOf({ toolCalls: undefined, busyEnter: undefined, fontSize: undefined, afterSend }).afterSend
    assert.deepStrictEqual(['stay', 'go', undefined, 'other'].map(chosen), ['stay', 'go', 'go', 'go'])
  })

  it('keeps the settings it read when another thread opens: their stream says nothing again', () => {
    const settings = ThreadViewPart.preferencesOf({
      toolCalls: 'open',
      busyEnter: 'steer',
      fontSize: 17,
      forceStopAfter: 30,
      afterSend: 'stay',
      threadMarks: 'list',
    })
    const read = send(threadViewInitial('t1', 'Fix login'), settings).model
    const { foldsOpen, busyEnter, fontSize, forceStopAfterMillis, afterSend, threadMarks } = openThread(read, 't2', 'Add an index', undefined)
    assert.deepStrictEqual(
      { foldsOpen, busyEnter, fontSize, forceStopAfterMillis, afterSend, threadMarks },
      { foldsOpen: true, busyEnter: 'steer', fontSize: 17, forceStopAfterMillis: 30_000, afterSend: 'stay', threadMarks: 'list' },
    )
  })
})

describe('thread view recall', () => {
  it('↑ recalls the person’s earlier messages into the empty draft; an edit ends the recall', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), messages: [message(1), message(2)] }
    const once = send(model, ThreadViewMessage.Recalled({ step: 'older' })).model
    assert.strictEqual(once.draft, '#2')
    const twice = send(once, ThreadViewMessage.Recalled({ step: 'older' })).model
    assert.strictEqual(twice.draft, '#1')
    assert.strictEqual(send(twice, ThreadViewMessage.Recalled({ step: 'newer' })).model.draft, '#2')
    assert.strictEqual(send(twice, ThreadViewMessage.Recalled({ step: 'leave' })).model.draft, '')
    const edited = send(once, ThreadViewMessage.UpdatedDraft({ value: '#2 and more' })).model
    assert.strictEqual(send(edited, ThreadViewMessage.Recalled({ step: 'older' })).model.draft, '#2 and more')
  })

  it('RestoredDraft replaces the whole draft and its attachments, keeping image tokens', () => {
    const picture = { name: 'shot.png', mediaType: 'image/png', size: 4, dataUrl: 'data:image/png;base64,AAAA', imageRef: '@Image2' }
    const started = { ...threadViewInitial('t1', 'Fix login'), draft: 'old text', recall: { index: 0, shown: 'old text' } }
    const next = send(started, ThreadViewMessage.RestoredDraft({ text: 'new @Image2', files: [picture] })).model
    assert.strictEqual(next.draft, 'new @Image2')
    assert.deepStrictEqual(next.pending, [picture])
    assert.isNull(next.recall)
    assert.deepStrictEqual(next.draftCaret, { value: 'new @Image2', offset: 11 })
    const cleared = send(next, ThreadViewMessage.RestoredDraft({ text: '', files: [] })).model
    assert.strictEqual(cleared.draft, '')
    assert.deepStrictEqual(cleared.pending, [])
  })
})

describe('thread view messages', () => {
  it('a resumed snapshot merges by id instead of replacing the messages already shown', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), messages: [message(1), message(2)] }
    // A watch that resumed at seq 2 snapshots only what came after it; the two messages already drawn must stay.
    const next = ThreadViewPart.update(model, received({ _tag: 'Snapshot', thread: 't1', messages: [message(3)], cursor: 3 }))
    assert.deepStrictEqual(
      next.model.messages.map(item => item.seq),
      [1, 2, 3],
    )
  })

  it('a long snapshot merges in one pass: seq is read O(n log n) times, not once per message per message', () => {
    const count = 2_000
    let reads = 0
    // Plain objects with a counting getter: the update must not copy and re-sort the list per arrived message.
    const counted = Array.from({ length: count }, (_, index) => {
      const plain = message(count - index)
      return Object.defineProperty({ ...plain }, 'seq', {
        enumerable: true,
        get: () => {
          reads++
          return plain.seq
        },
      })
    })
    const model = { ...threadViewInitial('t1', 'Long'), messages: [] }
    const event: MessagesEvent = { _tag: 'Snapshot', thread: 't1', messages: counted, cursor: count }
    const next = ThreadViewPart.update(model, { _tag: 'ReceivedMessages', event })
    assert.strictEqual(next.model.messages.length, count)
    assert.strictEqual(next.model.messages[0]?.id, 'm1')
    assert.isBelow(reads, 40 * count * Math.log2(count))
  })

  it('a delta upserts by id and keeps seq order', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), messages: [message(1), message(3)] }
    const next = ThreadViewPart.update(model, received({ _tag: 'Delta', message: message(2), cursor: 2 }))
    assert.deepStrictEqual(
      next.model.messages.map(item => item.seq),
      [1, 2, 3],
    )
  })

  it('a message sent while a turn runs steers it instead of starting another run', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), draft: 'Also check the tests', busy: true, runId: 'run-1' }
    const next = send(model, { _tag: 'Submitted' })
    assert.strictEqual(next.commands[0]?.name, 'SteerTurn')
    assert.deepStrictEqual(argsOf(next.commands[0]), {
      runId: 'run-1',
      threadId: 't1',
      text: 'Also check the tests',
      files: [],
      mode: 'next-step',
      correlationId: '',
    })
    assert.strictEqual(next.model.busy, true)
  })

  const expectedSteer = { text: 'Also name the authors', mode: 'now', runId: 'run-1', threadId: 't1', files: [], correlationId: '' }

  it('delivers an early steer to the run the first send starts', () => {
    const start = { ...threadViewInitial('t1', 'Fix login'), turnKnown: true, draft: 'First' }
    const waiting = send(start, ThreadViewMessage.Submitted({})).model
    const held = send({ ...waiting, draft: 'Also name the authors' }, ThreadViewMessage.SubmittedNow())
    assert.isFalse(held.commands.some(command => command.name === 'QueueTurn' || command.name === 'SteerTurn'))
    const started = send(held.model, ThreadViewMessage.StartedRun({ runId: 'run-1' }))
    const steers = started.commands.filter(command => command.name === 'SteerTurn')
    assert.lengthOf(steers, 1)
    assert.deepStrictEqual(argsOf(steers[0]), expectedSteer)
    assert.isEmpty(started.model.waitingSteers)
  })

  it('steers once after a delayed queue acknowledgement, in either reply order', () => {
    const start = { ...threadViewInitial('t1', 'Fix login'), draft: 'Later', busy: true, runId: 'run-1', afterSend: 'stay' as const }
    const waiting = send(start, ThreadViewMessage.SubmittedQueue()).model
    const id = waiting.sending?.queuing ?? ''
    assert.isNotEmpty(id)
    const ack = ThreadViewMessage.QueuedMessage({ threadId: 't1', id })
    const read = ThreadViewMessage.ReadQueue({ ids: [id], sendable: 1 })
    for (const [first, second] of [
      [ack, read],
      [read, ack],
    ] as const) {
      const held = send({ ...waiting, draft: 'Also name the authors' }, ThreadViewMessage.SubmittedNow())
      assert.deepStrictEqual(held.commands, [])
      assert.equal(held.model.draft, '')
      const result = send({ ...held.model, draft: 'Next draft' }, first)
      assert.deepStrictEqual(
        result.commands.map(command => command.name),
        ['SteerTurn'],
      )
      assert.deepStrictEqual(argsOf(result.commands[0]), expectedSteer)
      assert.equal(result.model.draft, 'Next draft')
      assert.deepStrictEqual(send(result.model, second).commands, [])
    }
  })

  it('the second action steers now, and does nothing while no turn runs', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), draft: 'Stop, use pnpm', busy: true, runId: 'run-1' }
    const next = send(model, { _tag: 'SubmittedNow' })
    assert.strictEqual(next.commands[0]?.name, 'SteerTurn')
    assert.deepStrictEqual(argsOf(next.commands[0]), { runId: 'run-1', threadId: 't1', text: 'Stop, use pnpm', files: [], mode: 'now', correlationId: '' })
    const idle = send({ ...model, busy: false, runId: '' }, { _tag: 'SubmittedNow' })
    assert.deepStrictEqual(idle.commands, [])
  })

  it('puts a refused steer back in the composer, then clears the draft and error only after a successful retry', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), draft: 'Keep my note', busy: true, runId: 'run-1' }
    const submitted = send(model, ThreadViewMessage.SubmittedNow()).model
    assert.strictEqual(submitted.draft, '', 'the field empties at the press')
    assert.lengthOf(send(submitted, ThreadViewMessage.SubmittedNow()).commands, 0)

    const failed = send(submitted, ThreadViewMessage.SteerFailed({ message: 'This runtime cannot steer now' })).model
    assert.strictEqual(failed.draft, 'Keep my note')
    assert.strictEqual(failed.error, 'This runtime cannot steer now')
    const retried = send(failed, ThreadViewMessage.Submitted({})).model
    const result = send(retried, ThreadViewMessage.Steered({ runId: 'run-1', delivered: 'next-step', messageId: 'm1', mode: 'next-step' })).model
    assert.strictEqual(result.draft, '')
    assert.strictEqual(result.error, '')
  })

  it('keeps what was typed after Send as the next draft once the send is acknowledged (qs-2026-12-11b D)', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), turnKnown: true, draft: 'Fix the login. No tools.' }
    const sent = send(model, { _tag: 'Submitted' }).model
    assert.strictEqual(sent.draft, '', 'the field empties at the press')
    const typed = send({ ...sent, draft: 'Then the logout' }, ThreadViewMessage.StartedRun({ runId: 'run-1' })).model
    assert.strictEqual(typed.draft, 'Then the logout')
  })

  it('a steer a runtime had to queue counts in the dock, clears the draft, and draws no bubble', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), draft: 'Run the tests after', busy: true, runId: 'run-1' }
    const sent = send(model, { _tag: 'Submitted' }).model
    assert.strictEqual(sent.draft, '', 'the field empties at the press')
    const queued = send(sent, { _tag: 'Steered', runId: 'run-1', delivered: 'queued', messageId: '', mode: 'next-step' }).model
    assert.strictEqual(queued.draft, '')
    assert.strictEqual(queued.queued, 1)
    assert.deepStrictEqual(queued.steers, {})
  })

  it('a steered bubble shows queued → delivered → applied, and a late event never moves it back', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), messages: [message(1)], busy: true, runId: 'run-1' }
    const steered = send(model, { _tag: 'Steered', runId: 'run-1', delivered: 'next-step', messageId: 'm1', mode: 'now' }).model
    assert.deepStrictEqual(steered.steers, { m1: { state: 'queued', mode: 'now' } })
    const event = (state: 'queued' | 'delivered' | 'applied') =>
      Schema.decodeUnknownSync(ThreadViewMessage)({
        _tag: 'ReceivedAgentEvent',
        event: { _tag: 'SteerDelivery', runId: 'run-1', threadId: 't1', step: 2, messageId: 'm1', messageSeq: 1, mode: 'now', state },
      })
    const delivered = ThreadViewPart.update(steered, event('delivered')).model
    const applied = ThreadViewPart.update(delivered, event('applied')).model
    assert.deepStrictEqual(applied.steers, { m1: { state: 'applied', mode: 'now' } })
    assert.deepStrictEqual(ThreadViewPart.update(applied, event('queued')).model.steers, applied.steers)
  })

  describe('Send now on a queued message', () => {
    const queued: ThreadViewModel = {
      ...threadViewInitial('t1', 'Fix login'),
      messages: [message(1)],
      busy: true,
      runId: 'run-1',
      draft: 'Something else',
      steers: { m1: { state: 'queued', mode: 'next-step' } },
    }
    const pressNow = ThreadViewMessage.DeliverSteer({ messageId: 'm1' })
    const delivery = (state: 'delivered' | 'applied') =>
      Schema.decodeUnknownSync(ThreadViewMessage)({
        _tag: 'ReceivedAgentEvent',
        event: { _tag: 'SteerDelivery', runId: 'run-1', threadId: 't1', step: 2, messageId: 'm1', messageSeq: 1, mode: 'next-step', state },
      })

    it('says so in the same update as the press, and a second press sends nothing', () => {
      const pressed = send(queued, pressNow)
      assert.deepStrictEqual(pressed.model.steers, { m1: { state: 'queued', mode: 'next-step', taking: 'sending' } })
      assert.deepStrictEqual(
        pressed.commands.map(command => command.name),
        ['TakeSteer', 'AwaitSteer'],
      )
      const again = send(pressed.model, pressNow)
      assert.deepStrictEqual(again.commands, [])
      assert.strictEqual(again.model, pressed.model)
    })

    it('a late server: the row says so once, and the delivery clears it', () => {
      const pressed = send(queued, pressNow).model
      const slow = send(pressed, ThreadViewMessage.SteerSlow({ messageId: 'm1' })).model
      assert.strictEqual(slow.steers['m1']?.taking, 'slow')
      assert.deepStrictEqual(send(slow, pressNow).commands, [])
      const delivered = send(slow, delivery('delivered')).model
      assert.deepStrictEqual(delivered.steers, { m1: { state: 'delivered', mode: 'next-step' } })
      // The timer and a refusal that arrive after the message was read change nothing.
      assert.deepStrictEqual(send(delivered, ThreadViewMessage.SteerSlow({ messageId: 'm1' })).model.steers, delivered.steers)
      assert.deepStrictEqual(send(delivered, ThreadViewMessage.SteerRefused({ messageId: 'm1', reason: 'late' })).model.steers, delivered.steers)
    })

    it('a refusal puts the message back with the reason, leaves the composer alone, and can be pressed again', () => {
      const refused = send(send(queued, pressNow).model, ThreadViewMessage.SteerRefused({ messageId: 'm1', reason: 'Still queued: offline' })).model
      assert.deepStrictEqual(refused.steers, { m1: { state: 'queued', mode: 'next-step', refused: 'Still queued: offline' } })
      assert.strictEqual(refused.draft, 'Something else')
      assert.strictEqual(refused.error, '')
      // The first press's timer does not turn the refusal into a wait.
      assert.deepStrictEqual(send(refused, ThreadViewMessage.SteerSlow({ messageId: 'm1' })).model.steers, refused.steers)
      assert.deepStrictEqual(send(refused, pressNow).model.steers, { m1: { state: 'queued', mode: 'next-step', taking: 'sending' } })
    })

    it('a turn the press cannot reach: the row says when the agent reads the message, in the words Send all gives it', () => {
      const answered = (reason: 'step-end' | 'turn-end') => send(send(queued, pressNow).model, SteerAnswer.shown('m1', { delivered: false, reason })).model
      assert.deepStrictEqual(answered('step-end').steers, { m1: { state: 'queued', mode: 'next-step', refused: 'Sent, read at the next step' } })
      assert.deepStrictEqual(answered('turn-end').steers, { m1: { state: 'queued', mode: 'next-step', refused: 'Sent, read when this turn ends' } })
    })

    describe('while it is still in the queue and another server drives the turn', () => {
      // The row's id is the correlation id its message is posted under.
      const row = { ...message(2), correlationId: 'row-1' }
      const waiting = send({ ...queued, snapshotted: true, steers: {} }, ThreadViewMessage.SentQueued({ id: 'row-1' })).model
      const landed = send(waiting, received({ _tag: 'Delta', message: row, cursor: 2 })).model
      const step = (state: 'queued' | 'delivered', messageId = 'm2') =>
        Schema.decodeUnknownSync(ThreadViewMessage)({
          _tag: 'ReceivedAgentEvent',
          event: { _tag: 'SteerDelivery', runId: 'run-1', threadId: 't1', step: 2, messageId, messageSeq: 2, mode: 'next-step', state },
        })
      const steerOf = (model: ThreadViewModel) => {
        const drawn = ThreadViewPart.rows(model).find(item => item._tag === 'User' && item.messageId === 'm2')
        return drawn?._tag === 'User' ? drawn.steer : undefined
      }

      it('its message landing reads the queue again, once, with no turn starting or ending', () => {
        assert.strictEqual(landed.queued, waiting.queued + 1)
        assert.strictEqual(landed.runId, waiting.runId)
        assert.strictEqual(send(landed, received({ _tag: 'Delta', message: row, cursor: 2 })).model.queued, landed.queued, 'the same message told again')
      })

      it('a message that is not a person’s reads nothing, and neither does the first page', () => {
        const reply: ThreadMessage = { ...message(3), author: { id: 'default', kind: 'agent', installation: null } }
        assert.strictEqual(send(landed, received({ _tag: 'Delta', message: reply, cursor: 3 })).model.queued, landed.queued)
        const opening = { ...waiting, messages: [], snapshotted: false }
        assert.strictEqual(send(opening, received({ _tag: 'Snapshot', thread: 't1', messages: [row], cursor: 2 })).model.queued, waiting.queued)
      })

      it('a reader on an older page still gets the queue read again', () => {
        assert.strictEqual(send({ ...waiting, later: 1 }, received({ _tag: 'Delta', message: row, cursor: 2 })).model.queued, waiting.queued + 1)
      })

      it('the bubble shows the press on its way instead of a second Send now, until the turn reads it', () => {
        const held = send(landed, step('queued')).model
        assert.deepStrictEqual(steerOf(held), { state: 'queued', mode: 'next-step', taking: 'sending' })
        const slow = send(held, ThreadViewMessage.SteerSlow({ messageId: 'row-1' })).model
        assert.deepStrictEqual(steerOf(slow), { state: 'queued', mode: 'next-step', taking: 'slow' })
        const read = send(slow, step('delivered')).model
        assert.deepStrictEqual(read.steers, { m2: { state: 'delivered', mode: 'next-step' } }, 'nothing is on its way any more')
      })

      it('another message being read leaves the press alone', () => {
        const other = send(send(landed, step('queued')).model, step('delivered', 'm1')).model
        assert.strictEqual(steerOf(other)?.taking, 'sending')
      })

      it('a running turn that takes it here still gets its Send now', () => {
        const held = send(landed, step('queued')).model
        const answered = send(held, ThreadViewMessage.QueuedSent({ id: 'row-1', sent: true, posted: 'm2' }))
        assert.deepStrictEqual(
          answered.commands.map(command => command.name),
          ['TakeSteer', 'AwaitSteer'],
        )
      })
    })

    it('without a running turn the row says what to do, and sends nothing', () => {
      const pressed = send({ ...queued, runId: '', busy: false }, pressNow)
      assert.deepStrictEqual(pressed.commands, [])
      assert.match(pressed.model.steers['m1']?.refused ?? '', /^No turn is running/u)
    })
  })

  it('the next run uses the model and the effort the picker set for the thread', () => {
    const model = {
      ...threadViewInitial('t1', 'Fix login'),
      turnKnown: true,
      draft: 'Say hi',
      agent: { id: 'reviewer', model: 'scripted/alt' },
      effort: 'high',
    }
    const next = send(model, { _tag: 'Submitted' })
    assert.strictEqual(next.commands[0]?.name, 'SendMessage')
    assert.deepStrictEqual(argsOf(next.commands[0]), {
      threadId: 't1',
      text: 'Say hi',
      agentId: 'reviewer',
      model: 'scripted/alt',
      effort: 'high',
      route: null,
      keepRoute: false,
      files: [],
      correlationId: next.model.ownSend?.key,
    })
    // A picked route rides with the send: the turn runs that account, model and effort.
    const route = { model: 'scripted/alt', account: 'team-key', effort: 'high' as const }
    const routed = send({ ...model, route }, { _tag: 'Submitted' })
    assert.deepInclude(argsOf(routed.commands[0]), { route, keepRoute: false })
  })

  // Owner 2026-12-11: a confirm pressed again must act once. A send that failed may still have reached the server, so the
  // same words go under the same id again; the server would answer edited words with the first message.
  it('a failed send keeps its id for the same words and files, and only for those', () => {
    const sent = send({ ...threadViewInitial('t1', 'Fix login'), turnKnown: true, draft: 'Say hi' }, { _tag: 'Submitted' })
    const key = sent.model.ownSend?.key ?? ''
    assert.notStrictEqual(key, '')
    const failed = send(sent.model, ThreadViewMessage.SendFailed({ message: 'refused', tag: '', posted: false })).model
    const keyOf = (model: typeof failed) => send(model, { _tag: 'Submitted' }).model.ownSend?.key
    const file = { name: 'a.png', mediaType: 'image/png', size: 1, dataUrl: 'data:image/png;base64,AA==' }
    assert.strictEqual(keyOf(failed), key)
    assert.notStrictEqual(keyOf({ ...failed, draft: 'Say hi to Lee' }), key)
    assert.notStrictEqual(keyOf({ ...failed, pending: [file] }), key)
    const started = send(sent.model, ThreadViewMessage.StartedRun({ runId: 'r1' })).model
    assert.notStrictEqual(keyOf({ ...started, busy: false, draft: 'Say hi' }), key, 'the same words after an answered send are another message')
  })

  it('a press while the last send is unanswered queues the new words behind it instead of dropping them', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), turnKnown: true, draft: 'Fix the login' }
    const sent = send(model, { _tag: 'Submitted' })
    assert.strictEqual(sent.commands[0]?.name, 'SendMessage')
    const pressed = send({ ...sent.model, draft: 'and the logout' }, { _tag: 'Submitted' })
    assert.deepStrictEqual(pressed.commands, [], 'an idle thread would take it at once, before the first one')
    const id = ThreadViewPart.ownQueuing(pressed.model)[0]?.id ?? ''
    assert.notStrictEqual(id, '', 'the press has its own id')
    assert.strictEqual(pressed.model.draft, '', 'the queued words leave the field')
    assert.lengthOf(send(pressed.model, { _tag: 'Submitted' }).commands, 0, 'a press with nothing new does nothing')

    const started = send(pressed.model, ThreadViewMessage.StartedRun({ runId: 'run-1' }))
    assert.strictEqual(started.model.draft, '', 'the first send’s ack clears what it sent')
    assert.deepStrictEqual(argsOf(started.commands[0]), { threadId: 't1', id, text: 'and the logout', files: [], annotations: [], place: null })
    const queued = send(started.model, ThreadViewMessage.QueuedMessage({ threadId: 't1', id })).model
    assert.strictEqual(queued.queued, 1, 'the dock’s queue part reads itself again')

    const failed = send(started.model, ThreadViewMessage.QueueFailed({ threadId: 't1', id, message: 'Could not queue it: the queue is offline' })).model
    assert.strictEqual(failed.draft, 'and the logout', 'a queue that failed gives the words back')
    assert.strictEqual(failed.error, 'Could not queue it: the queue is offline')
  })

  it('an empty draft sends what the attachment row holds alone, for its own thread only, and nothing once it is gone', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), turnKnown: true }
    assert.lengthOf(send(model, { _tag: 'Submitted' }).commands, 0, 'nothing to send')
    const other = send(model, ThreadViewMessage.ChangedSendable({ threadId: 't2', item: 'annotations.chip', ids: ['b1', 'b2'] })).model
    assert.isFalse(ThreadViewPart.sendsAlone(other), "another thread's drafts do not ride here")
    const held = send(other, ThreadViewMessage.ChangedSendable({ threadId: 't1', item: 'annotations.chip', ids: ['a1'] })).model
    assert.isTrue(ThreadViewPart.sendsAlone(held))
    const sent = send(held, { _tag: 'Submitted' })
    assert.strictEqual(sent.commands[0]?.name, 'SendMessage')
    assert.deepInclude(argsOf(sent.commands[0]), { threadId: 't1', text: '', files: [], annotations: ['a1'] }, 'the send lists only this thread’s drafts')
    assert.isFalse(ThreadViewPart.sendsAlone(sent.model), 'they left the composer with the press, before any answer')
    assert.isTrue(ThreadViewPart.sendsAlone(openThread(held, 't1', 'Fix login', undefined)), 'a reopen keeps what the mounted chip said')
    const settled = send(held, ThreadViewMessage.ChangedSendable({ threadId: 't1', item: 'annotations.chip', ids: [] })).model
    assert.isFalse(ThreadViewPart.sendsAlone(settled))
  })

  it('a first message creates the thread, tells the shell, then runs the turn', () => {
    const model = { ...threadViewInitial('', ''), draft: 'New topic' }
    const next = send(model, { _tag: 'Submitted' })
    assert.strictEqual(next.commands[0]?.name, 'CreateThread')
    assert.deepStrictEqual(argsOf(next.commands[0]), {
      text: 'New topic',
      title: 'New topic',
      project: '',
      listFolder: '',
      start: { mode: 'folder', base: '', host: '', vcs: null },
      settings: {},
      correlationId: next.model.ownSend?.key,
      textOnly: true,
    })
    // QA 2026-12-11 codex-b E: the create posts the text, so the turn's send must not post it again.
    const created = send(
      next.model,
      ThreadViewMessage.CreatedThread({ threadId: 't9', title: 'New topic', text: 'New topic', correlationId: '', posted: true }),
    )
    assert.deepInclude(argsOf(created.commands[0]), { threadId: 't9', posted: true })
  })

  it('a new thread takes the settings its composer drafted when its first message creates it; a thread that exists keeps none', () => {
    const fresh = { ...threadViewInitial('', ''), draft: 'Review it' }
    const drafted = send(fresh, ThreadViewMessage.DraftedSetting({ key: 'agent-presets.preset', value: 'careful' })).model
    const other = send(drafted, ThreadViewMessage.DraftedSetting({ key: 'other.setting', value: 'x' })).model
    const dropped = send(other, ThreadViewMessage.DraftedSetting({ key: 'other.setting', value: null })).model
    const created = send(dropped, { _tag: 'Submitted' })
    assert.deepInclude(argsOf(created.commands[0]), { settings: { 'agent-presets.preset': 'careful' } })
    const after = send(
      created.model,
      ThreadViewMessage.CreatedThread({ threadId: 't9', title: 'Review it', text: 'Review it', correlationId: '', posted: false }),
    ).model
    assert.deepStrictEqual(after.drafted, {}, 'the thread holds them now')
    const existing = threadViewInitial('t1', 'Fix login')
    assert.deepStrictEqual(send(existing, ThreadViewMessage.DraftedSetting({ key: 'agent-presets.preset', value: 'careful' })).model.drafted, {})
  })

  it('a new thread’s drafted approval mode reaches the create, which holds the text back for it', () => {
    // The mode is written with its own operation before the message is posted, so a refusal leaves the text in the composer
    // and starts no turn: the create therefore carries the mode and no text, and the message goes after it.
    const fresh = { ...threadViewInitial('', ''), draft: 'Review it' }
    const drafted = send(fresh, ThreadViewMessage.DraftedSetting({ key: 'approvals.mode', value: 'auto-edit' })).model
    const created = send(drafted, { _tag: 'Submitted' })
    assert.deepInclude(argsOf(created.commands[0]), { settings: { 'approvals.mode': 'auto-edit' }, text: 'Review it', textOnly: true })
  })

  it('a drafted approval mode stops the send when the new thread starts on another machine, which takes no drafted settings', () => {
    // The paired start carries no settings and posts the text itself, so a picked mode would be dropped there and the thread
    // would run under that machine's own mode, possibly full access: the send stops, the words stay, and the reason names the
    // two ways out.
    const elsewhere = { ...threadViewInitial('', ''), draft: 'Review it', start: { mode: 'folder' as const, base: '', host: 'build-box', vcs: null } }
    const drafted = send(elsewhere, ThreadViewMessage.DraftedSetting({ key: 'approvals.mode', value: 'full-access' })).model
    const refused = send(drafted, { _tag: 'Submitted' })
    assert.lengthOf(refused.commands, 0, 'nothing starts on the other machine')
    assert.strictEqual(refused.model.draft, 'Review it', 'the words stay in the composer')
    assert.match(refused.model.error, /another machine/u)
    assert.match(refused.model.error, /start the thread on this machine/u)
    // The same start without a drafted mode sends as before, and so does a drafted mode on this machine.
    assert.strictEqual(send(elsewhere, { _tag: 'Submitted' }).commands[0]?.name, 'CreateThread', 'no mode drafted, nothing to lose')
    const home = send(
      { ...threadViewInitial('', ''), draft: 'Review it' },
      ThreadViewMessage.DraftedSetting({ key: 'approvals.mode', value: 'full-access' }),
    ).model
    assert.strictEqual(send(home, { _tag: 'Submitted' }).commands[0]?.name, 'CreateThread')
  })

  it('the start bar picks where the new thread works and the machine it runs on; a thread that exists never moves', () => {
    const fresh = { ...threadViewInitial('', ''), draft: 'Fix it', project: '/srv/app' }
    // The folder's options name its repository and the pick remembered for it.
    const loaded = send(fresh, ThreadViewMessage.LoadedStart({ project: '/srv/app', host: '', vcs: 'git', base: 'main', mode: 'workspace' })).model
    assert.deepStrictEqual(loaded.start, { mode: 'workspace', base: 'main', host: '', vcs: 'git' })
    // An answer for a folder the page left since is dropped.
    assert.deepStrictEqual(
      send(fresh, ThreadViewMessage.LoadedStart({ project: '/srv/other', host: '', vcs: 'git', base: 'main', mode: 'workspace' })).model.start,
      fresh.start,
    )
    const picked = send(loaded, ThreadViewMessage.ChoseWhere({ mode: 'workspace', base: 'release' })).model
    assert.deepInclude(argsOf(send(picked, { _tag: 'Submitted' }).commands[0]), {
      project: '/srv/app',
      start: { mode: 'workspace', base: 'release', host: '', vcs: 'git' },
    })
    // Another machine is asked for the folder first; the way of working starts again from that machine's own.
    const moved = send(picked, ThreadViewMessage.ChoseHost({ host: 'worker-b' }))
    const elsewhere = moved.model
    assert.deepStrictEqual(
      { project: elsewhere.project, checking: elsewhere.checkingFolder, start: elsewhere.start },
      { project: '/srv/app', checking: true, start: { mode: 'folder', base: '', host: 'worker-b', vcs: null } },
    )
    assert.deepStrictEqual(argsOf(moved.commands[0]), { host: 'worker-b', project: '/srv/app' })
    const started = send(
      { ...elsewhere, busy: true },
      ThreadViewMessage.StartedElsewhere({ host: 'worker-b', threadId: 'th_9', link: 'http://b/?thread=th_9#login=x' }),
    ).model
    assert.deepStrictEqual(
      { busy: started.busy, elsewhere: started.elsewhere },
      { busy: false, elsewhere: { host: 'worker-b', threadId: 'th_9', link: 'http://b/?thread=th_9#login=x' } },
    )
    const existing = threadViewInitial('t1', 'Fix login')
    assert.deepStrictEqual(send(existing, ThreadViewMessage.ChoseWhere({ mode: 'workspace', base: 'main' })).model.start, existing.start)
    assert.deepStrictEqual(send(existing, ThreadViewMessage.ChoseHost({ host: 'worker-b' })).model.start, existing.start)
  })

  it('a new thread is created in the folder its chip chose; a thread that exists never moves', () => {
    const chosen = send({ ...threadViewInitial('', ''), draft: 'In the app' }, ThreadViewMessage.ChoseFolder({ project: '/srv/app' })).model
    assert.strictEqual(chosen.project, '/srv/app')
    assert.deepInclude(argsOf(send(chosen, { _tag: 'Submitted' }).commands[0]), { project: '/srv/app' })
    const opened = openThread(ThreadViewPart.init().model, '', '', undefined, '/srv/tab')
    assert.strictEqual(opened.project, '/srv/tab', 'a new-thread tab opened in a folder starts there')
    const existing = threadViewInitial('t1', 'Fix login')
    assert.strictEqual(send(existing, ThreadViewMessage.ChoseFolder({ project: '/srv/app' })).model.project, '')
  })

  it('a send a WebMCP page action asked for carries its correlation id to every kernel call', () => {
    const correlationId = 'webmcp:page.composer.send:1'
    const created = send({ ...threadViewInitial('', ''), draft: 'From an agent' }, { _tag: 'Submitted', correlationId })
    const key = created.model.ownSend?.key ?? ''
    assert.isTrue(key.startsWith(correlationId), 'the press adds its own part, so a second page action is never taken for the first')
    assert.deepInclude(argsOf(created.commands[0]), { correlationId: key })
    const sent = send(created.model, { _tag: 'CreatedThread', threadId: 't9', title: 'From an agent', text: 'From an agent', correlationId: key, posted: true })
    assert.deepInclude(argsOf(sent.commands[0]), { threadId: 't9', correlationId: key })
    const steered = send({ ...threadViewInitial('t1', 'Fix login'), busy: true, runId: 'run-1', draft: 'Also' }, { _tag: 'Submitted', correlationId })
    assert.deepInclude(argsOf(steered.commands[0]), { runId: 'run-1', correlationId })
  })

  it('a first send with nothing picked names no agent, model or route, so the server starts the installation’s route', () => {
    const context = ThreadViewMessage.ReceivedContext({ me: 'alice', agentId: 'default', model: '', agents: {}, profiles: [] })
    const fresh = send({ ...threadViewInitial('', ''), draft: 'Hi' }, context).model
    const created = send(fresh, { _tag: 'Submitted' })
    const sent = send(created.model, ThreadViewMessage.CreatedThread({ threadId: 't9', title: 'Hi', text: 'Hi', correlationId: '', posted: false }))
    assert.deepInclude(argsOf(sent.commands[0]), { threadId: 't9', agentId: '', model: '', route: null })
    const existing = send({ ...threadViewInitial('t1', 'Fix login'), turnKnown: true, draft: 'Again' }, context).model
    assert.deepInclude(argsOf(send(existing, { _tag: 'Submitted' }).commands[0]), { agentId: '', model: '', route: null })
    const picked = openThread(fresh, 't2', 'Picked', { id: 'codex', model: 'codex/gpt-6-sol' })
    assert.deepInclude(argsOf(send({ ...picked, turnKnown: true, draft: 'Go' }, { _tag: 'Submitted' }).commands[0]), {
      agentId: 'codex',
      model: 'codex/gpt-6-sol',
    })
  })

  it('a page that created its thread watches the turn from where agent.run says it began, not from when the watch opens', () => {
    const watch = (model: ThreadViewModel) =>
      ThreadViewPart.subscriptions(model, message => message)
        .map(each => each.key)
        .filter(key => key.split(':')[0] === 'agent')
    const created = send(
      { ...threadViewInitial('', ''), draft: 'Hi' },
      ThreadViewMessage.CreatedThread({ threadId: 't9', title: 'Hi', text: 'Hi', correlationId: '', posted: true }),
    ).model
    assert.deepStrictEqual(watch(created), [], 'a watch opened beside agent.run loses what the turn says before it attaches')
    const started = send(created, ThreadViewMessage.StartedRun({ runId: 'r1', eventsFrom: 40 })).model
    assert.strictEqual(started.agentFrom, 40)
    assert.lengthOf(watch(started), 1)

    // Each event moves the place a watch opened again starts at; the running watch stays the same one.
    const step = { _tag: 'StepStarted', threadId: 't9', runId: 'r1', step: 1 } as const
    const read = send(started, ThreadViewMessage.ReceivedAgentEvent({ event: step, cursor: 41 })).model
    assert.strictEqual(read.agentFrom, 41)
    assert.deepStrictEqual(watch(read), watch(started))
    assert.strictEqual(send(read, ThreadViewMessage.StartedRun({ runId: 'r2', eventsFrom: 90 })).model.agentFrom, 41, 'a later turn goes on in the same watch')

    // A runtime that names no offset, or a turn that never started: the thread is watched live.
    for (const answer of [ThreadViewMessage.StartedRun({ runId: 'r1' }), ThreadViewMessage.SendFailed({ message: 'offline', tag: '', posted: true })]) {
      const live = send(created, answer).model
      assert.isNull(live.agentFrom)
      assert.lengthOf(watch(live), 1)
    }
    // A thread that was opened, not created here, is watched live from the start: its events move no watch.
    const opened = threadViewInitial('t1', 'Fix login')
    assert.isNull(opened.agentFrom)
    assert.lengthOf(watch(opened), 1)
    const heard = send(opened, ThreadViewMessage.ReceivedAgentEvent({ event: { ...step, threadId: 't1' }, cursor: 7 })).model
    assert.deepStrictEqual(watch(heard), watch(opened))
  })

  it('an event log that began again makes the page read the thread again and forget the turn it showed', () => {
    const keys = (model: ThreadViewModel) =>
      ThreadViewPart.subscriptions(model, message => message)
        .map(each => each.key)
        .filter(key => ['agent', 'messages', 'lastRun'].includes(key.split(':')[0] ?? ''))
    const shown = {
      ...threadViewInitial('t1', 'Fix login'),
      messages: [message(4), message(5)],
      draft: 'half a sentence',
      busy: true,
      runId: 'r1',
      approvalCallId: 'c1',
      toolStatus: { c0: 'done', c1: 'running' } as const,
      agentFrom: 900,
    }
    const again = send(shown, ThreadViewMessage.RestartedAgentEvents({ cursor: 0 })).model
    assert.deepInclude(again, { busy: false, runId: '', approvalCallId: '', toolStatus: {}, agentFrom: 0, since: 0, draft: 'half a sentence' })
    assert.deepStrictEqual(again.messages, shown.messages, 'the rows stay until the new page arrives')
    const [before, after] = [keys(shown), keys(again)]
    assert.strictEqual(after.filter(key => before.includes(key)).length, 1, 'only the running event watch stays')
    assert.lengthOf(after, 3)

    // The newest page replaces the rows: a restored thread may no longer hold what was drawn.
    const read = send(again, received({ _tag: 'Snapshot', thread: 't1', messages: [message(1), message(2)], cursor: 2 })).model
    assert.deepStrictEqual(
      read.messages.map(item => item.seq),
      [1, 2],
    )
    assert.isNull(read.later)
    // The same for a reader far above the newest message, whose window stops before it.
    const above = send({ ...shown, later: 5, latest: 40, trimmed: true }, ThreadViewMessage.RestartedAgentEvents({ cursor: 0 })).model
    const alone = send(above, received({ _tag: 'Delta', cursor: 1, message: message(1) })).model
    assert.deepStrictEqual(alone.messages, shown.messages, 'one message of the new log joins no row of the old one')
    const newest = send(above, received({ _tag: 'Snapshot', thread: 't1', messages: [message(1), message(2)], cursor: 2 }))
    assert.deepInclude(newest.model, { messages: [message(1), message(2)], later: null, latest: 0, trimmed: true, stale: false })
    assert.include(
      newest.commands.map(command => command.name),
      'LandOnNewest',
    )
    // The new log's events follow in the same watch: a turn that runs is the page's again.
    const followed = send(again, ThreadViewMessage.ReceivedAgentEvent({ event: { _tag: 'StepStarted', threadId: 't1', runId: 'r2', step: 1 }, cursor: 3 }))
    assert.deepInclude(followed.model, { busy: true, runId: 'r2', agentFrom: 3 })
    assert.isNull(send({ ...shown, agentFrom: null }, ThreadViewMessage.RestartedAgentEvents({ cursor: 0 })).model.agentFrom)
  })

  it('a reader further up keeps their rows when the newest page no longer reaches them, and reads the rest coming down', () => {
    const seqs = (model: ThreadViewModel) => model.messages.map(item => item.seq)
    const page = received({ _tag: 'Snapshot', thread: 't1', messages: [message(90), message(91)], cursor: 91, earlier: 90 })
    const shown = { ...threadViewInitial('t1', 'Fix login'), messages: [message(4), message(5)], earlier: 4, latest: 5 }

    const reading = send({ ...shown, following: false }, page).model
    assert.deepStrictEqual(seqs(reading), [4, 5])
    assert.deepInclude(reading, { earlier: 4, later: 5, latest: 91 })
    // A message sent meanwhile only says how far the thread goes: drawn under row 5 it would hide the ones in between.
    const more = send(reading, received({ _tag: 'Delta', cursor: 92, message: message(92) })).model
    assert.deepStrictEqual(seqs(more), [4, 5])
    assert.strictEqual(more.latest, 92)

    assert.deepStrictEqual(seqs(send(shown, page).model), [90, 91], 'a reader at the newest message is shown the new page')
  })

  it('a restart of the server leaves a reader further up their rows, unless the thread is not the one drawn', () => {
    const seqs = (model: ThreadViewModel) => model.messages.map(item => item.seq)
    const shown = { ...threadViewInitial('t1', 'Fix login'), messages: [message(4), message(5)], earlier: 4, latest: 5, agentFrom: 900, following: false }
    const again = send(shown, ThreadViewMessage.RestartedAgentEvents({ cursor: 0 })).model
    const answered = (messages: ReadonlyArray<ReturnType<typeof message>>, earlier: number | null) =>
      send(again, received({ _tag: 'Snapshot', thread: 't1', messages, cursor: messages.at(-1)?.seq ?? 0, earlier })).model

    const same = answered([message(5), message(6)], 5)
    assert.deepStrictEqual(seqs(same), [4, 5, 6])
    assert.deepInclude(same, { stale: false, earlier: 4, later: null })
    const far = answered([message(90), message(91)], 90)
    assert.deepStrictEqual(seqs(far), [4, 5])
    assert.deepInclude(far, { stale: false, later: 5, latest: 91 })

    // Restored from a backup: the thread ends before the rows drawn, or says something else where one of them was.
    assert.deepStrictEqual(seqs(answered([message(1), message(2)], null)), [1, 2])
    assert.deepStrictEqual(seqs(answered([{ ...message(5), id: 'other' }, message(6)], 5)), [5, 6])
  })

  it('a warm turn can finish before its start reply or opening snapshot arrives without restoring Working', () => {
    const sent = send({ ...threadViewInitial('t1', 'Landing'), turnKnown: true, draft: 'wait for verdict' }, { _tag: 'Submitted' }).model
    const started = send(sent, { _tag: 'ReceivedAgentEvent', event: { _tag: 'StepStarted', threadId: 't1', runId: 'r1', step: 1 } }).model
    assert.isTrue(started.busy)
    const settled = send(started, { _tag: 'RunSettled', runId: 'r1' }).model
    const acknowledged = send(settled, { _tag: 'StartedRun', runId: 'r1' }).model
    assert.isFalse(acknowledged.busy)
    assert.isNull(acknowledged.sending)
    const snapshot = { _tag: 'ReceivedLastRun', runId: 'r1', active: true, agent: '', model: '' } as const
    assert.isFalse(send(settled, snapshot).model.busy)
    assert.isFalse(send(started, { ...snapshot, active: false }).model.busy)
    assert.isTrue(send(started, { ...snapshot, runId: 'older', active: false }).model.busy)
  })

  // Owner: no jumps in the thread. After a reconnect the next turn's first event took the finished reply off the page
  // until the stored messages were read, a quarter of a second later.
  describe('a reply that finished before its stored copy was read', () => {
    const event = (event: Extract<ThreadViewMessage, { _tag: 'ReceivedAgentEvent' }>['event']): ThreadViewMessage => ({ _tag: 'ReceivedAgentEvent', event })
    const step = (model: ThreadViewModel, runId: string, at: number, delta: string) =>
      send(
        send(model, event({ _tag: 'StepStarted', threadId: 't1', runId, step: at })).model,
        event({ _tag: 'TextDelta', threadId: 't1', runId, step: at, delta }),
      ).model
    const said = (model: ThreadViewModel) => ThreadViewPart.rows(model).flatMap(item => (item._tag === 'User' || item._tag === 'Prose' ? [item.text] : []))
    const reply = (seq: number, runId: string, at: number, text: string): ThreadMessage => ({
      ...message(seq),
      author: { id: 'agent:default', kind: 'agent', installation: null },
      parts: [
        { _tag: 'Text', text },
        { _tag: 'Extension', kind: 'agent.step', data: { runId, step: at } },
      ],
    })
    const answered = step(threadViewInitial('t1', 'Fix login'), 'r1', 1, 'First reply')

    it('stays while the next turn streams, and gives way to the stored messages', () => {
      const next = step(answered, 'r2', 1, 'Second reply')
      assert.deepStrictEqual(said(next), ['First reply', 'Second reply'])
      const read = send(
        next,
        received({ _tag: 'Snapshot', thread: 't1', cursor: 3, messages: [message(1), reply(2, 'r1', 1, 'First reply'), message(3)] }),
      ).model
      assert.deepStrictEqual(said(read), ['#1', 'First reply', '#3', 'Second reply'])
      assert.deepStrictEqual(read.unposted, [], 'the stored messages are the whole story again')
    })

    it('stays when its turn settles before the messages were ever read, and only then', () => {
      const settled = send(answered, { _tag: 'RunSettled', runId: 'r1' }).model
      assert.deepStrictEqual(said(settled), ['First reply'])
      const late = send(answered, { _tag: 'ReceivedLastRun', runId: 'r1', active: false, agent: '', model: '' }).model
      assert.deepStrictEqual(said(late), ['First reply'])
      const read = step(
        send(threadViewInitial('t1', 'Fix login'), received({ _tag: 'Snapshot', thread: 't1', cursor: 1, messages: [message(1)] })).model,
        'r1',
        1,
        'Cut short',
      )
      assert.deepStrictEqual(said(send(read, { _tag: 'RunSettled', runId: 'r1' }).model), ['#1'], 'words a stopped turn never stored do not linger')
    })

    it('stays past a restarted event log until the thread is read again, and is not drawn twice when its run resumes', () => {
      const open = send(threadViewInitial('t1', 'Fix login'), received({ _tag: 'Snapshot', thread: 't1', cursor: 1, messages: [message(1)] })).model
      const again = send(step(open, 'r1', 1, 'Half a reply'), ThreadViewMessage.RestartedAgentEvents({ cursor: 0 })).model
      assert.deepStrictEqual(said(again), ['#1', 'Half a reply'])
      const resumed = step(again, 'r1', 1, 'The whole reply')
      assert.deepStrictEqual(said(resumed), ['#1', 'The whole reply'])
      assert.deepStrictEqual(said(send(resumed, { _tag: 'RunSettled', runId: 'r1' }).model), ['#1', 'The whole reply'], 'its message is not read yet')
      const read = send(again, received({ _tag: 'Snapshot', thread: 't1', cursor: 1, messages: [message(1)] })).model
      assert.deepStrictEqual(said(read), ['#1'], 'a restored thread may not hold it')
    })

    it('leaves one step at a time as each is posted, and is no part of another thread', () => {
      const third = step(step(answered, 'r1', 2, 'Second step'), 'r1', 3, 'Third step')
      assert.deepStrictEqual(said(third), ['First reply', 'Second step', 'Third step'])
      const first = send(third, received({ _tag: 'Delta', cursor: 1, message: reply(1, 'r1', 1, 'First reply') })).model
      assert.deepStrictEqual(said(first), ['First reply', 'Second step', 'Third step'])
      assert.deepStrictEqual(
        first.unposted.map(each => each.step),
        [2],
      )
      assert.deepStrictEqual(
        send(first, received({ _tag: 'Delta', cursor: 2, message: reply(2, 'r9', 1, 'Later') })).model.unposted,
        [],
        'a later turn is stored after it',
      )
      assert.deepStrictEqual(said(openThread(third, 't2', 'Other', undefined)), [])
    })
  })

  it('a warm turn ends even when the CLI keeps background calls open', () => {
    const busy = { ...threadViewInitial('t1', 'Landing'), busy: true, runId: 'r1', toolStatus: { task: 'running' as const } }
    const finished = send(busy, { _tag: 'ReceivedAgentEvent', event: { _tag: 'TurnFinished', threadId: 't1', runId: 'r1', step: 1, stopReason: 'stop' } }).model
    assert.isFalse(finished.busy)
    assert.deepStrictEqual(finished.toolStatus, {})
    assert.deepStrictEqual(send(busy, { _tag: 'RunSettled', runId: 'r1' }).model.toolStatus, {})
  })

  it('a run that settles without a TurnFinished (an external CLI runtime) still gives the composer Send back', () => {
    const busy = {
      ...threadViewInitial('t1', 'Fix login'),
      busy: true,
      runId: 'run-1',
      approvalCallId: 'call-1',
      live: { runId: 'run-1', step: 0, text: 'Working', reasoning: '', calls: [] },
    }
    const keys = (model: ThreadViewModel) => ThreadViewPart.subscriptions(model, message => message).map(subscription => subscription.key.split(':')[0])
    assert.include(keys(busy), 'run', 'a busy view follows its run')
    assert.deepStrictEqual(send(busy, { _tag: 'RunSettled', runId: 'run-0' }).model, busy, 'another run settling changes nothing')
    const settled = send(busy, { _tag: 'RunSettled', runId: 'run-1' }).model
    assert.isFalse(settled.busy)
    assert.strictEqual(settled.live.runId, '')
    assert.strictEqual(settled.approvalCallId, '')
    assert.notInclude(keys(settled), 'run', 'a settled view stops following the run')
  })

  it('a stopped turn gives Send back, and the call it waited on no longer reads as waiting for approval', () => {
    const parked = {
      ...threadViewInitial('t1', 'Fix login'),
      busy: true,
      runId: 'run-1',
      approvalCallId: 'call-2',
      toolStatus: { 'call-1': 'done' as const, 'call-2': 'approval' as const },
    }
    const stopped = ThreadViewPart.update(
      parked,
      Schema.decodeUnknownSync(ThreadViewMessage)({
        _tag: 'ReceivedAgentEvent',
        event: { _tag: 'Interrupted', runId: 'run-1', threadId: 't1', step: 0, state: 'cancelled', by: { id: 'web-dev', as: 'person' }, reason: null },
      }),
    ).model
    assert.isFalse(stopped.busy)
    assert.strictEqual(stopped.approvalCallId, '')
    assert.deepStrictEqual(stopped.toolStatus, { 'call-1': 'done' })
  })

  // Dogfood 2026-12-05 web #3: a send with no model said where to fix it in words nobody could press. The failure keeps
  // its wire tag, which a plugin's Settings section names as one it fixes, and only for as long as its words show.
  it('a failed send keeps its error tag while its words show, and drops it when another notice replaces them', () => {
    const failed = send(threadViewInitial('t1', 'Fix login'), { _tag: 'Failed', message: 'no model is connected yet', tag: 'AgentModelMissing' }).model
    assert.strictEqual(failed.errorTag, 'AgentModelMissing')
    const replaced = send(failed, { _tag: 'AddedFiles', items: [], tooLarge: ['huge.bin'], unreadable: [] }).model
    assert.match(replaced.error, /Too large/)
    assert.strictEqual(replaced.errorTag, '', 'another notice carries no fix')
    const retried = send(failed, { _tag: 'Retried', runId: 'run-2' }).model
    assert.strictEqual(retried.errorTag, '')
  })

  // The macOS lander, 2026-12-05: a new thread's messages watch can answer after `agent.run` failed, and its snapshot of
  // the message just sent wiped the failure, so the send looked accepted with no answer and no fix to press.
  it('a failed send keeps its notice when the thread’s messages arrive after the failure', () => {
    const failed = send(threadViewInitial('t1', 'Fix login'), { _tag: 'Failed', message: 'no model is connected yet', tag: 'AgentModelMissing' }).model
    const arrived = send(failed, received({ _tag: 'Snapshot', thread: 't1', messages: [message(1)], cursor: 1 })).model
    assert.deepStrictEqual([arrived.error, arrived.errorTag, arrived.messages.length], ['no model is connected yet', 'AgentModelMissing', 1])
    const appended = send(arrived, received({ _tag: 'Delta', message: message(2), cursor: 2 })).model
    assert.strictEqual(appended.errorTag, 'AgentModelMissing')
  })
})

// Owner: a message pressed right after a reload joined the turn that was already running instead of waiting for it
// (plans/work/web-thread-ux.md, plan line dk8ry5wc).
describe('a press before the page has read whether a turn runs', () => {
  // A reload: the thread and its messages are drawn, but its last run was not read yet, so `busy: false` says only that
  // nobody knows whether a turn runs.
  const reloaded = () => ({ ...threadViewInitial('t1', 'Fix login'), turnKnown: false, draft: 'Also check the tests' })
  const readTurn = (model: ThreadViewModel, active: boolean) =>
    send(model, { _tag: 'ReceivedLastRun', runId: active ? 'run-1' : '', active, agent: '', model: '' })
  const named = (step: ReturnType<typeof send>, name: string) => step.commands.filter(command => command.name === name)

  it('waits on the page instead of starting a turn or queueing one', () => {
    const pressed = send(reloaded(), { _tag: 'Submitted' })
    assert.deepStrictEqual(pressed.commands, [], 'nothing goes before the page knows whether a turn runs')
    assert.strictEqual(pressed.model.held, 'send', 'the press waits where a file read holds one')
    assert.deepStrictEqual(
      [pressed.model.draft, pressed.model.queuing.length],
      ['Also check the tests', 0],
      'the words stay where the person pressed them, in no queue',
    )
    // A new thread has no turn to wait for: its first message still starts it.
    const fresh = send({ ...threadViewInitial('', ''), draft: 'Say hi' }, { _tag: 'Submitted' })
    assert.strictEqual(fresh.commands[0]?.name, 'CreateThread')
  })

  it('is sent once, as the ordinary start, when the page reads that no turn runs', () => {
    // Pressed twice while it waits: the field still holds the words, so the one message goes.
    const pressed = send(send(reloaded(), { _tag: 'Submitted' }).model, { _tag: 'Submitted' })
    assert.deepStrictEqual(pressed.commands, [])
    const idle = readTurn(pressed.model, false)
    assert.isTrue(idle.model.turnKnown)
    assert.isTrue(idle.model.busy, 'the start it goes as shows Working until its turn answers')
    const sends = named(idle, 'SendMessage')
    assert.strictEqual(sends.length, 1, 'the start it was pressed as, not a queued turn')
    assert.deepInclude(argsOf(sends[0]), { threadId: 't1', text: 'Also check the tests' })
    assert.lengthOf(named(idle, 'QueueTurn'), 0)
    assert.strictEqual(idle.model.held, '', 'nothing waits any more')
    assert.strictEqual(idle.model.draft, '', 'the field empties when it goes')
  })

  it('goes into the queue when the page reads that a turn runs, exactly once', () => {
    const pressed = send(reloaded(), { _tag: 'Submitted' }).model
    const running = readTurn(pressed, true)
    assert.isTrue(running.model.turnKnown)
    assert.isTrue(running.model.busy)
    assert.lengthOf(named(running, 'SendMessage'), 0, 'it joins no turn this page only just saw')
    assert.deepStrictEqual(running.model.steers, {}, 'it is not steered into the turn')
    const queued = named(running, 'QueueTurn')
    assert.strictEqual(queued.length, 1)
    assert.deepInclude(argsOf(queued[0]), { threadId: 't1', text: 'Also check the tests', files: [], annotations: [], place: null })
    assert.strictEqual(running.model.queuing.length, 1, 'it waits behind the turn')
    assert.strictEqual(running.model.held, '')
    assert.deepStrictEqual(readTurn(running.model, true).commands, [], 'nothing goes a second time')
    assert.strictEqual(running.model.queuing.length, 1)
  })

  // `agent.queue.add` carries the words, the files and the annotations only: the start also carries what the press named.
  it('keeps the agent of another installation the press mentions', () => {
    const did = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'
    const pressed = send({ ...reloaded(), draft: `@agent:scout@${did} find the config` }, { _tag: 'Submitted' }).model
    const sends = named(readTurn(pressed, false), 'SendMessage')
    assert.strictEqual(sends.length, 1)
    assert.deepInclude(argsOf(sends[0]), { agentId: `scout@${did}`, model: '', route: null }, 'the message goes to that agent, there')
  })

  it('keeps the folder and the route of a thread this page just made', () => {
    const setup = { project: '/work/login', base: 'main' }
    const made = { ...reloaded(), agentFrom: 'run' as const, setup }
    const sends = named(readTurn(send(made, { _tag: 'Submitted' }).model, false), 'SendMessage')
    assert.strictEqual(sends.length, 1)
    assert.deepInclude(argsOf(sends[0]), { workspace: setup, keepRoute: true }, 'the turn starts in the folder the person chose')
  })

  it('keeps the runtime picked on the page', () => {
    const picked = send(
      reloaded(),
      ThreadViewMessage.RoutePicked({ agent: 'claude-code', model: 'claude-code/opus', account: 'team-key', accountName: 'Team', effort: 'high' }),
    ).model
    const pressed = send({ ...picked, draft: 'Also check the tests' }, { _tag: 'Submitted' }).model
    const sends = named(readTurn(pressed, false), 'SendMessage')
    assert.strictEqual(sends.length, 1)
    assert.deepInclude(argsOf(sends[0]), {
      agentId: 'claude-code',
      model: 'claude-code/opus',
      effort: 'high',
      route: { model: 'claude-code/opus', effort: 'high', account: 'team-key', pickedBy: 'person' },
    })
  })

  it('is still sent when the read of the last run fails', () => {
    const pressed = send(reloaded(), { _tag: 'Submitted' }).model
    const failed = send(pressed, { _tag: 'Failed', message: 'Could not read the last run', tag: '' })
    assert.isTrue(failed.model.turnKnown)
    const sends = named(failed, 'SendMessage')
    assert.strictEqual(sends.length, 1)
    assert.deepInclude(argsOf(sends[0]), { text: 'Also check the tests' })
  })
})

const dot = { name: 'dot.png', mediaType: 'image/png', size: 70, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }

describe('thread view turns', () => {
  const turn = (seq: number, preview = ''): TurnSummary => ({
    seq,
    at: seq,
    label: `#${seq}`,
    preview,
    state: 'answered',
    failed: false,
    question: false,
    work: null,
  })
  const arrives = (model: ThreadViewModel, seq: number) => ThreadViewPart.update(model, received({ _tag: 'Delta', message: message(seq), cursor: seq }))
  const asks = (step: ReturnType<typeof arrives>) => step.commands.filter(command => command.name === 'LoadTurns').map(argsOf)
  /** The answer to the read on its way, with or without the words as that read asked (`LoadTurns`' `words`). */
  const answers = (model: ThreadViewModel, from: number, turns: ReadonlyArray<TurnSummary> | null, partial = false, words = from > 0) =>
    ThreadViewPart.update(model, {
      _tag: 'ReceivedTurns',
      threadId: 't1',
      asked: model.turnsReading,
      from,
      turns: turns === null ? null : [...turns],
      partial,
      words,
    })

  // 2026-12-23: each message of a running agent read the whole list again, several reads at once, and stopped the server.
  it('reads the whole list once, then only from its newest turn, one read at a time', () => {
    const first = arrives(threadViewInitial('t1', 'Fix login'), 1)
    assert.deepStrictEqual(asks(first), [{ threadId: 't1', asked: 't1:1:0', from: 0, words: false }])
    const second = arrives(first.model, 2)
    const third = arrives(second.model, 3)
    assert.deepStrictEqual([asks(second), asks(third)], [[], []], 'a read is on its way')

    const answered = answers(third.model, 0, [turn(1)])
    assert.deepStrictEqual(asks(answered), [{ threadId: 't1', asked: 't1:3:1', from: 1, words: true }], 'the two that arrived meanwhile are read together')
    const settled = answers(answered.model, 1, [turn(1, 'its answer'), turn(3)])
    assert.deepStrictEqual(asks(settled), [])
    assert.deepStrictEqual(settled.model.turns, [turn(1, 'its answer'), turn(3)])

    const fourth = arrives(settled.model, 4)
    assert.deepStrictEqual(asks(fourth), [{ threadId: 't1', asked: 't1:4:3', from: 3, words: true }])
    const kept = answers(fourth.model, 3, [turn(3, 'answered too')])
    assert.deepStrictEqual(kept.model.turns, [turn(1, 'its answer'), turn(3, 'answered too')], 'the turns before the read stay')
  })

  it('keeps its turns when a read fails, and takes no answer it did not ask for', () => {
    const read = answers(arrives(threadViewInitial('t1', 'Fix login'), 1).model, 0, [turn(1)])
    const failed = answers(arrives(read.model, 2).model, 1, null)
    assert.deepStrictEqual(failed.model.turns, [turn(1)])
    // The Messages list tells a failed read from an empty thread by this, until a read answers.
    const again = answers(arrives(failed.model, 3).model, 1, [turn(1)])
    assert.deepStrictEqual([read.model.turnsMissed, failed.model.turnsMissed, again.model.turnsMissed], [false, true, false])
    assert.deepStrictEqual(asks(arrives(failed.model, 3)), [{ threadId: 't1', asked: 't1:3:1', from: 1, words: true }], 'the next message asks again')

    // The thread opened again while the last mount's partial read was on its way: those rows are not the whole list.
    const reopened = arrives(threadViewInitial('t1', 'Fix login'), 3)
    const stale = send(reopened.model, { _tag: 'ReceivedTurns', threadId: 't1', asked: 't1:3:1', from: 1, turns: [turn(3)], partial: false, words: true })
    assert.deepStrictEqual([stale.model.turns, stale.model.turnsReading], [[], 't1:3:0'])
  })

  // 2026-12-25: a thread's first read worked out its whole history. The server adds the older turns bit by bit instead.
  it('reads an unfinished list again, a little later each time, until it is whole', () => {
    const waits = (step: ReturnType<typeof arrives>) => step.commands.filter(command => command.name === 'AwaitTurns').map(argsOf)
    const due = (model: ThreadViewModel, partial: number) => ThreadViewPart.update(model, { _tag: 'TurnsDue', threadId: 't1', partial })
    const first = answers(arrives(threadViewInitial('t1', 'Fix login'), 5).model, 0, [turn(5)], true)
    assert.deepStrictEqual([first.model.turnsPartial, waits(first)], [1, [{ threadId: 't1', partial: 1 }]])

    // A new message meanwhile reads from the newest turn on. Its answer is whole from there, and the older turns are not.
    const grown = answers(arrives(first.model, 6).model, 5, [turn(5, 'more')])
    assert.deepStrictEqual([grown.model.turnsPartial, waits(grown)], [1, []], 'the wait on its way counts on')
    const late = due(arrives(grown.model, 7).model, 1)
    assert.deepStrictEqual([asks(late), waits(late)], [[], [{ threadId: 't1', partial: 1 }]], 'a read on its way goes first')

    const again = due(grown.model, 1)
    assert.deepStrictEqual(asks(again), [{ threadId: 't1', asked: 't1:6:0', from: 0, words: false }], 'the whole list')
    const missed = answers(again.model, 0, null)
    assert.deepStrictEqual([missed.model.turns.length, waits(missed)], [1, [{ threadId: 't1', partial: 2 }]], 'a failed read tries again')
    assert.deepStrictEqual(asks(due(missed.model, 1)), [], 'only the newest wait counts')
    const whole = answers(due(missed.model, 2).model, 0, [turn(1), turn(5, 'more')])
    assert.deepStrictEqual([whole.model.turnsPartial, whole.model.turns.length, waits(whole)], [0, 2, []])
  })

  // 2026-12-24: a long thread's turns weighed 678 KB, parsed while a second tab started; most of it was words (n6yb4hcs).
  it('opens on the marks alone and reads the words once something shows them', () => {
    const awaits = (step: ReturnType<typeof arrives>) => step.commands.filter(command => command.name === 'AwaitWords').map(argsOf)
    const wants = (model: ThreadViewModel) => ThreadViewPart.update(model, { _tag: 'WantedWords', threadId: 't1' })
    const marks = (seq: number): TurnSummary => ({ ...turn(seq), label: '' })
    const first = arrives(threadViewInitial('t1', 'Fix login'), 3)
    assert.deepStrictEqual(asks(first), [{ threadId: 't1', asked: 't1:3:0', from: 0, words: false }], 'the open reads the marks')
    const drawn = answers(first.model, 0, [marks(1), marks(3)])
    assert.deepStrictEqual([drawn.model.turns.length, drawn.model.turnsWords, asks(drawn), awaits(drawn)], [2, false, [], [{ threadId: 't1' }]])

    // The page settled, or the list opened first: one read of the words, whichever asks first.
    const wanted = wants(drawn.model)
    assert.deepStrictEqual(asks(wanted), [{ threadId: 't1', asked: 't1:3:0', from: 0, words: true }])
    assert.deepStrictEqual(asks(wants(wanted.model)), [], 'asked once')
    const worded = answers(wanted.model, 0, [turn(1), turn(3)], false, true)
    assert.deepStrictEqual([worded.model.turns, worded.model.turnsWords, awaits(worded)], [[turn(1), turn(3)], true, []])
    assert.deepStrictEqual(asks(wants(worded.model)), [], 'the words are here')
    assert.deepStrictEqual(asks(arrives(worded.model, 4)), [{ threadId: 't1', asked: 't1:4:3', from: 3, words: true }], 'new turns come with theirs')

    // Wanted while another read is on its way: that read's answer asks for them.
    const busy = arrives(drawn.model, 4)
    const queued = wants(busy.model)
    assert.deepStrictEqual(asks(queued), [], 'one read at a time')
    const newer = answers(queued.model, 3, [turn(3), turn(4)])
    assert.deepStrictEqual(asks(newer), [{ threadId: 't1', asked: 't1:4:0', from: 0, words: true }])
    assert.deepStrictEqual(newer.model.turns, [marks(1), turn(3), turn(4)], 'the newest turns carry their words meanwhile')

    // A read of the words that failed keeps the marks, and the next thing that shows them asks again.
    const failed = answers(wanted.model, 0, null, false, true)
    assert.deepStrictEqual([failed.model.turns, failed.model.turnsWords, asks(failed)], [[marks(1), marks(3)], false, []])
    assert.deepStrictEqual(asks(wants(failed.model)), [{ threadId: 't1', asked: 't1:3:0', from: 0, words: true }])
  })

  it('lands on a turn: the loaded row at once, else the page around it', () => {
    const open = ThreadViewPart.update(
      threadViewInitial('t1', 'Fix login'),
      received({ _tag: 'Snapshot', thread: 't1', messages: [message(8), message(9)], cursor: 9, earlier: 8 }),
    ).model
    const reveals = (step: ReturnType<typeof arrives>) => step.commands.filter(command => command.name === 'RevealMessage').map(argsOf)
    const near = send(open, { _tag: 'OpenedTurn', seq: 9 })
    assert.deepInclude(reveals(near)[0], { messageId: message(9).id, wash: false, glide: false }, 'put there: no mark and no glide')
    assert.strictEqual(near.model.jumpedTo, message(9).id, 'in the change that draws it')

    const far = send(open, { _tag: 'OpenedTurn', seq: 3 })
    assert.deepStrictEqual(
      [reveals(far), far.commands.map(argsOf)],
      [[], Array.from({ length: 2 }, () => ({ threadId: 't1', opened: open.opened, messageId: '', seq: 3, tries: 1 }))],
    )
    const landed = send(far.model, {
      _tag: 'ReceivedAround',
      threadId: 't1',
      opened: open.opened,
      messageId: '',
      seq: 3,
      messages: [message(1), message(2), message(3), message(4)],
      next: 5,
    })
    assert.deepInclude(reveals(landed)[0], { messageId: message(3).id, wash: false, glide: false })
  })
})

describe('thread view author names', () => {
  it('asks `participants.resolve` once per nameless author and labels the message with the name it answered', () => {
    const model = threadViewInitial('t1', 'Fix login')
    const guest = (seq: number, id: string): ThreadMessage => ({ ...message(seq), author: { id, kind: 'human', installation: null } })
    const first = ThreadViewPart.update(model, received({ _tag: 'Snapshot', thread: 't1', messages: [guest(1, 'guest:inv_abc:1')], cursor: 1 }))
    const asked = first.commands.find(command => command.name === 'ResolveNames')
    assert.deepStrictEqual(argsOf(asked), { ids: ['guest:inv_abc:1'] })
    const named = send(first.model, {
      _tag: 'ReceivedNames',
      profiles: [{ participant: 'guest:inv_abc:1', name: 'Bea', kind: 'human', initials: 'B', color: 'cobalt' }],
    })
    const railed = send(named.model, {
      _tag: 'ReceivedTurns',
      threadId: 't1',
      asked: named.model.turnsReading,
      from: 0,
      turns: [],
      partial: false,
      words: false,
    })
    // A second snapshot from the same author asks for nothing: the name is known.
    const again = ThreadViewPart.update(railed.model, received({ _tag: 'Snapshot', thread: 't1', messages: [guest(2, 'guest:inv_abc:1')], cursor: 2 }))
    assert.deepStrictEqual(
      again.commands.map(command => command.name),
      // The rail's own read rides along: a new message may open a turn (`threads.turns`).
      ['LoadTurns', 'InvalidateMessages'],
    )
  })

  describe('switching threads', () => {
    beforeEach(() => {
      const previous = viewer.participant
      viewer.participant = Option.some('local')
      return () => {
        viewer.participant = previous
      }
    })

    const alice = { participant: 'alice', name: 'Alice', kind: 'human', initials: 'A', color: 'cobalt' } as const
    const named = () => send(threadViewInitial('t1', 'Fix login'), { _tag: 'ReceivedNames', profiles: [alice] }).model
    const faces = (model: ThreadViewModel) => ThreadViewPart.subscriptions(model, event => event).find(each => each.name === 'faces')
    const second = (model: ThreadViewModel) => openThread(model, 't2', 'Add an index', undefined)
    const snapshot = (model: ThreadViewModel, ids: ReadonlyArray<string>) =>
      send(
        model,
        received({
          _tag: 'Snapshot',
          thread: 't2',
          messages: ids.map((id, index) => ({ ...message(index + 1), thread: 't2', author: { id, kind: 'human', installation: null } })),
          cursor: ids.length,
        }),
      )

    it('keeps the same face watch and asks only for new authors', () => {
      const first = named()
      const opened = second(first)
      const same = snapshot(opened, ['alice'])
      assert.isUndefined(
        same.commands.find(command => command.name === 'ResolveNames'),
        'a known name is not asked again',
      )
      assert.deepStrictEqual(faces(first)?.deps, ['alice'])
      assert.strictEqual(faces(opened)?.key, faces(first)?.key)
      assert.strictEqual(faces(same.model)?.key, faces(first)?.key)
      const mixed = snapshot(opened, ['alice', 'bob'])
      assert.deepStrictEqual(argsOf(mixed.commands.find(command => command.name === 'ResolveNames')), { ids: ['bob'] })
      const changed = send(same.model, { _tag: 'ProfilesChanged' })
      assert.deepStrictEqual(argsOf(changed.commands.find(command => command.name === 'ResolveNames')), { ids: ['alice'] })
    })

    it('keeps only a watched person’s current, loaded picture until the new page names its authors', () => {
      const loading = send(named(), {
        _tag: 'ReceivedNames',
        profiles: [
          { ...alice, avatar: { hash: 'today' } },
          { ...alice, participant: 'agent:default', kind: 'agent' },
        ],
      }).model
      assert.deepStrictEqual(second(loading).names, {})
      const loaded = send(loading, { _tag: 'ReceivedPicture', hash: 'today', url: 'data:today' }).model
      const opened = second({ ...loaded, pictures: { ...loaded.pictures, yesterday: 'data:old' } })
      assert.deepStrictEqual(Object.keys(opened.names), ['alice'])
      assert.deepStrictEqual(opened.pictures, { today: 'data:today' })
      const other = snapshot(opened, ['bob']).model
      assert.deepStrictEqual(other.pictures, {})
      assert.isUndefined(faces(other))
    })

    it('asks again for an author beyond the 200 people the watch can follow', () => {
      const profiles = Array.from({ length: 200 }, (_, index) => ({ ...alice, participant: `person-${index}` }))
      const full = send(threadViewInitial('t1', 'Fix login'), { _tag: 'ReceivedNames', profiles }).model
      const more = send(full, { _tag: 'ReceivedNames', profiles: [{ ...alice, participant: 'zoe' }] }).model
      const next = snapshot(second(more), ['person-1', 'zoe'])
      assert.deepStrictEqual(argsOf(next.commands.find(command => command.name === 'ResolveNames')), { ids: ['zoe'] })
      assert.deepStrictEqual(faces(next.model)?.deps, ['person-1'])
    })

    it('leaves profiles behind across a new thread, a change of viewer or a guest access check', () => {
      const first = named()
      assert.deepStrictEqual(openThread(first, '', '', undefined).names, {})
      viewer.participant = Option.some('another')
      assert.deepStrictEqual(second(first).names, {})
      viewer.participant = Option.some('guest:inv:1')
      assert.deepStrictEqual(second(named()).names, {})
    })

    it('carries no names or pictures into or out of a recording', () => {
      const pictured = send(named(), { _tag: 'ReceivedNames', profiles: [{ ...alice, avatar: { hash: 'photo' } }] }).model
      const first = send(pictured, { _tag: 'ReceivedPicture', hash: 'photo', url: 'data:picture' }).model
      const played = Recording.open(first, 'recorded', 'Playback', undefined)
      assert.isTrue(played.replay)
      assert.deepStrictEqual(played.names, {})
      assert.deepStrictEqual(played.pictures, {})
      const live = second({ ...played, names: first.names, pictures: first.pictures })
      assert.deepStrictEqual(live.names, {})
      assert.deepStrictEqual(live.pictures, {})
    })
  })

  it('an answer names the author it answers without taking another author’s name away', () => {
    const model = threadViewInitial('t1', 'Fix login')
    const said = (seq: number, id: string, kind: 'agent' | 'human'): ThreadMessage => ({
      ...message(seq),
      author: { id, kind, installation: null },
    })
    // Two authors on screen, so two answers are in flight; each may come back on its own.
    const both = ThreadViewPart.update(
      model,
      received({ _tag: 'Snapshot', thread: 't1', messages: [said(1, 'guest:inv_abc:1', 'human'), said(2, 'agent:default', 'agent')], cursor: 2 }),
    )
    assert.deepStrictEqual(argsOf(both.commands.find(command => command.name === 'ResolveNames')), { ids: ['guest:inv_abc:1', 'agent:default'] })
    const guest = send(both.model, {
      _tag: 'ReceivedNames',
      profiles: [{ participant: 'guest:inv_abc:1', name: 'Bea', kind: 'human', initials: 'B', color: 'cobalt' }],
    })
    const agent = send(guest.model, {
      _tag: 'ReceivedNames',
      profiles: [{ participant: 'agent:default', name: 'Notre', kind: 'agent', initials: 'M', color: 'green' }],
    })
    assert.deepStrictEqual(Object.keys(agent.model.names).sort(), ['agent:default', 'guest:inv_abc:1'], 'each line keeps the name its author was given')
    assert.strictEqual(agent.model.names['guest:inv_abc:1']?.name, 'Bea')
  })

  it('an agent author keeps its identity, glyph and tone, and an older server’s profile still names it (M33)', () => {
    const model = threadViewInitial('t1', 'Fix login')
    const agent = { identity: 'agent:reviewer@did:key:zLocal', handle: 'reviewer', glyph: 'search', tone: 2 }
    const named = send(model, {
      _tag: 'ReceivedNames',
      profiles: [
        { participant: 'agent:reviewer', name: 'Reviewer', kind: 'agent', initials: 'R', color: 'ink', agent },
        { participant: 'agent:old', name: 'Old', kind: 'agent', initials: 'O', color: 'ink' },
      ],
    })
    assert.deepStrictEqual(named.model.names['agent:reviewer']?.agent, agent)
    assert.strictEqual(named.model.names['agent:old']?.agent, null, 'a profile without the field draws the initial')
  })
})

describe('thread view attachments', () => {
  it('pending files are sent with the message, even without text, and leave the tray once the message is saved', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), turnKnown: true, pending: [dot] }
    const next = send(model, { _tag: 'Submitted' })
    assert.strictEqual(next.commands[0]?.name, 'SendMessage')
    assert.deepInclude(argsOf(next.commands[0]), { text: '', files: [dot] })
    // The message shows at once in the timeline, marked as sending, so the tray empties instead of holding them beside it.
    assert.deepStrictEqual(next.model.pending, [])
    assert.deepStrictEqual(next.model.sending?.files, [dot])
    assert.deepStrictEqual(send(next.model, { _tag: 'StartedRun', runId: 'run-1' }).model.pending, [])
    assert.deepStrictEqual(send({ ...model, pending: [] }, { _tag: 'Submitted' }).commands, [], 'nothing to send')
  })

  it('a refused send keeps the files in the tray, and a saved retry clears it', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), turnKnown: true, pending: [dot] }
    const refused = send(send(model, { _tag: 'Submitted' }).model, { _tag: 'SendFailed', message: 'The folder is gone', tag: '', posted: false })
    assert.deepStrictEqual(refused.model.pending, [dot])
    assert.strictEqual(refused.model.error, 'The folder is gone')
    const saved = send(send(refused.model, { _tag: 'Submitted' }).model, { _tag: 'StartedRun', runId: 'run-2' })
    assert.deepStrictEqual(saved.model.pending, [])
    assert.strictEqual(saved.model.error, '')
  })

  it('a first message of only files names the thread after the first file and sends them once it exists', () => {
    const model = { ...threadViewInitial('', ''), pending: [dot] }
    const created = send(model, { _tag: 'Submitted' })
    assert.deepStrictEqual(argsOf(created.commands[0]), {
      text: '',
      title: 'dot.png',
      project: '',
      listFolder: '',
      start: { mode: 'folder', base: '', host: '', vcs: null },
      settings: {},
      correlationId: created.model.ownSend?.key,
      textOnly: false,
    })
    const sent = send(created.model, { _tag: 'CreatedThread', threadId: 't9', title: 'dot.png', text: '', correlationId: '', posted: false })
    assert.deepInclude(argsOf(sent.commands[0]), { threadId: 't9', text: '', files: [dot] })
    assert.deepStrictEqual(sent.model.pending, [], 'the tray emptied on send: the pending message carries them')
    assert.deepStrictEqual(send(sent.model, { _tag: 'StartedRun', runId: 'run-1' }).model.pending, [])
  })

  it('an arriving image attachment requests its thumbnail once', () => {
    const withImage: ThreadMessage = {
      ...message(1),
      parts: [{ _tag: 'AttachmentRef', uri: `artifact:sha256:${'a'.repeat(64)}`, mediaType: 'image/png', name: 'dot.png', size: 70 }],
    }
    const model = threadViewInitial('t1', 'Fix login')
    const first = ThreadViewPart.update(model, received({ _tag: 'Delta', message: withImage, cursor: 1 }))
    assert.deepStrictEqual(
      first.commands.map(command => command.name),
      ['LoadThumb', 'ResolveNames', 'LoadTurns', 'InvalidateMessages'],
      'the attachment thumbnail, the rail’s turns and the author name are asked for together',
    )
    const again = ThreadViewPart.update(first.model, received({ _tag: 'Snapshot', thread: 't1', messages: [withImage], cursor: 1 }))
    assert.deepStrictEqual(
      again.commands.map(command => command.name),
      ['InvalidateMessages'],
      'a thumbnail in flight is not requested twice',
    )
    const loaded = send(again.model, {
      _tag: 'LoadedThumb',
      uri: withImage.parts[0]?._tag === 'AttachmentRef' ? withImage.parts[0].uri : '',
      dataUrl: dot.dataUrl,
    })
    assert.strictEqual(Object.values(loaded.model.thumbs)[0], dot.dataUrl)
  })

  it('the pictures near the reader are fetched ahead, two at a time, and so are the ones beside the open one', () => {
    const uris = Array.from({ length: 12 }, (_, at) => `artifact:sha256:${String(at).padStart(64, '0')}`)
    const messages = [
      ...uris.map((uri, at): ThreadMessage => ({
        ...message(at + 1),
        parts: [{ _tag: 'AttachmentRef', uri, mediaType: 'image/png', name: `${at}.png`, size: 900_000 }],
      })),
      { ...message(13), parts: [{ _tag: 'Text' as const, text: 'shots/a.png shots/b.png shots/c.png' }] },
      { ...message(14), author: { id: 'scout', kind: 'agent' as const, installation: null }, parts: [{ _tag: 'Text' as const, text: 'saved agent/d.png' }] },
    ]
    const address = (uri: string) => `http://127.0.0.1:1/artifacts/${uri}?token=1.a&size=preview`
    const uriAt = (at: number) => uris[at] ?? ''
    const fetches = (step: ReturnType<typeof send>) =>
      step.commands.flatMap(command => {
        const args = command.name === 'FetchAhead' ? argsOf(command) : undefined
        return typeof args === 'object' && args !== null && 'uri' in args ? [args.uri] : []
      })
    let model = ThreadViewPart.update(threadViewInitial('t1', 'x'), received({ _tag: 'Snapshot', thread: 't1', messages, cursor: 14 })).model
    for (const uri of uris) {
      const step = send(model, { _tag: 'LoadedThumb', uri, dataUrl: address(uri) })
      model = step.model
      assert.deepStrictEqual(fetches(step), [], 'a picture nobody is near is not fetched')
    }
    const near = (at: number, is = true) => {
      const step = send(model, { _tag: 'NearedImage', uri: uriAt(at), near: is })
      model = step.model
      return fetches(step)
    }
    assert.deepStrictEqual([near(8), near(9), near(10), near(11)], [[uriAt(8)], [uriAt(9)], [], []], 'two at a time')
    assert.deepStrictEqual(near(11, false), [], 'one that leaves before its turn')
    const settled = (at: number) => {
      const step = send(model, { _tag: 'FetchedAhead', uri: uriAt(at) })
      model = step.model
      return fetches(step)
    }
    assert.deepStrictEqual([settled(8), settled(9)], [[uriAt(10)], []], 'gives its turn away, and one that stayed takes it')
    assert.deepStrictEqual([near(8, false), near(8)], [[], []], 'a picture is fetched ahead once')

    assert.deepStrictEqual(send(model, { _tag: 'NearedImage', uri: 'agent/d.png', near: true }).commands, [], 'an agent’s path waits for its copy')
    // A path is read the same way, unless the reader pointed at it first.
    const path = send(model, { _tag: 'NearedImage', uri: 'shots/a.png', near: true })
    assert.deepInclude(argsOf(path.commands.find(command => command.name === 'LoadThumb')), { uri: 'shots/a.png' })
    const waiting = send(path.model, { _tag: 'NearedImage', uri: 'shots/b.png', near: true })
    assert.deepStrictEqual(waiting.commands, [], 'both places are taken')
    const hovered = send(waiting.model, { _tag: 'PreviewedImage', uri: 'shots/b.png' })
    assert.deepInclude(argsOf(hovered.commands.find(command => command.name === 'LoadThumb')), { uri: 'shots/b.png' }, 'the reader does not wait for a place')
    const refused = send(hovered.model, { _tag: 'UnreadableImage', uri: 'shots/a.png', reason: 'gone' })
    const held = send(refused.model, { _tag: 'NearedImage', uri: 'shots/c.png', near: true })
    assert.deepStrictEqual(held.commands, [], 'a refused one frees its place, which waits for the one the reader points at')
    const freed = send(held.model, { _tag: 'LoadedThumb', uri: 'shots/b.png', dataUrl: dot.dataUrl })
    assert.deepInclude(argsOf(freed.commands.find(command => command.name === 'LoadThumb')), { uri: 'shots/c.png' })

    const opened = send(model, { _tag: 'OpenedImage', uri: uriAt(5) })
    const reads = (step: ReturnType<typeof send>) => step.commands.filter(command => command.name === 'LoadFull').map(command => argsOf(command))
    assert.deepStrictEqual(reads(opened), [{ uri: uriAt(5), threadId: model.threadId, after: '' }], 'the open picture first')
    const beside = send(opened.model, { _tag: 'LoadedFull', uri: uriAt(5), dataUrl: address(uriAt(5)), after: '' })
    assert.deepStrictEqual(
      reads(beside),
      [
        { uri: uriAt(6), threadId: model.threadId, after: 'ahead' },
        { uri: uriAt(4), threadId: model.threadId, after: 'ahead' },
      ],
      'then its neighbours',
    )
    const failed = send(beside.model, { _tag: 'LoadedFull', uri: uriAt(6), dataUrl: '', after: 'ahead' })
    assert.strictEqual(failed.model.error, model.error, 'nobody asked for it yet, so its failure is not said')
    const stepped = send(failed.model, { _tag: 'SteppedImage', delta: 1 })
    assert.deepInclude(argsOf(stepped.commands.find(command => command.name === 'LoadFull')), { uri: uriAt(6), after: '' })
    assert.strictEqual(send(stepped.model, { _tag: 'SteppedImage', delta: Number.MAX_SAFE_INTEGER }).model.gallery, uriAt(11))
    assert.strictEqual(send(stepped.model, { _tag: 'SteppedImage', delta: Number.MIN_SAFE_INTEGER }).model.gallery, uriAt(0))
  })

  // Orchestrator 2026-12-25: a picture the reader opens or points at must not wait behind the ones read ahead.
  it('the picture the reader opens is drawn before anything else is asked for; then the ones beside it, then the strip', () => {
    const paths = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(name => `shots/${name}.png`)
    const at = (name: string) => `shots/${name}.png`
    const said = { ...message(1), parts: [{ _tag: 'Text' as const, text: paths.join(' ') }] }
    const reads = (step: ReturnType<typeof send>, name: 'LoadThumb' | 'LoadFull') =>
      step.commands.flatMap(command => {
        const args = command.name === name ? argsOf(command) : undefined
        return typeof args === 'object' && args !== null && 'uri' in args ? [args.uri] : []
      })
    let model = ThreadViewPart.update(threadViewInitial('t1', 'x'), received({ _tag: 'Snapshot', thread: 't1', messages: [said], cursor: 1 })).model
    const next = (sent: Parameters<typeof send>[1]) => {
      const step = send(model, sent)
      model = step.model
      return step
    }
    const asked = (step: ReturnType<typeof send>) => ({ whole: reads(step, 'LoadFull'), preview: reads(step, 'LoadThumb') })
    const nothing = { whole: [], preview: [] }
    const loaded = (name: string) => asked(next({ _tag: 'LoadedThumb', uri: at(name), dataUrl: dot.dataUrl }))
    const whole = (name: string, dataUrl = dot.dataUrl) => asked(next({ _tag: 'LoadedFull', uri: at(name), dataUrl, after: 'ahead' }))
    for (const name of ['a', 'b', 'g']) next({ _tag: 'NearedImage', uri: at(name), near: true })
    assert.deepStrictEqual(model.ahead, [at('a'), at('b')], 'two slow pictures are read ahead')

    next({ _tag: 'OpenedImage', uri: at('d') })
    const opened = next({ _tag: 'ReceivedNamedImages', images: paths.map(uri => ({ uri, name: uri })), open: at('d') })
    assert.deepStrictEqual(asked(opened), { whole: [], preview: [at('d')] }, 'no whole file goes before the preview of the open picture')
    assert.deepStrictEqual([loaded('a'), loaded('b')], [nothing, nothing], 'a freed place stays free while the reader waits')
    assert.deepStrictEqual(loaded('d'), { whole: [at('d')], preview: [at('e'), at('c')] }, 'drawn: its whole file, and the previews a step away')
    assert.deepStrictEqual(loaded('e'), nothing, 'a neighbour’s whole file waits for the open one')
    assert.deepStrictEqual(whole('d'), { whole: [at('e')], preview: [] })
    assert.deepStrictEqual(loaded('c'), { whole: [at('c')], preview: [] }, 'a neighbour’s whole file waits for its own preview')
    assert.deepStrictEqual(whole('e'), nothing)
    assert.deepStrictEqual(whole('c'), { whole: [], preview: [at('f'), at('g')] }, 'then the rest of the strip, nearest first')

    const jumped = next({ _tag: 'SteppedImage', delta: Number.MIN_SAFE_INTEGER })
    assert.deepStrictEqual(asked(jumped), { whole: [at('a')], preview: [] }, 'a step does not wait for the strip')
    assert.deepStrictEqual(whole('a', ''), { whole: [at('b')], preview: [] }, 'a whole file that fails is not asked for again, and its neighbour is')
    const back = next({ _tag: 'SteppedImage', delta: 5 })
    assert.deepStrictEqual(asked(back), nothing, 'the open picture’s preview is on its way already')
    const refused = next({ _tag: 'UnreadableImage', uri: at('f'), reason: 'gone' })
    assert.deepStrictEqual(asked(refused), nothing, 'an open picture that cannot be read does not hold the others: they wait for their previews')
    assert.deepStrictEqual(loaded('g'), { whole: [at('g')], preview: [] })
  })

  // Owner 2026-12-29: a link to an HTML page an agent stored said "The server did not send this picture".
  it('a stored file that is not a picture is kept as a file to open: the timeline draws it so, and nothing reads it again', () => {
    const page = 'artifact:sha256:0123456789abcdef'
    const file = { id: 'sha256:0123456789abcdef', mediaType: 'text/html', name: 'compare.html' }
    // Coming near is enough: nobody has to hover the link first to learn it is a page.
    const asked = send(threadViewInitial('t1', 'Compare'), { _tag: 'NearedImage', uri: page, near: true })
    assert.deepInclude(argsOf(asked.commands.find(command => command.name === 'LoadThumb')), { uri: page })
    const found = send(asked.model, { _tag: 'FoundFile', uri: page, file })
    assert.deepStrictEqual(found.model.files, { [page]: file })
    assert.notProperty(found.model.unreadable, page, 'never said to be a picture the server did not send')
    assert.deepStrictEqual(send(found.model, { _tag: 'PreviewedImage', uri: page }).commands, [], 'read once')
    assert.deepStrictEqual(send(found.model, { _tag: 'NearedImage', uri: page, near: true }).commands, [], 'not read ahead either')
  })

  it('a thumbnail is the small copy: the gallery and Copy read the stored image whole, once', () => {
    const uri = `artifact:sha256:${'b'.repeat(64)}`
    const withImage: ThreadMessage = { ...message(1), parts: [{ _tag: 'AttachmentRef', uri, mediaType: 'image/png', name: 'shot.png', size: 900_000 }] }
    const thumb = 'data:image/webp;base64,c21hbGw='
    const whole = 'data:image/png;base64,d2hvbGU='
    const arrived = ThreadViewPart.update(threadViewInitial('t1', 'x'), received({ _tag: 'Delta', message: withImage, cursor: 1 }))
    const shown = send(arrived.model, { _tag: 'LoadedThumb', uri, dataUrl: thumb })

    const opened = send(shown.model, { _tag: 'OpenedImage', uri })
    assert.include(
      opened.commands.map(command => command.name),
      'LoadFull',
      'opening a stored image reads it whole',
    )
    assert.deepInclude(argsOf(opened.commands.find(command => command.name === 'LoadFull')), { uri, after: '' })
    const stepped = send(opened.model, { _tag: 'SteppedImage', delta: 0 })
    assert.notInclude(
      stepped.commands.map(command => command.name),
      'LoadFull',
      'an image in flight is not read twice',
    )
    const full = send(stepped.model, { _tag: 'LoadedFull', uri, dataUrl: whole, after: '' })
    assert.strictEqual(full.model.thumbs[uri], thumb, 'the timeline keeps its thumbnail')
    assert.strictEqual(full.model.full[uri], whole)

    const copy = send({ ...shown.model, gallery: '' }, { _tag: 'ActedOnImage', uri, action: 'copy' })
    assert.deepStrictEqual(
      copy.commands.map(command => command.name),
      ['LoadFull'],
      'Copy from a thumbnail waits for the whole image',
    )
    const copied = send(copy.model, { _tag: 'LoadedFull', uri, dataUrl: whole, after: 'copy' })
    assert.deepStrictEqual(
      copied.commands.map(command => [command.name, argsOf(command)]),
      [['CopyImage', { src: whole }]],
    )
  })

  it.effect('Copy reads the stored bytes even when the gallery already has a remote address', () =>
    Effect.gen(function* () {
      const { client } = yield* SceneKernel.make({ scene: 'remote-picture-copy', fixtures: [] })
      const base = viewer.artifactBase
      const reads = attachmentReads.of()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          viewer.artifactBase = base
          attachmentReads.provide(reads)
        }),
      )
      viewer.artifactBase = 'https://pictures.example'
      const uri = `artifact:sha256:${'c'.repeat(64)}`
      const address = 'https://pictures.example/artifacts/shot?token=1.a'
      attachmentReads.provide({
        ...reads,
        get: (_client, { include }) =>
          Effect.succeed({
            artifact: { size: 5, mediaType: 'image/png', name: 'shot.png' },
            handle: { path: '/artifacts/shot?token=1.a' },
            base64: include === 'base64' ? 'd2hvbGU=' : null,
            thumbnail: null,
          }),
      })
      const shot: ThreadMessage = { ...message(1), parts: [{ _tag: 'AttachmentRef', uri, mediaType: 'image/png', name: 'shot.png', size: 5 }] }
      const arrived = send(threadViewInitial('t1', 'x'), received({ _tag: 'Delta', message: shot, cursor: 1 }))
      const shown = send(arrived.model, { _tag: 'LoadedThumb', uri, dataUrl: `${address}&size=preview` })
      const opened = send(shown.model, { _tag: 'OpenedImage', uri })
      const gallery = send(opened.model, yield* ThreadPictures.full(client, { uri, threadId: 't1', after: '' }))
      assert.strictEqual(gallery.model.full[uri], address)
      const copy = send(gallery.model, { _tag: 'ActedOnImage', uri, action: 'copy' })
      const input = { uri, threadId: 't1', after: 'copy' } as const
      assert.deepStrictEqual(argsOf(copy.commands.find(command => command.name === 'LoadFull')), input)
      const copied = send(copy.model, yield* ThreadPictures.full(client, input))
      assert.deepStrictEqual(
        copied.commands.map(command => [command.name, argsOf(command)]),
        [['CopyImage', { src: 'data:image/png;base64,d2hvbGU=' }]],
      )
      assert.strictEqual(copied.model.full[uri], address)
    }).pipe(Effect.scoped),
  )

  it('removing a pending file drops only that one', () => {
    const other = { ...dot, name: 'b.txt', mediaType: 'text/plain' }
    const next = send({ ...threadViewInitial('t1', 'x'), pending: [dot, other] }, { _tag: 'RemovedFile', index: 0 })
    assert.deepStrictEqual(next.model.pending, [other])
  })

  it('a file taken out of the draft tells the server to let go of its bytes; one sent, queued or kept does not', () => {
    const dropped: Array<string> = []
    const early = (upload: string) => {
      earlyDrops.set(upload, () => dropped.push(upload))
      return { ...dot, upload }
    }
    const first = early('up-1')
    const second = early('up-2')
    const drafting = { ...threadViewInitial('t1', 'x'), turnKnown: true, draft: 'look', pending: [first, second] }
    const sent = send(drafting, { _tag: 'Submitted' }).model
    assert.deepStrictEqual(sent.pending, [])
    assert.deepStrictEqual(dropped, [], 'the send takes both')
    send({ ...drafting, busy: true, runId: 'r1' }, { _tag: 'SubmittedQueue' })
    assert.deepStrictEqual(dropped, [], 'the queued message takes both')
    const removed = send(drafting, { _tag: 'RemovedFile', index: 0 }).model
    assert.deepStrictEqual(dropped, ['up-1'])
    send(removed, { _tag: 'RemovedFile', index: 0 })
    assert.deepStrictEqual(dropped, ['up-1', 'up-2'])
    earlyDrops.clear()
  })

  it('an image the × or a deletion took out returns to its place when Undo brings its name back, and a send forgets it', () => {
    const image = (number: number) => ({ ...dot, name: `${number}.png`, imageRef: `@Image${number}` })
    const names = (model: ThreadViewModel) => model.pending.map(file => file.name)
    const words = 'a @Image1 b @Image2 c @Image3 '
    const start = { ...threadViewInitial('t1', 'x'), turnKnown: true, draft: words, pending: [image(1), image(2), image(3)] }
    const removed = send(start, { _tag: 'RemovedFile', index: 1 }).model
    assert.deepStrictEqual([removed.draft, names(removed)], ['a @Image1 b c @Image3 ', ['1.png', '3.png']])
    assert.deepStrictEqual(removed.draftEdits, [{ from: words, value: removed.draft }], 'the field takes it as one Undo step')
    const undone = send(removed, { _tag: 'ComposerTyped', value: words }).model
    assert.deepStrictEqual(undone.pending, start.pending)
    assert.isNull(undone.draftEdits)
    const redone = send(undone, { _tag: 'ComposerTyped', value: removed.draft }).model
    assert.deepStrictEqual(names(redone), ['1.png', '3.png'])
    const emptied = send(redone, { _tag: 'ComposerTyped', value: '' }).model
    assert.deepStrictEqual(names(emptied), [])
    assert.deepStrictEqual(names(send(emptied, { _tag: 'ComposerTyped', value: removed.draft }).model), ['1.png', '3.png'])
    const sent = send(redone, { _tag: 'Submitted' }).model
    assert.deepStrictEqual(sent.removedImages, [])
    assert.deepStrictEqual(names(send(sent, { _tag: 'ComposerTyped', value: 'like @Image2 ' }).model), [])
  })

  it('a removed picture whose bytes went ahead is let go once, and Undo then a send still brings the file itself', () => {
    const dropped: Array<string> = []
    earlyDrops.set('up-1', () => dropped.push('up-1'))
    const picture = { ...dot, name: '1.png', imageRef: '@Image1', upload: 'up-1' }
    const start = { ...threadViewInitial('t1', 'x'), turnKnown: true, draft: 'look @Image1 ', pending: [picture] }
    const removed = send(start, { _tag: 'RemovedFile', index: 0 }).model
    assert.deepStrictEqual([removed.pending, dropped], [[], ['up-1']])
    const undone = send(removed, { _tag: 'ComposerTyped', value: start.draft }).model
    assert.deepStrictEqual(undone.pending, [picture])
    const sent = send(undone, { _tag: 'Submitted' }).model
    // The send finds nothing held under `up-1` and uploads the file (`early-uploads.test.ts`), so its bytes must be there.
    assert.deepStrictEqual(sent.sending?.files, [picture])
    assert.deepStrictEqual([sent.pending, dropped], [[], ['up-1']], 'the send lets go of nothing more')
    earlyDrops.clear()
  })
})

const withMessages = (threadId: string, seqs: ReadonlyArray<number>) => ({ ...threadViewInitial(threadId, threadId), messages: seqs.map(message) })

describe('thread switch', () => {
  it('reopening a thread draws the messages it showed before the watch answers', () => {
    const away = openThread(withMessages('t1', [1, 2]), 't2', 't2', undefined)
    const back = openThread(away, 't1', 't1', undefined)
    assert.deepStrictEqual(
      back.messages.map(item => item.seq),
      [1, 2],
    )
  })

  it('keeps live text in an open panel even with no previous pages', () => {
    const live = { runId: 'running', step: 1, text: 'still writing', reasoning: '', calls: [] }
    const active = { ...withMessages('running', [1]), live, busy: true, runId: live.runId }
    const limit = ThreadViewPart.preferencesOf({ recentThreads: 0, toolCalls: undefined, busyEnter: undefined, fontSize: undefined })
    const next = send(active, limit).model
    assert.strictEqual(next.live, live)
    assert.strictEqual(next.messages, active.messages)
  })

  it('bounds previously visited pages even when the setting shrinks', () => {
    const preferences = (recentThreads: number) =>
      ThreadViewPart.preferencesOf({ recentThreads, toolCalls: undefined, busyEnter: undefined, fontSize: undefined })
    let view = send(threadViewInitial('t0', 'start'), preferences(3)).model
    for (let i = 1; i <= 30; i++) view = openThread({ ...view, messages: [message(i)] }, `t${i}`, 'next', undefined)
    assert.deepStrictEqual(
      view.recent.map(entry => entry.threadId),
      ['t29', 't28', 't27'],
    )
    const smaller = send(view, preferences(1)).model
    assert.deepStrictEqual(
      smaller.recent.map(entry => entry.threadId),
      ['t29'],
    )
    assert.strictEqual(openThread(smaller, 't29', 'back', undefined).messages.length, 1)
    assert.strictEqual(openThread(smaller, 't1', 'old', undefined).since, 0)
  })

  it('keeps the eight most recent threads', () => {
    const ids = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']
    const last = ids.reduce((model, id) => openThread({ ...model, messages: [message(1)] }, id, id, undefined), threadViewInitial('t0', 't0'))
    assert.deepStrictEqual(openThread(last, 't1', 't1', undefined).messages, [])
    assert.strictEqual(openThread(last, 't3', 't3', undefined).messages.length, 1)
  })

  it('every open asks for a fresh messages watch, even of a thread shown before', () => {
    const first = threadViewInitial('t1', 't1')
    assert.notStrictEqual(openThread(openThread(first, 't2', 't2', undefined), 't1', 't1', undefined).opened, first.opened)
  })

  it('"Show earlier messages" draws another page of rows, and reopening the thread starts over', () => {
    const model = threadViewInitial('t1', 't1')
    assert.strictEqual(model.shown, timelinePage)
    const wider = send(model, { _tag: 'ShowedEarlier' }).model
    assert.strictEqual(wider.shown, timelinePage * 2)
    assert.strictEqual(openThread(wider, 't2', 't2', undefined).shown, timelinePage)
    assert.deepStrictEqual(send(wider, { _tag: 'ShowedEarlier' }).commands, [], 'no command: the model alone changes')
  })
})

describe('a thread tab off screen', () => {
  const keysOf = (model: ThreadViewModel, onScreen: boolean) =>
    ThreadViewPart.subscriptions(model, message => message, '', onScreen).map(subscription => subscription.key.split(':')[0])
  const delta = (cursor: number) => ThreadViewMessage.ReceivedAgentEvent({ event: { _tag: 'StepStarted', threadId: 't1', runId: 'r1', step: 1 }, cursor })

  // Planted fault: leave `agent` in the list whatever `onScreen` says and a covered tab streams every delta again.
  it('follows no live deltas, and still its messages, its run and its facts', () => {
    const busy = { ...threadViewInitial('t1', 'Fix login'), busy: true, runId: 'r1' }
    assert.include(keysOf(busy, true), 'agent')
    const covered = keysOf(busy, false)
    assert.notInclude(covered, 'agent')
    for (const key of ['messages', 'run', 'facts']) assert.include(covered, key)
  })

  // Planted fault: ignore `working` and a turn another page started in a covered tab never shows as running.
  it('hears from the thread facts that a turn began, and follows its run', () => {
    const idle = threadViewInitial('t1', 'Fix login')
    const facts = (model: ThreadViewModel, working: boolean) =>
      send(model, ThreadViewMessage.ReceivedBackgroundJobs({ thread: 't1', jobs: 0, reason: '', working }))
    assert.deepStrictEqual(facts(idle, false).commands, [])
    const asked = facts(idle, true)
    assert.deepStrictEqual(
      asked.commands.map(command => command.name),
      ['FindTurn'],
    )
    const found = send(asked.model, ThreadViewMessage.FoundTurn({ thread: 't1', runId: 'r2', active: true }))
    assert.isTrue(found.model.busy)
    assert.strictEqual(found.model.runId, 'r2')
    assert.deepStrictEqual(found.out, { _tag: 'StartedRun', runId: 'r2' })
    assert.include(keysOf(found.model, false), 'run', 'its end comes from the run')
    assert.deepStrictEqual(facts(found.model, true).commands, [], 'a view that follows a turn asks nothing')
  })

  // Planted fault: drop the `runId` check and facts read just before the end start the finished turn again.
  it('a turn that already ended here, or one of another thread, starts nothing', () => {
    const ended = { ...threadViewInitial('t1', 'Fix login'), runId: 'r1' }
    for (const found of [
      { thread: 't1', runId: 'r1', active: true },
      { thread: 't1', runId: 'r2', active: false },
      { thread: 't2', runId: 'r2', active: true },
    ])
      assert.deepStrictEqual(send(ended, ThreadViewMessage.FoundTurn(found)).model, ended)
  })

  // Planted fault: keep the cursor across an open and the next thread asks for everything after another thread's event.
  it('keeps the last live event it drew, to read on from, until another thread opens', () => {
    const model = send(threadViewInitial('t1', 'Fix login'), delta(41)).model
    assert.strictEqual(model.agentFrom, 41)
    assert.isNull(openThread(model, 't2', 't2', undefined).agentFrom)
  })

  const fromAgent = (seq: number): ThreadMessage => ({ ...message(seq), author: { id: 'claude', kind: 'agent', installation: null } })
  const arrival = (model: ThreadViewModel, seq: number) => send(model, received({ _tag: 'Delta', message: fromAgent(seq), cursor: seq }))
  const seeing = (step: ReturnType<typeof send>) => step.commands.filter(command => command.name === 'SeeThread').map(argsOf)
  const watchOf = (model: ThreadViewModel, onScreen: boolean) =>
    ThreadViewPart.subscriptions(model, each => each, '', onScreen).find(each => each.name === 'visible')?.key
  /** A thread read to its end (place 2, reported): in front, and on a page in view. */
  const readTab = () => {
    const known = send(
      threadViewInitial('t1', 'Fix login'),
      ThreadViewMessage.ReceivedContext({ me: 'alice', agentId: 'default', model: 'scripted/default', agents: {}, profiles: [] }),
    ).model
    const placed = send(known, ThreadViewMessage.ReceivedSeen({ thread: 't1', seq: 2, at: null })).model
    const read = send(placed, received({ _tag: 'Snapshot', thread: 't1', messages: [message(1), fromAgent(2)], cursor: 2 })).model
    return send(read, ThreadViewMessage.Saw({ seq: 2 })).model
  }
  /** The same thread, with another tab of its group in front of it: what the shell's cover flag turns into. */
  const coveredTab = () => send(readTab(), ThreadViewMessage.Left({ at: 60_000 }))

  // Owner ask: a thread behind another tab of its group was marked read although nobody looked at it.
  it('a covered tab draws what it already holds, and reads nothing again', () => {
    const covered = coveredTab()
    assert.deepStrictEqual(covered.commands, [], 'the cover asks nothing of the server')
    assert.deepStrictEqual(
      covered.model.messages.map(item => item.seq),
      [1, 2],
      'what it holds stays',
    )
    assert.strictEqual(ThreadViewPart.rows(covered.model).length, ThreadViewPart.rows(readTab()).length, 'the same rows, drawn at once')
  })

  // Planted fault: drop what a covered tab receives and its reader opens on a hole once it is shown.
  it('a covered tab keeps the messages that arrive while it is behind', () => {
    const missed = arrival(coveredTab().model, 3)
    assert.deepStrictEqual(
      missed.model.messages.map(item => item.seq),
      [1, 2, 3],
    )
  })

  // Planted fault: gate `threads.see` on document visibility alone and a covered tab marks the thread read unseen.
  it('a covered tab writes no `threads.see`: the cover counts as away', () => {
    assert.deepStrictEqual(ThreadViewPart.viewMessage({ inView: false, away: false, at: 60_000 }), ThreadViewMessage.Left({ at: 60_000 }))
    assert.strictEqual(ThreadViewPart.viewMessage({ inView: true, away: false, at: 60_000 }), null, 'a tab in view says nothing as it starts')
    const covered = coveredTab()
    assert.notStrictEqual(watchOf(covered.model, true), watchOf(covered.model, false), 'the cover starts its view watch again')
    assert.deepStrictEqual(seeing(covered), [], 'the cover itself reports nothing')
    assert.deepStrictEqual(seeing(arrival(covered.model, 3)), [], 'neither does a message that arrives while covered')
    assert.strictEqual(arrival(covered.model, 3).model.seen.seq, 2, 'the place stands still')
  })

  // Planted fault: let a tab shown again keep away and the thread it showed stays unread; report per message and it reports twice.
  it('a tab shown again reports once, up to the newest message on screen', () => {
    const missed = arrival(coveredTab().model, 3)
    const said = ThreadViewPart.viewMessage({ inView: true, away: true, at: 80_000 })
    if (said === null) return assert.fail('a tab that was away hears of its return')
    assert.deepStrictEqual(said, ThreadViewMessage.Returned({ at: 80_000 }))
    const back = send(missed.model, said)
    assert.deepStrictEqual(seeing(back), [{ threadId: 't1', seq: 3 }], 'one report, up to the newest on screen')
    const answered = send(back.model, ThreadViewMessage.Saw({ seq: 3 })).model
    assert.deepStrictEqual(seeing(send(answered, ThreadViewMessage.Returned({ at: 90_000 }))), [], 'a second look adds nothing')
  })
})

describe('the thread view under playback', () => {
  it('a recording opens the thread marked as one, so its streams are read directly', () => {
    const model = Recording.open(ThreadViewPart.init().model, 't1', 't1', undefined)
    assert.strictEqual(model.replay, true, 'the kept book exists to survive a live tab collection, not a recording')
    assert.strictEqual(model.threadId, 't1')
    assert.strictEqual(openThread(model, 't2', 't2', undefined).replay, false, 'a live thread keeps the kept book')
  })
})

describe('the bounded first page', () => {
  /** A thread opened on its newest page: 80 messages drawn, and `earlier` naming the page before them. */
  const openedOnPage = (earlier: number | null) => ({
    ...threadViewInitial('t1', 't1'),
    messages: Array.from({ length: timelinePage }, (_, index) => message(121 + index)),
    earlier,
  })

  it('a bounded snapshot keeps the page cursor, and a delta leaves it alone', () => {
    const model = threadViewInitial('t1', 't1')
    const bounded = ThreadViewPart.update(
      model,
      received({ _tag: 'Snapshot', thread: 't1', messages: [message(181), message(182)], cursor: 182, earlier: 181 }),
    )
    assert.strictEqual(bounded.model.earlier, 181, 'the page before it starts below 181')
    // A delta appends above the page; it never unbinds the pages below it.
    const appended = ThreadViewPart.update(bounded.model, received({ _tag: 'Delta', message: message(183), cursor: 183 }))
    assert.strictEqual(appended.model.earlier, 181)
    assert.deepStrictEqual(
      appended.model.messages.map(item => item.seq),
      [181, 182, 183],
    )
  })

  it('a bounded snapshot after a reopen drops cached rows a gap separates from its page', () => {
    const away = openThread(
      withMessages(
        't1',
        Array.from({ length: 100 }, (_, index) => index + 1),
      ),
      't2',
      't2',
      undefined,
    )
    const back = openThread(away, 't1', 't1', undefined)
    const page = Array.from({ length: 10 }, (_, index) => message(250 + index))
    const opened = ThreadViewPart.update(back, received({ _tag: 'Snapshot', thread: 't1', messages: page, cursor: 259, earlier: 250 }))
    assert.deepStrictEqual(
      opened.model.messages.map(item => item.seq),
      page.map(item => item.seq),
      'seq 101–249 are missing, so the cached rows below them would read as one continuous transcript',
    )
    const adjacent = ThreadViewPart.update(back, received({ _tag: 'Snapshot', thread: 't1', messages: [message(101)], cursor: 101, earlier: 101 }))
    assert.strictEqual(adjacent.model.messages.length, 101, 'a page that continues the cached rows keeps them')
  })

  it('an unbounded snapshot clears the cursor: the whole history is loaded, nothing is left to ask for', () => {
    const model = openedOnPage(41)
    const whole = ThreadViewPart.update(model, received({ _tag: 'Snapshot', thread: 't1', messages: [message(1)], cursor: 1 }))
    assert.isNull(whole.model.earlier)
  })

  it('"Show earlier messages" reads one page at a time once the page it holds has no hidden rows', () => {
    const model = openedOnPage(41)
    const asked = send(model, { _tag: 'ShowedEarlier' })
    assert.deepStrictEqual(
      asked.commands.map(command => command.name),
      ['LoadEarlier', 'WatchPage'],
    )
    assert.deepStrictEqual(argsOf(asked.commands[0]), { threadId: 't1', cursor: 41, opened: model.opened, tries: 1 })
    assert.strictEqual(asked.model.shown, timelinePage, 'nothing is drawn until the page arrives')
    // With no page cursor left, the button only widens the window over the rows already loaded.
    const exhausted = send(openedOnPage(null), { _tag: 'ShowedEarlier' })
    assert.deepStrictEqual(exhausted.commands, [])
    assert.strictEqual(exhausted.model.shown, timelinePage * 2)
  })

  it('a page of older messages merges below the loaded ones, raises the window and carries the next cursor', () => {
    const model = openedOnPage(41)
    const older = Array.from({ length: timelinePage }, (_, index) => message(41 + index))
    const next = send(model, { _tag: 'ReceivedEarlier', threadId: 't1', opened: model.opened, cursor: 41, messages: older, next: null })
    assert.deepStrictEqual(
      next.model.messages.map(item => item.seq),
      Array.from({ length: timelinePage * 2 }, (_, index) => 41 + index),
      'the older page is prepended in seq order',
    )
    assert.strictEqual(next.model.shown, timelinePage * 2, 'the page it joined is drawn')
    assert.isNull(next.model.earlier, 'the oldest page says nothing is before it')
  })

  /** One page of rows, `count` of them from `from`: what `messages.list` answers with. */
  const page = (from: number, count = timelinePage) => Array.from({ length: count }, (_, index) => message(from + index))

  // Owner round 52: no "Show earlier messages" button, so a jump to an old message (Jump to message,
  // page.timeline.message.reveal) reads the page around the message by itself, then reveals it.
  it('a jump to a message older than the loaded pages reads the page around it once, then draws and reveals it', () => {
    const model = openedOnPage(41)
    const asked = send(model, { _tag: 'RevealedMessage', messageId: 'm5', root: 'thread-scroll' })
    assert.deepStrictEqual(
      asked.commands.map(command => [command.name, argsOf(command)]),
      ['LoadAround', 'WatchPlace'].map(name => [name, { threadId: 't1', opened: model.opened, messageId: 'm5', seq: 0, tries: 1 }]),
      'm5 is not loaded: its page is read, not a reveal that finds nothing',
    )
    const answer = { _tag: 'ReceivedAround', threadId: 't1', opened: model.opened, messageId: 'm5', seq: 0, messages: page(1, 40), next: 40 } as const
    const found = send(asked.model, answer)
    assert.deepStrictEqual(
      found.commands.map(command => [command.name, argsOf(command)]),
      [
        ['RevealMessage', { root: 'thread-scroll', messageId: 'm5', wash: true, glide: false }],
        ['LoadLater', { threadId: 't1', opened: model.opened, cursor: 40, tries: 1 }],
        ['WatchPage', { threadId: 't1', asked: { ask: 'later', cursor: 40, opened: model.opened, tries: 1 } }],
      ],
      'the page after it is asked for with the jump; the thread has none before it',
    )
    assert.deepStrictEqual([found.model.earlier, found.model.later], [null, 40])
    // A loaded message is revealed at once.
    assert.deepStrictEqual(
      send(found.model, { _tag: 'RevealedMessage', messageId: 'm15', root: 'thread-scroll' }).commands.map(command => command.name),
      ['RevealMessage'],
    )
  })

  // Owner 2026-12-12: the breadcrumb's way up opens the parent where the sub-thread started (its fork seq).
  it('a jump to a place reads the page around it, then reveals the newest message at or before it', () => {
    const model = openedOnPage(41)
    const asked = send(model, { _tag: 'RevealedMessage', messageId: '', root: 'thread-scroll', seq: 7 })
    assert.deepStrictEqual(
      asked.commands.map(command => command.name),
      ['LoadAround', 'WatchPlace'],
    )
    const found = send(asked.model, { _tag: 'ReceivedAround', threadId: 't1', opened: model.opened, messageId: '', seq: 7, messages: page(1, 40), next: 40 })
    assert.deepStrictEqual(
      found.commands.map(command => command.name),
      ['RevealMessage', 'LoadLater', 'WatchPage'],
    )
    assert.deepStrictEqual(argsOf(found.commands[0]), { root: 'thread-scroll', messageId: 'm7', wash: true, glide: false })
    assert.strictEqual(found.model.jumpedTo, 'm7', 'the timeline puts the row at its place as it draws it')
    assert.strictEqual(send(found.model, ThreadViewMessage.RevealSettled({ found: true })).model.jumpedTo, '', 'once: a later jump to it starts anew')
  })

  // The Messages list's row for a long stretch of work lands on its last message, which may be a call or a card: no row of its own.
  it('a jump to a message the timeline draws no row of lands on the newest drawn one before it', () => {
    const silent = (seq: number): ThreadMessage => ({
      ...message(seq),
      parts: [{ _tag: 'ToolCall', callId: `c${String(seq)}`, tool: 'fs.read', input: { path: 'shop/page.ts' } }],
    })
    const model = openedOnPage(41)
    const here = { ...model, messages: model.messages.map(item => (item.seq === 130 ? silent(130) : item)) }
    const near = send(here, { _tag: 'OpenedTurn', seq: 130 })
    assert.deepStrictEqual(argsOf(near.commands[0]), { root: 'thread-scroll', messageId: 'm129', wash: false, glide: false })
    assert.strictEqual(near.model.jumpedTo, 'm129', 'the view is put at it')
    const linked = send(here, { _tag: 'RevealedMessage', messageId: 'm130', root: 'thread-scroll' })
    assert.deepStrictEqual(argsOf(linked.commands[0]), { root: 'thread-scroll', messageId: 'm129', wash: true, glide: true })
    assert.strictEqual(linked.model.jumpedTo, '', 'a link to a row already on the page scrolls to it and marks it')
  })

  it('an earlier page asked in another thread never touches the tab it was left for', () => {
    const a = openedOnPage(41)
    // The person asks A for its history, then retargets the tab to B before the answer lands.
    assert.deepStrictEqual(
      send(a, { _tag: 'ShowedEarlier' }).commands.map(command => command.name),
      ['LoadEarlier', 'WatchPage'],
    )
    const b = openThread(a, 't2', 't2', undefined)
    const shown = ThreadViewPart.update(b, received({ _tag: 'Snapshot', thread: 't2', messages: page(181), cursor: 260, earlier: 181 })).model
    const late = send(shown, { _tag: 'ReceivedEarlier', threadId: 't1', opened: a.opened, cursor: 181, messages: page(41), next: null })
    assert.strictEqual(late.model.shown, timelinePage, 'B draws the rows it already had')
    assert.strictEqual(late.model.earlier, 181, "B's own page cursor is the one left to ask for")
    assert.deepStrictEqual(
      late.model.messages.map(item => item.seq),
      shown.messages.map(item => item.seq),
      "A's history never joins B's transcript",
    )
  })

  it('reopening a thread ignores the page an older open asked for, and reads its own', () => {
    const first = openedOnPage(41)
    const away = openThread(first, 't2', 't2', undefined)
    const back = openThread(away, 't1', 't1', undefined)
    const stale = send(back, { _tag: 'ReceivedEarlier', threadId: 't1', opened: first.opened, cursor: 41, messages: page(41), next: null })
    assert.strictEqual(stale.model.shown, timelinePage, 'the open that asked is gone: its answer draws nothing')
    assert.deepStrictEqual(stale.model.messages, back.messages, 'and nothing joins the reopened transcript')
    // The rows it remembered keep their page cursor: a long thread left and reopened still pages back to its first message.
    assert.strictEqual(stale.model.earlier, 41, 'the reopened tab keeps the cursor of the rows it remembered')
    // The reopened view asks for itself, and its own answer lands: the older page prepends once, by id.
    const opened = ThreadViewPart.update(back, received({ _tag: 'Snapshot', thread: 't1', messages: page(121), cursor: 200, earlier: 121 })).model
    const fresh = send(opened, { _tag: 'ShowedEarlier' })
    assert.deepStrictEqual(argsOf(fresh.commands[0]), { threadId: 't1', cursor: 121, opened: opened.opened, tries: 1 })
    const joined = send(opened, { _tag: 'ReceivedEarlier', threadId: 't1', opened: opened.opened, cursor: 121, messages: page(41), next: 41 })
    const seqs = joined.model.messages.map(item => item.seq)
    assert.deepStrictEqual(
      seqs,
      Array.from({ length: timelinePage * 2 }, (_, index) => 41 + index),
      'one continuous transcript, in seq order',
    )
    assert.strictEqual(new Set(joined.model.messages.map(item => item.id)).size, seqs.length, 'no message is drawn twice')
    assert.strictEqual(joined.model.shown, timelinePage * 2, 'the page it joined is drawn')
    assert.strictEqual(joined.model.earlier, 41, 'the next cursor is the one its own page answered with')
  })

  it('a second answer for the page already answered widens nothing twice', () => {
    const model = openedOnPage(41)
    const answer = { _tag: 'ReceivedEarlier', threadId: 't1', opened: model.opened, cursor: 41, messages: page(1), next: 21 } as const
    const once = send(model, answer).model
    const twice = send(once, answer).model
    assert.strictEqual(once.shown, timelinePage * 2)
    assert.strictEqual(twice.shown, once.shown, 'the window grew once for the page it joined')
    assert.strictEqual(twice.earlier, 21)
    assert.deepStrictEqual(
      twice.messages.map(item => item.seq),
      once.messages.map(item => item.seq),
    )
  })
})

describe('thread view "Since you left" line', () => {
  const fromAgent = (seq: number): ThreadMessage => ({ ...message(seq), author: { id: 'claude', kind: 'agent', installation: null } })
  const opened = (seenSeq: number, messages: ReadonlyArray<ThreadMessage>) => {
    const model = { ...threadViewInitial('t1', 'Fix login'), me: 'alice' }
    const seen = send(model, ThreadViewMessage.ReceivedSeen({ thread: 't1', seq: seenSeq, at: null })).model
    return send(seen, received({ _tag: 'Snapshot', thread: 't1', messages: [...messages], cursor: messages.length })).model
  }
  const arrive = (model: ThreadViewModel, next: ThreadMessage, saw: number) =>
    send(send(model, received({ _tag: 'Delta', message: next, cursor: next.seq })).model, ThreadViewMessage.Saw({ seq: saw })).model

  it('a reply that arrives while the thread is in view draws no line: the place follows what the reader saw', () => {
    const read = send(opened(2, [message(1), fromAgent(2)]), ThreadViewMessage.Saw({ seq: 2 })).model
    const drawn = send(read, received({ _tag: 'Delta', message: fromAgent(3), cursor: 3 })).model
    assert.strictEqual(drawn.seen.seq, 3, 'no line drawn while the report is on its way')
    assert.strictEqual(arrive(read, fromAgent(3), 3).seen.seq, 3)
  })

  it('the line a thread opened on stays where it was while more replies arrive', () => {
    const read = send(opened(1, [message(1), fromAgent(2)]), ThreadViewMessage.Saw({ seq: 2 })).model
    assert.strictEqual(arrive(read, fromAgent(3), 3).seen.seq, 1)
  })

  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => fromAgent(from + at))
  const tailOf = (model: ThreadViewModel, from: number, to: number) =>
    send(model, received({ _tag: 'Snapshot', thread: 't1', messages: range(from, to), cursor: to, earlier: from }))
  const reads = (step: { readonly commands: ReadonlyArray<Command.Command<unknown, unknown>> }) =>
    step.commands.filter(command => ['LoadEarlier', 'LoadAround', 'LoadTail', 'LoadLater'].includes(command.name)).map(command => command.name)
  const around = (
    model: ThreadViewModel,
    asked: { readonly messageId: string; readonly seq: number },
    messages: ReadonlyArray<ThreadMessage>,
    next: number | null,
  ) => send(model, ThreadViewMessage.ReceivedAround({ threadId: 't1', opened: model.opened, ...asked, messages: [...messages], next }))

  it('a place far above the loaded tail opens on its line with one read, none of the pages between', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), me: 'alice' }
    const seen = send(model, ThreadViewMessage.ReceivedSeen({ thread: 't1', seq: 100, at: null })).model
    const tail = tailOf(seen, 4_921, 5_000)
    assert.deepStrictEqual(reads(tail), ['LoadAround'])
    assert.deepInclude(argsOf(tail.commands.find(command => command.name === 'LoadAround')), { threadId: 't1', messageId: '', seq: 100 })
    const landed = around(tail.model, { messageId: '', seq: 100 }, range(81, 160), 160)
    assert.deepStrictEqual(reads(landed), [], 'one read, then nothing')
    assert.deepInclude(landed.model, { earlier: 81, later: 160, latest: 5_000 })
    assert.isTrue(ThreadViewPart.rows(landed.model).some(item => item._tag === 'Since'))
    assert.isAtLeast(landed.model.shown, ThreadViewPart.rows(landed.model).length, 'the line and every row after it is drawn')
  })

  it('a place less than a page above the tail reads that page, so the window still reaches the newest message', () => {
    const model = { ...threadViewInitial('t1', 'Fix login'), me: 'alice' }
    const seen = send(model, ThreadViewMessage.ReceivedSeen({ thread: 't1', seq: 80, at: null })).model
    const tail = tailOf(seen, 101, 180)
    assert.deepStrictEqual(reads(tail), ['LoadEarlier'])
    const reached = send(
      tail.model,
      ThreadViewMessage.ReceivedEarlier({ threadId: 't1', opened: tail.model.opened, cursor: 101, messages: range(21, 100), next: 21 }),
    )
    assert.deepStrictEqual(reads(reached), [])
    assert.strictEqual(reached.model.later, null)
    assert.isTrue(ThreadViewPart.rows(reached.model).some(item => item._tag === 'Since'))
  })

  it('a jump to a message thousands back is one read, whatever arrives meanwhile, and lands on it', () => {
    const open = tailOf({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, 4_921, 5_000).model
    const target = fromAgent(300).id
    const asked = send(open, ThreadViewMessage.RevealedMessage({ messageId: target, root: 'thread-scroll' }))
    assert.deepStrictEqual(reads(asked), ['LoadAround'])
    const meanwhile = send(asked.model, received({ _tag: 'Delta', message: fromAgent(5_001), cursor: 5_001 }))
    assert.deepStrictEqual(reads(meanwhile), [])
    const landed = around(meanwhile.model, { messageId: target, seq: 0 }, range(281, 360), 360)
    assert.deepStrictEqual(reads(landed), ['LoadLater', 'LoadEarlier'], 'the pages on both sides are asked for with the jump, not at their edge')
    assert.deepInclude(argsOf(landed.commands.find(command => command.name === 'RevealMessage')), { messageId: target })
    assert.strictEqual(landed.model.seek, null)
    assert.deepInclude(landed.model, { later: 360, latest: 5_001 })
    // Until the message is scrolled to, the reader stands at the page's end without having gone there.
    assert.deepStrictEqual(reads(send(landed.model, ThreadViewMessage.ShowedLater())), [])
    const { opened } = landed.model
    const beside = send(landed.model, ThreadViewMessage.ReceivedLater({ threadId: 't1', opened, cursor: 360, messages: range(361, 440), next: 440 }))
    assert.deepInclude(beside.model, { later: 440, landing: true }, 'a page that comes before the scroll joins the rows')
    // Whoever scrolled past the page meanwhile said so once, to no effect: nothing would say it again.
    assert.deepStrictEqual(reads(send(landed.model, ThreadViewMessage.RevealSettled({ found: true }))), [], 'the page already asked for is not asked for twice')
    const there = send(beside.model, ThreadViewMessage.RevealSettled({ found: true }))
    assert.deepStrictEqual(reads(there), ['LoadLater'], 'one more is read ahead once the message is in view')
    assert.deepStrictEqual(reads(send(there.model, ThreadViewMessage.ShowedLater())), [], 'and once')
  })

  it('the page read after a jump leaves the message jumped to drawn, however many rows its messages take', () => {
    const working = (from: number, to: number) =>
      range(from, to).map(item => ({
        ...item,
        parts: [...item.parts, { _tag: 'ToolCall' as const, callId: `c${String(item.seq)}`, tool: 'fs.read', input: { path: 'shop/page.ts' } }],
      }))
    const drawn = (model: ThreadViewModel) => windowItems({ items: ThreadViewPart.rows(model), shown: model.shown }).items
    const open = tailOf({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, 4_921, 5_000).model
    const target = fromAgent(1).id
    const asked = send(open, ThreadViewMessage.RevealedMessage({ messageId: target, root: 'thread-scroll' }))
    const landed = around(asked.model, { messageId: target, seq: 0 }, working(1, 80), 80).model
    const first = drawn(landed)[0]
    assert.isAbove(ThreadViewPart.rows(landed).length, timelinePage, 'a message with a tool call takes more than one row')
    const there = send(landed, ThreadViewMessage.RevealSettled({ found: true })).model
    const page = ThreadViewMessage.ReceivedLater({ threadId: 't1', opened: there.opened, cursor: 80, messages: working(81, 160), next: 160 })
    assert.deepStrictEqual(drawn(send(there, page).model)[0], first)
  })

  it('a jump to a message the thread no longer holds ends, and leaves the reader where they are', () => {
    const open = tailOf({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, 4_921, 5_000).model
    const asked = send(open, ThreadViewMessage.RevealedMessage({ messageId: 'gone', root: 'thread-scroll' })).model
    const answered = around(asked, { messageId: 'gone', seq: 0 }, [], null)
    assert.strictEqual(answered.model.seek, null)
    assert.strictEqual(answered.model.messages, asked.messages)
  })

  it('a second jump pressed before the first answers is the one that lands', () => {
    const open = tailOf({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, 4_921, 5_000).model
    const [first, second] = [fromAgent(300).id, fromAgent(900).id]
    const one = send(open, ThreadViewMessage.RevealedMessage({ messageId: first, root: 'thread-scroll' })).model
    const two = send(one, ThreadViewMessage.RevealedMessage({ messageId: second, root: 'thread-scroll' })).model
    const early = around(two, { messageId: first, seq: 0 }, range(281, 360), 360)
    assert.strictEqual(early.model.seek?.messageId, second)
    const landed = around(early.model, { messageId: second, seq: 0 }, range(881, 960), 960)
    assert.deepInclude(argsOf(landed.commands.find(command => command.name === 'RevealMessage')), { messageId: second })
  })

  it('a jump that gets no answer says what it waits for and asks again, until its page lands', () => {
    const open = tailOf({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, 4_921, 5_000).model
    const target = fromAgent(300).id
    const place = { threadId: 't1', opened: open.opened, messageId: target, seq: 0 }
    const first = send(open, ThreadViewMessage.RevealedMessage({ messageId: target, root: 'thread-scroll' }))
    const second = send(first.model, ThreadViewMessage.PlaceWasLate({ ...place, tries: 1, connected: true }))
    assert.deepStrictEqual(reads(second), ['LoadAround'])
    assert.deepInclude(second.model.seek, { messageId: target, tries: 2, waitsFor: 'server' })
    const stale = send(second.model, ThreadViewMessage.PlaceWasLate({ ...place, tries: 1, connected: true }))
    assert.deepStrictEqual(reads(stale), [], 'the watch of an earlier ask says nothing')
    const cut = send(second.model, ThreadViewMessage.PlaceWasLate({ ...place, tries: 2, connected: false }))
    assert.deepInclude(cut.model.seek, { tries: 3, waitsFor: 'connection' })
    const landed = around(cut.model, { messageId: target, seq: 0 }, range(281, 360), 360)
    assert.deepInclude(landed.model, { seek: null, earlier: 281, later: 360 })
    assert.deepStrictEqual(reads(send(landed.model, ThreadViewMessage.PlaceWasLate({ ...place, tries: 3, connected: true }))), [])
  })

  it('your last message is found in the turns when no page holds it, and read with one read', () => {
    const open = tailOf({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, 4_921, 5_000).model
    const turn = (seq: number, by: string) => ({
      seq,
      at: seq,
      by,
      label: 'Hi',
      preview: '',
      state: 'answered' as const,
      failed: false,
      question: false,
      work: null,
    })
    const known = { ...open, turns: [turn(40, 'alice'), turn(300, 'alice'), turn(900, 'bea')] }
    const asked = send(known, ThreadViewMessage.RevealedOwn({ root: 'thread-scroll' }))
    assert.deepStrictEqual(reads(asked), ['LoadAround'])
    assert.deepInclude(asked.model.seek, { messageId: '', seq: 300 })
    assert.strictEqual(ThreadViewPart.goingWords(asked.model), 'Going to the message')
    const none = send(open, ThreadViewMessage.RevealedOwn({ root: 'thread-scroll' }))
    assert.isNull(none.model.seek)
  })

  it('back to the newest message ends a jump that still waits, and its page does not take the reader away', () => {
    const open = tailOf({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, 4_921, 5_000).model
    const target = fromAgent(300).id
    const waiting = send(open, ThreadViewMessage.RevealedMessage({ messageId: target, root: 'thread-scroll' })).model
    const back = send(waiting, ThreadViewMessage.ReturnedToNewest()).model
    assert.isNull(back.seek)
    const late = around(back, { messageId: target, seq: 0 }, range(281, 360), 360)
    assert.strictEqual(late.model.messages, back.messages)
  })

  it('a place the reader left far back is read around once, drawn, and left to the pane to scroll to', () => {
    const target = fromAgent(300).id
    const empty = send({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, ThreadViewMessage.RestoredPlace({ messageId: target }))
    assert.deepStrictEqual(reads(empty), [], 'nothing before the newest page is there')
    const seen = send(empty.model, ThreadViewMessage.ReceivedSeen({ thread: 't1', seq: 4_000, at: null })).model
    const asked = tailOf(seen, 4_921, 5_000)
    assert.deepStrictEqual(reads(asked), ['LoadAround'], 'the unread line does not pull the window elsewhere')
    assert.deepInclude(argsOf(asked.commands.find(command => command.name === 'LoadAround')), { messageId: target })
    const landed = around(asked.model, { messageId: target, seq: 0 }, range(281, 360), 360)
    assert.isFalse(landed.commands.some(command => command.name === 'RevealMessage'))
    assert.deepInclude(landed.model, { seek: null, earlier: 281, later: 360, latest: 5_000 })

    // The reader scrolled or pressed something first: the page that comes late does not take their messages away.
    const moved = send(asked.model, ThreadViewMessage.RestoredPlace({ messageId: null })).model
    assert.strictEqual(moved.seek, null)
    const late = around(moved, { messageId: target, seq: 0 }, range(281, 360), 360)
    assert.strictEqual(late.model.messages, moved.messages)
  })

  const watchOf = (step: { readonly commands: ReadonlyArray<Command.Command<unknown, unknown>> }) =>
    Schema.decodeUnknownSync(
      Schema.Struct({
        asked: Schema.Struct({ ask: Schema.Literals(['earlier', 'later', 'newest']), cursor: Schema.Number, opened: Schema.Number, tries: Schema.Number }),
      }),
    )(argsOf(step.commands.find(command => command.name === 'WatchPage'))).asked
  const waited = (step: ReturnType<typeof send>, connected = true) =>
    send(step.model, ThreadViewMessage.PageWasLate({ threadId: 't1', asked: watchOf(step), connected }))
  const readingUp = () => {
    const open = tailOf({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, 4_921, 5_000).model
    return { ...open, shown: ThreadViewPart.rows(open).length }
  }

  it('a page that gets no answer is asked for again by itself, as often as it takes, and says what it waits for', () => {
    const asked = send(readingUp(), ThreadViewMessage.ShowedEarlier())
    assert.deepStrictEqual(reads(asked), ['LoadEarlier'])
    assert.deepStrictEqual(reads(send(asked.model, ThreadViewMessage.ShowedEarlier())), [], 'one ask at a time, however often the reader scrolls there')

    const second = waited(asked)
    assert.deepStrictEqual(reads(second), ['LoadEarlier'])
    assert.deepInclude(argsOf(second.commands.find(command => command.name === 'LoadEarlier')), { cursor: 4_921, tries: 2 })
    assert.deepInclude(second.model.late, { edge: 'earlier', reason: '', waitsFor: 'server' })
    const third = waited(second, false)
    assert.deepStrictEqual(reads(third), ['LoadEarlier'])
    assert.strictEqual(third.model.late?.waitsFor, 'connection')
    assert.deepStrictEqual(reads(waited({ ...asked, model: third.model })), [], 'the watch of an older ask asks for nothing')

    const answer = ThreadViewMessage.ReceivedEarlier({ threadId: 't1', opened: asked.model.opened, cursor: 4_921, messages: range(4_841, 4_920), next: 4_841 })
    const landed = send(third.model, answer)
    assert.strictEqual(landed.model.earlier, 4_841)
    assert.strictEqual(send(landed.model, answer).model, landed.model, 'the answer to the other ask changes nothing')
    assert.deepStrictEqual(reads(waited({ ...third, model: landed.model })), [], 'the page is there: it is not asked for again')
  })

  it('a page let go while its answer was on the way is asked for again when the reader comes back to it', () => {
    const asked = send(readingUp(), ThreadViewMessage.ShowedEarlier())
    const away = { ...asked.model, earlier: 4_000 }
    const answered = send(
      away,
      ThreadViewMessage.ReceivedEarlier({ threadId: 't1', opened: away.opened, cursor: 4_921, messages: range(4_841, 4_920), next: 4_841 }),
    ).model
    assert.deepStrictEqual(reads(send({ ...answered, earlier: 4_921 }, ThreadViewMessage.ShowedEarlier())), ['LoadEarlier'])
    const quiet = waited({ ...asked, model: away }).model
    assert.deepStrictEqual(reads(send({ ...quiet, earlier: 4_921 }, ThreadViewMessage.ShowedEarlier())), ['LoadEarlier'], 'also when no answer came')
  })

  it('a watch on the messages that failed says why and is opened again by itself, and Retry opens it at once', () => {
    const watching = (model: ThreadViewModel) =>
      ThreadViewPart.subscriptions(model, message => message)
        .map(each => each.key)
        .find(key => key.startsWith('messages'))
    const open = threadViewInitial('t1', 'Fix login')
    const { threadId, opened } = open
    const failed = send(open, ThreadViewMessage.WatchFailed({ threadId, opened, reason: 'The disk is full.' }))
    assert.strictEqual(failed.model.watch.reason, 'The disk is full.')
    assert.deepStrictEqual(argsOf(failed.commands[0]), { threadId, opened, restarts: 0, tries: 1 })
    assert.strictEqual(watching(failed.model), watching(open), 'nothing is asked before the wait is over')

    const over = ThreadViewMessage.WatchedAgain({ threadId, opened, restarts: 0 })
    const again = send(failed.model, over).model
    assert.notStrictEqual(watching(again), watching(open), 'the watch opens again')
    assert.strictEqual(again.watch.reason, 'The disk is full.', 'the reason stays until messages come')
    assert.strictEqual(send(again, over).model, again, 'Retry pressed during the wait: the wait ending later opens nothing twice')

    const twice = send(again, ThreadViewMessage.WatchFailed({ threadId, opened, reason: 'The disk is full.' }))
    assert.deepStrictEqual(argsOf(twice.commands[0]), { threadId, opened, restarts: 1, tries: 2 }, 'each wait is longer')
    const read = send(
      send(twice.model, ThreadViewMessage.WatchedAgain({ threadId, opened, restarts: 1 })).model,
      received({ _tag: 'Snapshot', thread: 't1', messages: [message(1)], cursor: 1 }),
    ).model
    assert.deepInclude(read.watch, { tries: 0, reason: '' })
    assert.deepStrictEqual(
      read.messages.map(item => item.seq),
      [1],
    )
    assert.strictEqual(send(openThread(again, 't2', 'Other', undefined), over).model.watch.restarts, 0, 'another thread owes nothing to this one')
  })

  it('a watch that fails while the thread is read keeps its rows and lets new messages in again', () => {
    const drawn = { ...threadViewInitial('t1', 'Fix login'), messages: [message(1), message(2)], since: 1 }
    const { threadId, opened } = drawn
    const failed = send(drawn, ThreadViewMessage.WatchFailed({ threadId, opened, reason: 'The disk is full.' })).model
    assert.deepStrictEqual(failed.messages, drawn.messages)
    const again = send(failed, ThreadViewMessage.WatchedAgain({ threadId, opened, restarts: 0 })).model
    assert.strictEqual(again.since, 0, 'the newest page is read, which says how far the thread goes')
    const read = send(again, received({ _tag: 'Snapshot', thread: 't1', messages: [message(2), message(3)], cursor: 3, earlier: 2 })).model
    assert.deepStrictEqual(
      read.messages.map(item => item.seq),
      [1, 2, 3],
    )
  })

  it('a page that failed says why and is asked for again by itself, and Retry asks at once', () => {
    const asked = send(readingUp(), ThreadViewMessage.ShowedEarlier())
    const refused = send(
      asked.model,
      ThreadViewMessage.PageFailed({
        threadId: 't1',
        opened: asked.model.opened,
        late: { edge: 'earlier', cursor: 4_921, reason: 'The disk is full', waitsFor: 'server' },
      }),
    )
    const again = waited({ ...asked, model: refused.model })
    assert.deepStrictEqual(reads(again), ['LoadEarlier'])
    assert.strictEqual(again.model.late?.reason, 'The disk is full', 'the wait after it does not hide why it failed')

    const pressed = send(again.model, ThreadViewMessage.RetriedPage({ edge: 'earlier' }))
    assert.deepStrictEqual(reads(pressed), ['LoadEarlier'])
    assert.isNull(pressed.model.late)
    assert.deepStrictEqual(reads(waited({ ...again, model: pressed.model })), [], 'the press replaced the ask before it')
  })

  it('the page after the window, and the newest one, are asked for again the same way', () => {
    const open = readingUp()
    const jumped = send(open, ThreadViewMessage.RevealedMessage({ messageId: '', root: 'thread-scroll', seq: 1_000 })).model
    const later = around(jumped, { messageId: '', seq: 1_000 }, range(981, 1_060), 1_060)
    assert.deepStrictEqual(reads(waited(later)), ['LoadLater'])
    const newest = send(later.model, ThreadViewMessage.ReturnedToNewest())
    assert.deepStrictEqual(reads(newest), ['LoadTail'], 'the reader who wants the newest message does not wait for the page between')
    assert.deepStrictEqual(reads(waited(newest)), ['LoadTail'])
    assert.strictEqual(waited(newest).model.late?.edge, 'later')
    assert.deepStrictEqual(reads(send(newest.model, ThreadViewMessage.ShowedLater())), [], 'the page between does not take its place')
    const between = ThreadViewMessage.ReceivedLater({ threadId: 't1', opened: later.model.opened, cursor: 1_060, messages: range(1_061, 1_140), next: 1_140 })
    assert.strictEqual(send(newest.model, between).model, newest.model, 'nor does its answer')
    const shorter = waited({ ...newest, model: { ...newest.model, later: 1_040 } })
    assert.deepStrictEqual(reads(shorter), ['LoadTail'], 'it is the same page wherever the window ends meanwhile')
  })

  it('the newest page replaces the text on screen only while the reader waits for it', () => {
    const open = readingUp()
    const jumped = send(open, ThreadViewMessage.RevealedMessage({ messageId: '', root: 'thread-scroll', seq: 1_000 })).model
    const there = send(around(jumped, { messageId: '', seq: 1_000 }, range(981, 1_060), 1_060).model, ThreadViewMessage.RevealSettled({ found: true })).model
    const asked = send(there, ThreadViewMessage.ReturnedToNewest())
    const answer = ThreadViewMessage.ReceivedTail({ threadId: 't1', opened: there.opened, messages: range(4_921, 5_000), next: 4_921 })
    assert.isNull(send(asked.model, answer).model.later)

    const left = send(asked.model, ThreadViewMessage.LeftLater())
    assert.strictEqual(send(left.model, answer).model, left.model, 'they scrolled away to read: the late answer changes nothing')
    assert.deepStrictEqual(reads(waited({ ...asked, model: left.model })), [], 'and it is not asked for again')
    assert.deepStrictEqual(reads(send(left.model, ThreadViewMessage.ReturnedToNewest())), ['LoadTail'], 'a new press asks')
  })

  it('the newest message pressed while a jump still places its own wins over it', () => {
    const open = readingUp()
    const jumped = send(open, ThreadViewMessage.RevealedMessage({ messageId: '', root: 'thread-scroll', seq: 1_000 })).model
    const landing = around(jumped, { messageId: '', seq: 1_000 }, range(981, 1_060), 1_060).model
    assert.isTrue(landing.landing)
    const pressed = send(landing, ThreadViewMessage.ReturnedToNewest()).model
    const moved = send(pressed, ThreadViewMessage.LeftLater()).model
    assert.strictEqual(moved, pressed, 'the jump moved the page, not the reader')
    const settled = send(moved, ThreadViewMessage.RevealSettled({ found: true }))
    assert.deepStrictEqual(
      settled.commands.map(command => command.name),
      ['LandOnNewest'],
    )
    const back = send(settled.model, ThreadViewMessage.LandedOnNewest()).model
    assert.isFalse(back.landing)
    const shorter = { ...back, later: 1_040 }
    assert.strictEqual(send(shorter, ThreadViewMessage.ShowedLater()).model, shorter, 'a window that ends elsewhere does not end the ask')
    const answer = ThreadViewMessage.ReceivedTail({ threadId: 't1', opened: back.opened, messages: range(4_921, 5_000), next: 4_921 })
    assert.isNull(send(back, answer).model.later)
  })

  it('a jump ends the read of the older page it was scrolling to, whose watch still asks again', () => {
    const open = readingUp()
    const scrolling = send(open, ThreadViewMessage.ShowedEarlier())
    assert.deepStrictEqual(reads(scrolling), ['LoadEarlier'])
    const asked = scrolling.model.asking.earlier
    if (asked === null) return assert.fail('no older page was asked for')
    const jump = ThreadViewMessage.RevealedMessage({ messageId: '', root: 'thread-scroll', seq: 1_000 })
    const told = (step: ReturnType<typeof send>) => step.commands.map(command => `${command._tag} ${command.name}`)
    const jumped = send(scrolling.model, jump)
    assert.deepStrictEqual(told(jumped).slice(0, 2), ['Interrupt LoadEarlier', 'Effect LoadAround'])
    const late = send(jumped.model, ThreadViewMessage.PageWasLate({ threadId: 't1', asked, connected: true }))
    assert.deepStrictEqual(reads(late), ['LoadEarlier'])
    assert.isFalse(
      told(send(open, jump)).some(name => name.startsWith('Interrupt')),
      'nothing is ended when nothing is on its way',
    )
  })

  it('a night away that let the last read message go still says where it is, and the jump there is one read', () => {
    const read = tailOf({ ...threadViewInitial('t1', 'Fix login'), me: 'alice' }, 4_921, 5_000).model
    // The window kept only the newest pages while the tab was hidden; the place stands at 1 000.
    const back = { ...read, trimmed: true, seen: { thread: 't1', seq: 1_000, at: null, line: 'hold' as const } }
    assert.isFalse(ThreadViewPart.rows(back).some(item => item._tag === 'Since'))
    assert.strictEqual(ThreadViewPart.placeAway(back), 1_000)
    const asked = send(back, ThreadViewMessage.RevealedMessage({ messageId: '', root: 'thread-scroll', seq: 1_000 }))
    assert.deepStrictEqual(reads(asked), ['LoadAround'])
    const landed = around(asked.model, { messageId: '', seq: 1_000 }, range(981, 1_060), 1_060)
    assert.isTrue(ThreadViewPart.rows(landed.model).some(item => item._tag === 'Since'))
    assert.strictEqual(ThreadViewPart.placeAway(landed.model), 0)
  })

  const minutes = (count: number) => count * 60_000
  const delta = (model: ThreadViewModel, next: ThreadMessage) => send(model, received({ _tag: 'Delta', message: next, cursor: next.seq }))
  const seeing = (step: { readonly commands: ReadonlyArray<Command.Command<unknown, unknown>> }) =>
    step.commands.filter(command => command.name === 'SeeThread').map(argsOf)

  it('replies that arrive while the tab is hidden a while draw the line the reader comes back to', () => {
    const read = send(opened(2, [message(1), fromAgent(2)]), ThreadViewMessage.Saw({ seq: 2 })).model
    const left = send(read, ThreadViewMessage.Left({ at: 0 })).model
    const missed = delta(left, fromAgent(3))
    assert.deepStrictEqual(seeing(missed), [], 'a hidden page reports nothing')
    assert.strictEqual(missed.model.seen.seq, 2)
    const back = send(missed.model, ThreadViewMessage.Returned({ at: minutes(10) }))
    assert.deepInclude(argsOf(back.commands.find(command => command.name === 'ReadPlace')), { threadId: 't1' })
    // Nobody read it elsewhere meanwhile: the server still holds the place this page left at.
    const placed = send(back.model, ThreadViewMessage.ReceivedPlace({ thread: 't1', seq: 2 }))
    assert.strictEqual(placed.model.seen.seq, 2)
    assert.strictEqual(placed.model.seen.line, 'hold')
    assert.isFalse(ThreadViewPart.rows(missed.model).some(item => item._tag === 'Since'))
    assert.isTrue(
      ThreadViewPart.rows(placed.model).some(item => item._tag === 'Since'),
      'the same rows redraw with the line',
    )
    assert.deepStrictEqual(seeing(placed), [{ threadId: 't1', seq: 3 }], 'back in view: the server place moves on')
    assert.strictEqual(
      send(delta(placed.model, fromAgent(4)).model, ThreadViewMessage.Saw({ seq: 4 })).model.seen.seq,
      2,
      'the line stays above the first reply missed',
    )
  })

  it('a long absence that another tab or device read through draws no line', () => {
    const read = send(opened(2, [message(1), fromAgent(2)]), ThreadViewMessage.Saw({ seq: 2 })).model
    const missed = delta(send(read, ThreadViewMessage.Left({ at: 0 })).model, fromAgent(3)).model
    const back = send(missed, ThreadViewMessage.Returned({ at: minutes(10) })).model
    const placed = send(back, ThreadViewMessage.ReceivedPlace({ thread: 't1', seq: 3 })).model
    assert.strictEqual(placed.seen.seq, 3)
    assert.strictEqual(placed.seen.line, 'follow')
  })

  it('a glance at another tab is not leaving: replies that landed during it draw no line', () => {
    const read = send(opened(2, [message(1), fromAgent(2)]), ThreadViewMessage.Saw({ seq: 2 })).model
    const missed = delta(send(read, ThreadViewMessage.Left({ at: 0 })).model, fromAgent(3)).model
    const drawsLine = (model: ThreadViewModel) => ThreadViewPart.rows(model).some(item => item._tag === 'Since')
    assert.isFalse(drawsLine(missed), 'no line drawn while away: the place stands still, it does not hold')
    const back = send(missed, ThreadViewMessage.Returned({ at: 20_000 }))
    assert.isFalse(drawsLine(back.model))
    assert.strictEqual(back.model.seen.seq, 3)
    assert.strictEqual(back.model.seen.line, 'follow')
    assert.deepStrictEqual(seeing(back), [{ threadId: 't1', seq: 3 }])
  })

  it('a reply that lands before the open’s first report answered is read live, not missed', () => {
    // Opened read to its end while a run works: the next tool row arrives before `threads.see` answers.
    const live = delta(opened(2, [message(1), fromAgent(2)]), fromAgent(3)).model
    const answered = send(live, ThreadViewMessage.Saw({ seq: 3 })).model
    assert.strictEqual(answered.seen.line, 'follow')
    assert.strictEqual(answered.seen.seq, 3)
  })

  it('an open whose first report was cut follows what it shows: the replies after draw no line', () => {
    const cut = send(delta(opened(2, [message(1), fromAgent(2)]), message(3)).model, ThreadViewMessage.SeeFailed()).model
    const next = send(delta(cut, fromAgent(4)).model, ThreadViewMessage.Saw({ seq: 4 })).model
    assert.strictEqual(next.seen.line, 'follow')
    assert.strictEqual(next.seen.seq, 4)
  })

  it('a report a restart or a handoff cut keeps the place following: the next reply draws no line', () => {
    const read = send(opened(2, [message(1), fromAgent(2)]), ThreadViewMessage.Saw({ seq: 2 })).model
    const cut = send(delta(read, fromAgent(3)).model, ThreadViewMessage.SeeFailed()).model
    assert.strictEqual(cut.seen.line, 'follow')
    const next = delta(cut, fromAgent(4))
    assert.strictEqual(next.model.seen.seq, 4)
    assert.deepStrictEqual(seeing(next), [{ threadId: 't1', seq: 4 }], 'the next report carries what the cut one missed')
  })
})

// Owner round 37 #7, the add-flow council: Connect is a background job shown on the Runs on chip, Back returns to the
// picker with the draft, and a new computer keeps the folder only when it can open it.
describe('the new-thread page connects a computer in the background', () => {
  const draft = { address: 'http://box:7340', code: 'one-time', name: 'box' }

  it('Connect closes the form, keeps the draft, shows the chip connecting and pairs; a refusal waits on the chip', () => {
    const page = send(threadViewInitial('', ''), ThreadViewMessage.OpenedAdd({ flow: 'machine', source: '', parent: '' })).model
    const connecting = send(page, ThreadViewMessage.ConnectMachine({ name: 'box', url: 'http://box:7340', code: 'one-time', token: '', draft }))
    assert.isNull(connecting.model.adding, 'the person keeps typing: the form is gone')
    assert.deepStrictEqual(connecting.model.connecting, { name: 'box', failed: false, error: '' })
    assert.deepStrictEqual(connecting.model.machineDraft, draft)
    assert.deepStrictEqual(argsOf(connecting.commands[0]), { name: 'box', url: 'http://box:7340', code: 'one-time', token: '' })
    const refused = send(connecting.model, ThreadViewMessage.ConnectedMachine({ name: 'box', error: 'the code was already used' })).model
    assert.deepStrictEqual(refused.connecting, { name: 'box', failed: true, error: 'the code was already used' })
    assert.strictEqual(refused.start.host, '', 'nothing is picked until it pairs')
    // Reopening shows the refusal under the fields, with the draft; the chip is plain again.
    const reopened = send(refused, ThreadViewMessage.OpenedAdd({ flow: 'machine', source: '', parent: '' })).model
    assert.strictEqual(reopened.adding?.flow, 'machine')
    assert.strictEqual(reopened.connecting?.error, 'the code was already used')
    assert.isTrue(reopened.connecting?.failed)
  })

  it('restores a clone draft only for its machine and parent', () => {
    const open = (model: ReturnType<typeof threadViewInitial>, parent: string) =>
      send(model, ThreadViewMessage.OpenedAdd({ flow: 'clone', parent, source: '' })).model
    const saved = { source: 'a/repo', destination: '~/special' }
    const closed = send(open(threadViewInitial('', ''), '~/dev'), ThreadViewMessage.ClosedAdd({ result: '', cloneDraft: saved })).model
    assert.deepStrictEqual(open(closed, '~/dev').cloneDraft, saved)
    assert.strictEqual(open(closed, '~/work').cloneDraft.destination, '')
    const other = send(closed, ThreadViewMessage.ChoseHost({ host: 'another' })).model
    assert.strictEqual(open(other, '~/dev').cloneDraft.source, '')
  })

  it('a paired computer is picked and keeps the folder it can open; one it cannot open offers Choose folder', () => {
    const inFolder = send(threadViewInitial('', ''), ThreadViewMessage.ChoseFolder({ project: '/srv/app' })).model
    const connecting = send(inFolder, ThreadViewMessage.ConnectMachine({ name: 'box', url: 'http://box:7340', code: '', token: '', draft })).model
    const paired = send(connecting, ThreadViewMessage.ConnectedMachine({ name: 'box', error: '' }))
    assert.isNull(paired.model.connecting)
    assert.deepStrictEqual(paired.model.machineDraft, { address: '', code: '', name: '' })
    assert.deepStrictEqual({ host: paired.model.start.host, project: paired.model.project }, { host: 'box', project: '/srv/app' })
    assert.deepStrictEqual(argsOf(paired.commands[0]), { host: 'box', project: '/srv/app' }, 'the folder is checked on that computer')
    const kept = send(paired.model, ThreadViewMessage.CheckedFolder({ host: 'box', project: '/srv/app', reachable: true })).model
    assert.deepStrictEqual({ project: kept.project, folderMissing: kept.folderMissing }, { project: '/srv/app', folderMissing: '' })
    const missing = send(paired.model, ThreadViewMessage.CheckedFolder({ host: 'box', project: '/srv/app', reachable: false })).model
    assert.deepStrictEqual({ project: missing.project, folderMissing: missing.folderMissing }, { project: '', folderMissing: '/srv/app' })
    assert.strictEqual(send(missing, ThreadViewMessage.ChoseFolder({ project: '/home/me/app' })).model.folderMissing, '')
  })

  it("Pair it opens the form with that machine's name; what was typed for the same machine stays, another machine starts clean", () => {
    const pair = (from: ReturnType<typeof threadViewInitial>, name: string) =>
      send(from, ThreadViewMessage.OpenedAdd({ flow: 'machine', source: '', parent: '', name })).model
    const typed = { ...threadViewInitial('', ''), machineDraft: draft }
    assert.deepStrictEqual(pair(threadViewInitial('', ''), 'eve-wsl').machineDraft, { address: '', code: '', name: 'eve-wsl' })
    assert.deepStrictEqual(pair(typed, 'box').machineDraft, draft)
    assert.deepStrictEqual(pair(typed, 'eve-wsl').machineDraft, { address: '', code: '', name: 'eve-wsl' })
    assert.deepStrictEqual(pair(typed, '').machineDraft, draft, 'a plain Add machine keeps the draft')
  })

  it('Back returns to the Runs on menu with the draft kept', () => {
    const page = send(threadViewInitial('', ''), ThreadViewMessage.OpenedAdd({ flow: 'machine', source: '', parent: '' })).model
    const back = send(page, ThreadViewMessage.ClosedAdd({ result: '', machineDraft: draft, back: true })).model
    assert.isNull(back.adding)
    assert.deepStrictEqual(back.machineDraft, draft)
    assert.isTrue(back.reopenHost)
    assert.strictEqual(back.hostMenuOpened, page.hostMenuOpened + 1)
  })
})

describe('the new-thread page starts NOTREcode on a machine of the fleet', () => {
  const page = { ...threadViewInitial('', ''), draft: 'Fix the login', project: '/srv/app' }
  const pick = ThreadViewMessage.StartedHost({ host: 'desk', name: 'Desk' })
  const ready = ThreadViewMessage.HostReady({ host: 'desk', server: 'desk', error: '' })
  const failed = ThreadViewMessage.HostReady({ host: 'desk', server: '', error: 'Desk: NOTREcode did not start — Run `notre serve` there.' })
  const checked = (reachable: boolean) => ThreadViewMessage.CheckedFolder({ host: 'desk', project: '/srv/app', reachable })
  const names = (step: { readonly commands: ReadonlyArray<Command.Command<unknown, unknown>> }) =>
    step.commands.map(command => (command._tag === 'Interrupt' ? 'Interrupt' : command.name))
  const sends = (step: { readonly commands: ReadonlyArray<Command.Command<unknown, unknown>> }) => names(step).includes('CreateThread')

  it('workspace progress belongs to the thread making it and ends before the turn', () => {
    const thread = { ...page, threadId: 'here' }
    const progress = (active: boolean) => ThreadViewMessage.CreatingWorkspace({ threadId: 'here', active })
    assert.isFalse(send(page, progress(true)).model.creatingWorkspace)
    const creating = send(thread, progress(true)).model
    assert.isTrue(creating.creatingWorkspace)
    assert.isFalse(send(creating, progress(false)).model.creatingWorkspace)
  })

  it('a pick starts it while the person writes on; ready picks it, with the folder it has', () => {
    const starting = send(page, pick)
    assert.deepStrictEqual(names(starting), ['StartMachine', 'AwaitStart'])
    assert.deepStrictEqual(argsOf(starting.commands[0]), { host: 'desk' })
    assert.strictEqual(starting.model.start.host, '', 'nothing moves before it is ready')
    assert.strictEqual(starting.model.draft, page.draft)
    assert.isTrue(send(starting.model, ThreadViewMessage.StartingSlowly({ host: 'desk' })).model.starting?.slow)
    const step = ThreadViewMessage.HostProgress({ host: 'desk', words: 'Pairing…' })
    const pairing = send(starting.model, step)
    assert.strictEqual(pairing.model.starting?.progress, 'Pairing…')
    assert.strictEqual(send(pairing.model, ThreadViewMessage.HostProgress({ host: 'other', words: 'Starting…' })).model, pairing.model)
    const picked = send(pairing.model, ready)
    assert.isNull(send(picked.model, step).model.starting)
    assert.isNull(picked.model.starting)
    assert.deepStrictEqual([picked.model.start.host, picked.model.project, picked.model.checkingFolder], ['desk', '/srv/app', true])
    assert.deepStrictEqual(names(picked), ['Interrupt', 'CheckFolder'])
    const settled = send(picked.model, checked(true))
    assert.deepStrictEqual([settled.model.project, settled.model.checkingFolder, sends(settled)], ['/srv/app', false, false], 'nothing was sent by itself')
  })

  for (const change of ['start', 'ready', 'connect', 'folder'] as const) {
    it(`requires another Send after a destination change via ${change}`, () => {
      const draft = { ...page, pending: [dot] }
      const starting = change === 'start' || change === 'folder'
      const first = starting ? pick : ThreadViewMessage.ChoseHost({ host: 'desk' })
      const held = send(send(draft, first).model, { _tag: 'Submitted' }).model
      assert.strictEqual(held.held, 'send')
      const choices = {
        start: ThreadViewMessage.StartedHost({ host: 'box', name: 'Box' }),
        ready: ThreadViewMessage.ChoseHost({ host: 'box' }),
        connect: ThreadViewMessage.ConnectedMachine({ name: 'box', error: '' }),
        folder: ThreadViewMessage.ChoseFolder({ project: '/other' }),
      }
      const changed = send(held, choices[change]).model
      const host = change === 'folder' ? 'desk' : 'box'
      const selected = starting ? send(changed, ThreadViewMessage.HostReady({ host, server: host, error: '' })).model : changed
      const settled = send(selected, ThreadViewMessage.CheckedFolder({ host, project: selected.project, reachable: true }))
      assert.isFalse(sends(settled))
      assert.deepStrictEqual([settled.model.held, settled.model.draft, settled.model.pending], ['', page.draft, [dot]])
      assert.isTrue(sends(send(settled.model, { _tag: 'Submitted' })))
    })
  }

  it('Send pressed while it starts keeps the draft, and goes once the machine is ready and has the folder', () => {
    const pressed = send(send(page, pick).model, { _tag: 'Submitted' })
    assert.deepStrictEqual([pressed.model.held, pressed.model.draft, pressed.commands.length], ['send', page.draft, 0])
    const picked = send(pressed.model, ready)
    assert.deepStrictEqual([picked.model.held, picked.model.draft, sends(picked)], ['send', page.draft, false], 'the folder is asked for first')
    const sent = send(picked.model, checked(true))
    assert.isTrue(sends(sent))
    assert.deepInclude(argsOf(sent.commands.find(command => command._tag !== 'Interrupt' && command.name === 'CreateThread')), {
      project: '/srv/app',
      start: { mode: 'folder', base: '', host: 'desk', vcs: null },
    })
    assert.strictEqual(sent.model.held, '')
  })

  it('a waiting send taken back leaves its text in the box, and nothing goes when the machine is ready', () => {
    const pressed = send(send(page, pick).model, { _tag: 'Submitted' }).model
    const kept = send(pressed, ThreadViewMessage.Unheld()).model
    assert.deepStrictEqual([kept.held, kept.draft, ThreadViewPart.startRuns(kept)], ['', page.draft, true])
    const settled = send(send(kept, ready).model, checked(true))
    assert.deepStrictEqual([sends(settled), settled.model.draft], [false, page.draft])
  })

  it('a machine without the folder sends nothing: the page asks for one there, and going back finds the old one', () => {
    const pressed = send(send(page, pick).model, { _tag: 'Submitted' }).model
    const missing = send(send(pressed, ready).model, checked(false))
    assert.isFalse(sends(missing))
    assert.deepInclude(missing.model, { project: '', folderMissing: '/srv/app', held: '', draft: page.draft })
    const back = send(missing.model, ThreadViewMessage.ChoseHost({ host: '' }))
    assert.deepStrictEqual([back.model.project, back.model.folderMissing], ['/srv/app', ''])
    assert.deepStrictEqual(argsOf(back.commands[0]), { host: '', project: '/srv/app' })
  })

  it('another folder chosen while the machine is asked for the first: the held press is not sent for it', () => {
    const asked = send(send(send(page, pick).model, { _tag: 'Submitted' }).model, ready).model
    const other = send(asked, ThreadViewMessage.ChoseFolder({ project: '/srv/other' }))
    assert.deepInclude(other.model, { project: '/srv/other', held: '', checkingFolder: false })
    assert.isFalse(sends(send(other.model, checked(true))), 'the late answer is about the folder left')
  })

  it('Cancel start and picking another machine end the call; a late answer changes nothing', () => {
    const pressed = send(send(page, pick).model, { _tag: 'Submitted' }).model
    const endings = [ThreadViewMessage.CancelledStart(), ThreadViewMessage.ChoseHost({ host: '' }), ThreadViewMessage.ChoseHost({ host: 'worker-b' })]
    for (const ending of endings) {
      const ended = send(pressed, ending)
      assert.isNull(ended.model.starting)
      assert.deepStrictEqual([ended.model.held, ended.model.draft], ['', page.draft])
      assert.deepStrictEqual(names(ended).slice(0, 2), ['Interrupt', 'Interrupt'])
      const late = send(ended.model, ready)
      assert.strictEqual(late.model, ended.model)
      assert.deepStrictEqual(late.commands, [])
    }
  })

  it('a failed start keeps the draft and blocks Send until Start again or another machine', () => {
    const pressed = send(send(page, pick).model, { _tag: 'Submitted' }).model
    const refused = send(pressed, failed).model
    assert.deepInclude(refused, { held: '', draft: page.draft })
    assert.include(refused.starting?.error, 'did not start')
    for (const press of [{ _tag: 'Submitted' } as const, ThreadViewMessage.SubmittedNow(), ThreadViewMessage.SubmittedQueue()]) {
      const nothing = send(refused, press)
      assert.deepStrictEqual([nothing.commands.length, nothing.model.held, nothing.model.draft], [0, '', page.draft])
    }
    assert.isTrue(send(refused, ThreadViewMessage.ToggledStartDetails()).model.starting?.details)
    const again = send(refused, pick)
    assert.deepStrictEqual([again.model.starting?.error, names(again)[0]], ['', 'StartMachine'])
    const here = send(refused, ThreadViewMessage.ChoseHost({ host: '' })).model
    assert.isTrue(sends(send(here, { _tag: 'Submitted' })), 'this machine sends at once')
  })

  it('a pairing that ends meanwhile does not take the pick away, and a thread that exists starts nothing', () => {
    const starting = send(page, pick).model
    const paired = send(starting, ThreadViewMessage.ConnectedMachine({ name: 'box', error: '' })).model
    assert.deepStrictEqual([paired.starting?.host, paired.start.host], ['desk', ''])
    const existing = threadViewInitial('t1', 'Fix login')
    assert.deepStrictEqual(send(existing, pick).commands, [])
    assert.isNull(openThread(starting, 't1', 'Fix login', undefined).starting)
  })
})

describe('timeline rows while a step streams', () => {
  /** `count` stamped answers whose parts count their reads: what a draw costs, without a clock. */
  const counted = (count: number, run: string) => {
    const reads = { parts: 0 }
    const messages = Array.from({ length: count }, (_, index): ThreadMessage => {
      const plain: ThreadMessage = {
        ...message(index + 1),
        id: `${run}-${String(index + 1)}`,
        author: { id: 'agent:default', kind: 'agent', installation: null },
        parts: [
          { _tag: 'Text', text: `${run} ${String(index + 1)}` },
          { _tag: 'Extension', kind: 'agent.step', data: { runId: run, step: index + 1, promptThrough: 0 } },
        ],
      }
      return Object.defineProperty({ ...plain }, 'parts', {
        enumerable: true,
        get: () => {
          reads.parts++
          return plain.parts
        },
      })
    })
    return { reads, messages }
  }
  const streaming = (model: ThreadViewModel, run: string, text: string): ThreadViewModel => ({
    ...model,
    busy: true,
    live: { runId: run, step: 99, text, reasoning: '', calls: [] },
  })
  const texts = (model: ThreadViewModel) => Recording.timeline(model).items.flatMap(item => (item._tag === 'Prose' ? [item.text] : []))

  it('a streamed word reads no posted message again, and is drawn after them', () => {
    const { reads, messages } = counted(50, 'run-1')
    const model = { ...threadViewInitial('t1', 'Long'), messages }
    assert.strictEqual(texts(streaming(model, 'run-1', 'Hel')).at(-1), 'Hel')
    reads.parts = 0
    const next = texts(streaming(model, 'run-1', 'Hello'))
    assert.strictEqual(reads.parts, 0, 'the posted half is kept')
    assert.strictEqual(next.at(-1), 'Hello')
    assert.strictEqual(next.length, 51, 'the word before it left no row behind')
  })

  it('the step gives way to its message once that lands, and a tool that settles redraws its row', () => {
    const { messages } = counted(3, 'run-2')
    const model = { ...threadViewInitial('t1', 'Long'), messages }
    assert.deepStrictEqual(texts({ ...streaming(model, 'run-2', 'twice'), live: { runId: 'run-2', step: 3, text: 'twice', reasoning: '', calls: [] } }), [
      'run-2 1',
      'run-2 2',
      'run-2 3',
    ])
    const called: ThreadMessage = {
      ...message(4),
      author: { id: 'agent:default', kind: 'agent', installation: null },
      parts: [{ _tag: 'ToolCall', callId: 'c1', tool: 'fs.read', input: {} }],
    }
    const calls = [...messages, called]
    const statuses = (toolStatus: ThreadViewModel['toolStatus']) =>
      Recording.timeline({ ...model, messages: calls, busy: true, toolStatus }).items.flatMap(item =>
        item._tag === 'Tool' ? [item.status] : item._tag === 'Calls' ? item.calls.map(call => call.status) : [],
      )
    assert.deepStrictEqual([statuses({ c1: 'running' }), statuses({ c1: 'done' })], [['running'], ['done']])
  })

  it('two threads side by side each keep their rows', () => {
    const left = counted(20, 'left')
    const right = counted(20, 'right')
    const one = { ...threadViewInitial('t1', 'Left'), messages: left.messages }
    const two = { ...threadViewInitial('t2', 'Right'), messages: right.messages }
    const drawn = Recording.timeline(one).items
    Recording.timeline(two)
    left.reads.parts = 0
    assert.strictEqual(Recording.timeline(one).items, drawn, 'the other thread drew in between')
    assert.strictEqual(left.reads.parts, 0)
  })

  it('sets finished folds for the whole view, including earlier pages, without changing the other view or nested calls', () => {
    const turn = (seq: number): ThreadMessage => ({
      ...message(seq),
      author: { id: 'agent:default', kind: 'agent', installation: null },
      parts: [
        { _tag: 'ToolCall', callId: `c${seq}`, tool: 'fs.read', input: {} },
        { _tag: 'ToolResult', callId: `c${seq}`, output: 'ok', isError: false },
        { _tag: 'Text', text: 'Done.' },
        { _tag: 'Extension', kind: 'agent.step', data: { runId: `r${seq}`, step: 1, promptThrough: 0 } },
      ],
    })
    const folds = (model: ThreadViewModel) => Recording.timeline(model).items.flatMap(item => (item._tag === 'Fold' ? [item.open] : []))
    const other = { ...threadViewInitial('t1', 'Folds'), messages: [turn(2)] }
    const opened = send(other, ThreadViewMessage.SetWorkFolds({ open: true })).model
    const earlier = { ...opened, messages: [turn(1), ...opened.messages] }
    assert.deepStrictEqual(folds(earlier), [true, true])
    assert.deepStrictEqual(folds(other), [false])
    const one = send(earlier, ThreadViewMessage.ToggledTool({ callId: 'fold:r1' })).model
    assert.deepStrictEqual(folds(one), [false, true])
    const selected = send(one, ThreadViewMessage.ToggledTool({ callId: 'c2' })).model
    const closed = send({ ...selected, foldsOpen: true }, ThreadViewMessage.SetWorkFolds({ open: false })).model
    assert.deepStrictEqual(folds(closed), [false, false])
    assert.deepStrictEqual(closed.expanded, ['c2'])
    assert.deepStrictEqual(folds(send(closed, ThreadViewMessage.ToggledTool({ callId: 'fold:r2' })).model), [false, true])
    assert.isNull(openThread(closed, 't2', 'Other', undefined).workFolds)
  })

  it('opening finished work by default redraws a thread already drawn', () => {
    const step = (seq: number, parts: ThreadMessage['parts']): ThreadMessage => ({
      ...message(seq),
      author: { id: 'agent:default', kind: 'agent', installation: null },
      parts: [...parts, { _tag: 'Extension', kind: 'agent.step', data: { runId: 'run-3', step: seq, promptThrough: 0 } }],
    })
    const messages = [
      step(1, [
        { _tag: 'ToolCall', callId: 'c1', tool: 'fs.read', input: {} },
        { _tag: 'ToolResult', callId: 'c1', output: 'ok', isError: false },
      ]),
      step(2, [{ _tag: 'Text', text: 'Done.' }]),
    ]
    const model = { ...threadViewInitial('t1', 'Folds'), messages, foldsOpen: false }
    const open = (foldsOpen: boolean) => Recording.timeline({ ...model, foldsOpen }).items.flatMap(item => (item._tag === 'Fold' ? [item.open] : []))
    assert.deepStrictEqual([open(false), open(true)], [[false], [true]])
  })
})

describe('messages around the drawn window', () => {
  it('counts those above it, and none for a thread that fits its first page', () => {
    const short = { ...threadViewInitial('t1', 'Short'), messages: [message(1), message(2)], shown: timelinePage, earlier: null }
    assert.strictEqual(Recording.timeline(short).above, 0, 'nothing sits above a thread its first page holds')

    // A thread opened on its last page: 400 messages of which the newest 80 are loaded and drawn, so 320 wait above.
    const drawn = Array.from({ length: timelinePage }, (_, index) => message(321 + index))
    const long = { ...short, messages: drawn, earlier: 321 }
    assert.strictEqual(Recording.timeline(long).above, 320)

    // A page that landed but is not drawn yet counts as above.
    const loading = { ...long, messages: [...Array.from({ length: timelinePage }, (_, index) => message(241 + index)), ...drawn], earlier: 241 }
    assert.strictEqual(Recording.timeline(loading).above, 320)
  })

  it('counts those below it, and none at the newest message', () => {
    const window = { ...threadViewInitial('t1', 'Long'), messages: [message(1), message(2)], shown: timelinePage, earlier: null }
    assert.strictEqual(Recording.timeline({ ...window, later: null, latest: 2 }).below, 0, 'the window ends at the newest message')
    assert.strictEqual(Recording.timeline({ ...window, later: 2, latest: 7 }).below, 5)
    assert.strictEqual(Recording.timeline({ ...window, later: 2, latest: 0 }).below, 1, 'at least one while the newest is not known')
  })
})

describe('find in thread', () => {
  /** One page of rows, `count` of them from `from`: what `messages.list` answers with. */
  const page = (from: number, count: number) => Array.from({ length: count }, (_, index) => message(from + index))

  /** One message with the parts a person or an agent sent. */
  const wrote = (seq: number, parts: ThreadMessage['parts']): ThreadMessage => ({ ...message(seq), parts })

  const three = {
    ...threadViewInitial('t1', 'Fix the watcher'),
    messages: [
      wrote(1, [{ _tag: 'Text', text: 'The watcher misses a read.' }]),
      wrote(2, [
        { _tag: 'Text', text: 'Checking the loop.' },
        { _tag: 'ToolCall', callId: 'c1', tool: 'fs.read', input: { path: 'watcher.ts' } },
      ]),
      wrote(3, [{ _tag: 'Text', text: 'The watcher now retries.' }]),
    ],
  }

  const long = {
    ...three,
    messages: Array.from({ length: timelinePage }, (_, index) => wrote(101 + index, [{ _tag: 'Text', text: `#${String(101 + index)}` }])),
    earlier: 101,
  }

  type FindKinds = ReadonlyArray<'user' | 'agent' | 'tools'>
  type FindHit = { readonly id: string; readonly seq: number; readonly callId: string; readonly count: number }
  const foundOn = (
    model: ThreadViewModel,
    input: {
      readonly part: 'messages' | 'tools'
      readonly query?: string
      readonly kinds?: FindKinds
      readonly found?: ReadonlyArray<FindHit>
      readonly newest?: number
      readonly searchedTo?: number | null
      readonly toolsHidden?: boolean
      readonly before?: number
      readonly after?: number
    },
  ) =>
    send(model, {
      _tag: 'FoundMessages',
      threadId: 't1',
      opened: model.opened,
      query: input.query ?? model.find.query.trim(),
      kinds: [...(input.kinds ?? model.find.kinds)],
      part: input.part,
      ...(input.before === undefined ? {} : { before: input.before }),
      ...(input.after === undefined ? {} : { after: input.after }),
      found: [...(input.found ?? [])],
      newest: input.newest ?? 0,
      searchedTo: input.searchedTo ?? null,
      toolsHidden: input.toolsHidden ?? false,
    })
  const failedOn = (model: ThreadViewModel, part: 'messages' | 'tools', message: string, before?: number) =>
    send(model, {
      _tag: 'FindMessagesFailed',
      threadId: 't1',
      opened: model.opened,
      query: model.find.query.trim(),
      kinds: [...model.find.kinds],
      part,
      ...(before === undefined ? {} : { before }),
      message,
    })
  const names = (step: { readonly commands: ReadonlyArray<Command.Command<unknown, unknown>> }) =>
    step.commands.map(command => (command._tag === 'Interrupt' ? `Interrupt ${command.name}` : command.name))
  const pageReads = (step: { readonly commands: ReadonlyArray<Command.Command<unknown, unknown>> }) =>
    step.commands
      .map(command => (command._tag === 'Interrupt' ? `Interrupt ${command.name}` : command.name))
      .filter(name => name.includes('Load') || name.includes('Watch'))
  const asks = (step: { readonly commands: ReadonlyArray<Command.Command<unknown, unknown>> }) =>
    step.commands.filter(command => command._tag !== 'Interrupt' && command.name === 'FindMessages')

  it('asks the server without reading earlier pages, and a new key, scope or close interrupts the running question', () => {
    const opened = send(long, { _tag: 'FindOpened' })
    assert.deepStrictEqual(pageReads(opened), [], 'opening the bar reads no earlier page')
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'watcher' })
    assert.deepStrictEqual(pageReads(typed), [], 'typing reads no earlier page either')
    assert.deepStrictEqual(names(typed), ['FindMessages'], 'one command asks the server, for the message texts')
    assert.deepInclude(argsOf(asks(typed)[0]), { threadId: 't1', opened: long.opened, query: 'watcher', kinds: ['user', 'agent'], part: 'messages' })
    assert.isUndefined(argsField(asks(typed)[0])?.before, 'the first question reads no older slice')

    const retyped = send(typed.model, { _tag: 'FindTyped', value: 'watchers' })
    assert.deepStrictEqual(names(retyped), ['Interrupt FindMessages', 'FindMessages'], 'a new letter stops the old question first')
    const scoped = send(retyped.model, { _tag: 'FindScoped', kind: 'tools' })
    assert.deepStrictEqual(
      names(scoped),
      ['Interrupt FindMessages', 'FindMessages', 'FindMessages'],
      'a new scope interrupts and asks messages and tools separately',
    )
    assert.deepStrictEqual(
      asks(scoped).map(command => argsField(command)?.part),
      ['messages', 'tools'],
    )
    assert.deepInclude(argsOf(asks(scoped)[1]), { kinds: ['user', 'agent', 'tools'], part: 'tools' })
    const closed = send(scoped.model, { _tag: 'FindClosed' })
    assert.deepStrictEqual(names(closed), ['Interrupt FindMessages'], 'closing stops the remaining slices')
    assert.isFalse(closed.model.find.open)
    assert.isFalse(closed.model.find.loading)

    const emptied = send(typed.model, { _tag: 'FindTyped', value: '  ' })
    assert.deepStrictEqual(asks(emptied), [], 'an empty query asks the server nothing')
    assert.deepStrictEqual(names(emptied), ['Interrupt FindMessages'])
    assert.isFalse(emptied.model.find.loading)
    assert.deepStrictEqual(emptied.model.find.matches, [])

    const otherThread = send(retyped.model, {
      _tag: 'FoundMessages',
      threadId: 't2',
      opened: retyped.model.opened,
      query: 'watchers',
      kinds: ['user', 'agent'],
      part: 'messages',
      found: [{ id: 'm1', seq: 1, callId: '', count: 1 }],
      newest: 1,
      searchedTo: null,
      toolsHidden: false,
    })
    assert.deepStrictEqual(otherThread.model.find.matches, retyped.model.find.matches, 'an answer for another thread is dropped')
    const oldQuery = foundOn(retyped.model, { part: 'messages', query: 'watcher', found: [{ id: 'm1', seq: 1, callId: '', count: 1 }] })
    assert.deepStrictEqual(oldQuery.model.find.matches, retyped.model.find.matches, 'an answer to the previous query is dropped')
  })

  it('shows the loaded matches at once, then the server’s list is the truth, expanded and keeping the current match by its key', () => {
    const typed = send(send(three, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    assert.deepStrictEqual(
      typed.model.find.matches.map(match => match.messageId),
      ['m1', 'm3'],
      'the loaded messages answer at once, before any server answer',
    )
    assert.strictEqual(typed.model.find.index, 1, 'the newest match, where the reader is')
    assert.isTrue(typed.model.find.loading)
    const fresh = { ...typed.model, messages: [wrote(1, [{ _tag: 'Text', text: 'The watcher misses a read.' }])] }
    const answered = foundOn(fresh, {
      part: 'messages',
      found: [
        { id: 'm3', seq: 3, callId: '', count: 2 },
        { id: 'm1', seq: 1, callId: '', count: 1 },
      ],
      newest: 3,
      searchedTo: null,
    })
    assert.deepStrictEqual(
      answered.model.find.matches.map(match => `${match.messageId}:${String(match.occurrence)}`),
      ['m1:0', 'm3:0', 'm3:1'],
      'a count is expanded into its occurrences, oldest first',
    )
    assert.strictEqual(answered.model.find.index, 1, 'the current match keeps its place by key')
    assert.deepStrictEqual(answered.commands, [])

    const shifted = send(answered.model, {
      _tag: 'FoundMessages',
      threadId: 't1',
      opened: answered.model.opened,
      query: 'watcher',
      kinds: [...answered.model.find.kinds],
      part: 'messages',
      before: 3,
      found: [{ id: 'm2', seq: 2, callId: '', count: 1 }],
      newest: 3,
      searchedTo: null,
      toolsHidden: false,
    })
    assert.strictEqual(shifted.model.find.matches[shifted.model.find.index]?.messageId, 'm3', 'an older slice leaves the current match current')
    assert.strictEqual(FindInThread.label({ index: shifted.model.find.index, count: shifted.model.find.matches.length, truncated: false }), '2 of 4')
  })

  it('opens the folded message a match sits in, so the marked word is not behind Show all', () => {
    const text = `${'a line\n'.repeat(30)}the watcher at the end`
    // Within the twelve-character fold: a single-line person's message longer than that may wrap, so the find opens it (423dcf07).
    const folded = { ...three, messages: [wrote(1, [{ _tag: 'Text', text }]), wrote(2, [{ _tag: 'Text', text: 'a watcher' }])] }
    const typed = send(send(folded, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    assert.deepStrictEqual(typed.model.expanded, [], 'a short message has nothing to open')
    const older = send(typed.model, { _tag: 'FindStepped', direction: 'older' })
    assert.deepStrictEqual(older.model.expanded, ['lines:m1'])
  })

  it('never adds local tool matches to the server’s, whose count of a tool call wins', () => {
    const cut = {
      ...three,
      messages: [
        wrote(1, [{ _tag: 'Text', text: 'The watcher misses a read.' }]),
        wrote(2, [{ _tag: 'ToolCall', callId: 'c1', tool: 'fs.read', input: { path: 'watcher watcher.ts' } }]),
        wrote(3, [{ _tag: 'Text', text: 'The watcher now retries.' }]),
      ],
    }
    const typed = send(send(cut, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    const toggled = send(typed.model, { _tag: 'FindScoped', kind: 'tools' })
    assert.deepStrictEqual(toggled.model.find.kinds, ['user', 'agent', 'tools'])
    assert.strictEqual(toggled.model.find.matches.filter(match => match.callId !== '').length, 2, 'the loaded tool call holds two before the server answers')
    const answered = foundOn(toggled.model, {
      part: 'tools',
      kinds: ['user', 'agent', 'tools'],
      found: [{ id: 'm2', seq: 2, callId: 'c1', count: 1 }],
      newest: 3,
      searchedTo: null,
    })
    assert.deepStrictEqual(
      answered.model.find.matches.filter(match => match.callId !== '').map(match => `${match.messageId}:${match.callId}:${String(match.occurrence)}`),
      ['m2:c1:0'],
      'the server’s one occurrence is the only tool match, never the page’s two',
    )
  })

  it('goes on by itself for messages, stops on a new letter, and says No results only after the last slice', () => {
    const opened = send(long, { _tag: 'FindOpened' })
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'watcher' })
    const first = foundOn(typed.model, { part: 'messages', newest: 180, searchedTo: 170, found: [{ id: 'm180', seq: 180, callId: '', count: 1 }] })
    assert.isTrue(first.model.find.loading, 'more older slices are on their way')
    assert.deepStrictEqual(
      asks(first).map(command => argsField(command)?.before),
      [170],
      'the next slice asks from searchedTo',
    )
    const second = foundOn(first.model, { part: 'messages', before: 170, newest: 180, searchedTo: null, found: [] })
    assert.isFalse(second.model.find.loading)
    assert.deepStrictEqual(asks(second), [], 'the last slice asks nothing more')
    assert.strictEqual(second.model.find.matches.length, 1, 'a slice with no match keeps the count so far')
    assert.deepInclude(argsOf(asks(first)[0]), { query: 'watcher', kinds: ['user', 'agent'], part: 'messages', before: 170 })

    const retyped = send(first.model, { _tag: 'FindTyped', value: 'watchers' })
    assert.deepStrictEqual(names(retyped), ['Interrupt FindMessages', 'FindMessages'], 'a new letter stops the remaining slices')
    const late = send(retyped.model, {
      _tag: 'FoundMessages',
      threadId: 't1',
      opened: retyped.model.opened,
      query: 'watcher',
      kinds: ['user', 'agent'],
      part: 'messages',
      before: 170,
      found: [],
      newest: 180,
      searchedTo: 160,
      toolsHidden: false,
    })
    assert.deepStrictEqual(names(late), [], 'a late answer to the old question starts no further slice')
  })

  it('caps the count at 500+, says tools are hidden, and keeps the local matches when a request fails', () => {
    const typed = send(send(long, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    const many = foundOn(typed.model, {
      part: 'messages',
      newest: 180,
      searchedTo: 170,
      found: Array.from({ length: 10 }, (_, index) => ({ id: `m${String(171 + index)}`, seq: 171 + index, callId: '', count: 50 })),
    })
    assert.strictEqual(many.model.find.matches.length, 500, 'at most 500 occurrences are listed')
    assert.isTrue(many.model.find.truncated)
    assert.isFalse(many.model.find.loading, 'reaching the cap stops the slices')
    assert.deepStrictEqual(asks(many), [])
    assert.strictEqual(
      FindInThread.resultLabel({ query: 'watcher', index: 499, count: 500, truncated: true, more: false, searching: false, failed: false }),
      '1 of 500+',
    )

    const scoped = send(typed.model, { _tag: 'FindScoped', kind: 'tools' })
    const hidden = foundOn(scoped.model, { part: 'tools', kinds: ['user', 'agent', 'tools'], newest: 180, searchedTo: null, toolsHidden: true })
    assert.isTrue(hidden.model.find.toolsHidden, 'the bar can say tool calls are hidden')

    const failed = failedOn(typed.model, 'messages', 'offline')
    assert.strictEqual(failed.model.find.error, 'offline')
    assert.isFalse(failed.model.find.loading)
    assert.deepStrictEqual(failed.model.find.matches, typed.model.find.matches, 'the local matches stay')
    assert.strictEqual(failed.model.find.index, typed.model.find.index)
    assert.deepStrictEqual(failed.model.find.retry, { part: 'messages' })
    const retried = send(failed.model, { _tag: 'FindRetried' })
    assert.deepStrictEqual(names(retried), ['FindMessages'])
    assert.strictEqual(retried.model.find.error, '')
    assert.isTrue(retried.model.find.loading)
  })

  it('asks older tool calls only on a press, then steps to the newest match of that slice', () => {
    const opened = send(long, { _tag: 'FindOpened' })
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'watcher' })
    const scoped = send(typed.model, { _tag: 'FindScoped', kind: 'tools' })
    const messages = foundOn(scoped.model, { part: 'messages', kinds: ['user', 'agent', 'tools'], newest: 180, searchedTo: null, found: [] })
    const tools = foundOn(messages.model, {
      part: 'tools',
      kinds: ['user', 'agent', 'tools'],
      newest: 180,
      searchedTo: 120,
      found: [{ id: 'm150', seq: 150, callId: 'c9', count: 1 }],
    })
    assert.isFalse(tools.model.find.loading, 'tool calls wait for a press, never asking on their own')
    assert.deepStrictEqual(asks(tools), [])
    assert.strictEqual(tools.model.find.toolSlice?.searchedTo, 120)
    const oldest = send(tools.model, { _tag: 'FindStepped', direction: 'older' })
    assert.deepStrictEqual(
      asks(oldest).map(command => argsField(command)?.part),
      ['tools'],
    )
    assert.deepInclude(argsOf(asks(oldest)[0]), { kinds: ['user', 'agent', 'tools'], part: 'tools', before: 120 })
    assert.isTrue(oldest.model.find.toolStep)
    assert.isTrue(oldest.model.find.loading)
    const slice = foundOn(oldest.model, {
      part: 'tools',
      before: 120,
      kinds: ['user', 'agent', 'tools'],
      newest: 180,
      searchedTo: null,
      found: [
        { id: 'm90', seq: 90, callId: 'c3', count: 2 },
        { id: 'm60', seq: 60, callId: 'c2', count: 1 },
      ],
    })
    assert.strictEqual(slice.model.find.matches[slice.model.find.index]?.messageId, 'm90', 'steps to the newest match of the new slice')
    assert.strictEqual(slice.model.find.matches[slice.model.find.index]?.occurrence, 1, 'the newest occurrence of that message')
    assert.isFalse(slice.model.find.toolStep)
    assert.isFalse(slice.model.find.loading)
    const empty = foundOn(oldest.model, { part: 'tools', before: 120, kinds: ['user', 'agent', 'tools'], newest: 180, searchedTo: null, found: [] })
    assert.deepStrictEqual(asks(empty), [], 'a slice with no match says so and offers no automatic ask')
    assert.isFalse(empty.model.find.toolStep)
  })

  it('at 500 matches offers no older tool calls, asks nothing on a press, and wraps on the oldest', () => {
    const opened = send(long, { _tag: 'FindOpened' })
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'watcher' })
    const scoped = send(typed.model, { _tag: 'FindScoped', kind: 'tools' })
    const kinds = ['user', 'agent', 'tools'] as const
    const messages = foundOn(scoped.model, { part: 'messages', kinds: [...kinds], newest: 180, searchedTo: null, found: [] })
    const atLimit = foundOn(messages.model, {
      part: 'tools',
      kinds: [...kinds],
      newest: 180,
      searchedTo: 120,
      found: [{ id: 'm150', seq: 150, callId: 'c9', count: 500 }],
    })
    assert.strictEqual(atLimit.model.find.matches.length, 500)
    assert.strictEqual(atLimit.model.find.toolSlice?.searchedTo, 120)
    assert.strictEqual(atLimit.model.find.index, 499)
    assert.isFalse(atLimit.model.find.loading)
    const pressed = send(atLimit.model, { _tag: 'FindMoreTools' })
    assert.deepStrictEqual(asks(pressed), [], 'the limit offers no older tool calls, and a press asks nothing')
    assert.strictEqual(pressed.model.find.matches.length, 500)
    assert.strictEqual(pressed.model.find.index, 499, 'the press leaves count and index')
    const oldest = { ...atLimit.model, find: { ...atLimit.model.find, index: 0 } }
    const wrapped = send(oldest, { _tag: 'FindStepped', direction: 'older' })
    assert.deepStrictEqual(asks(wrapped), [], 'Enter on the oldest asks no older slice at the limit')
    assert.strictEqual(wrapped.model.find.matches.length, 500)
    assert.strictEqual(wrapped.model.find.index, 499, 'it wraps to the newest match')
    assert.strictEqual(
      FindInThread.resultLabel({
        query: 'watcher',
        index: wrapped.model.find.index,
        count: wrapped.model.find.matches.length,
        truncated: wrapped.model.find.truncated,
        more: false,
        searching: false,
        failed: false,
      }),
      '1 of 500+',
    )
  })

  it('lands a tool step on the newest match of an older slice and keeps a target the limit cut off', () => {
    const opened = send(long, { _tag: 'FindOpened' })
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'watcher' })
    const scoped = send(typed.model, { _tag: 'FindScoped', kind: 'tools' })
    const kinds = ['user', 'agent', 'tools'] as const
    const messages = foundOn(scoped.model, { part: 'messages', kinds: [...kinds], newest: 180, searchedTo: null, found: [] })
    const listed = foundOn(messages.model, {
      part: 'tools',
      kinds: [...kinds],
      newest: 180,
      searchedTo: 120,
      found: [{ id: 'm150', seq: 150, callId: 'c9', count: 499 }],
    })
    const oldest = { ...listed.model, find: { ...listed.model.find, index: 0 } }
    const asked = send(oldest, { _tag: 'FindStepped', direction: 'older' })
    assert.lengthOf(asks(asked), 1)
    assert.deepInclude(argsOf(asks(asked)[0]), { part: 'tools', before: 120 })
    const slice = foundOn(asked.model, {
      part: 'tools',
      before: 120,
      kinds: [...kinds],
      newest: 180,
      searchedTo: null,
      found: Array.from({ length: 30 }, (_, index) => ({
        id: `m${String(index + 1)}`,
        seq: index + 1,
        callId: `c${String(index + 1)}`,
        count: 1,
      })),
    })
    assert.strictEqual(slice.model.find.matches.length, 500, '500 matches are listed')
    assert.isAtLeast(slice.model.find.index, 0)
    const current = slice.model.find.matches[slice.model.find.index]
    assert.strictEqual(current?.messageId, 'm30', 'the step lands on the newest match of the older slice')
    assert.strictEqual(current?.callId, 'c30')
    const cutOff = { messageId: 'm150', seq: 150, callId: 'c9', occurrence: 600 }
    assert.strictEqual(
      FindInThread.keepIndex({ matches: slice.model.find.matches, anchor: cutOff, readerSeq: 180 }),
      499,
      'a current match the list lacks stays on the newest match at or before its seq',
    )
    assert.strictEqual(FindInThread.keepIndex({ matches: [], anchor: cutOff, readerSeq: 180 }), -1)
  })

  it('lands on the newest match, Enter walks older, Shift+Enter newer, and wraps at both ends', () => {
    const typed = send(send(three, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    assert.strictEqual(typed.model.find.index, 1)
    assert.strictEqual(typed.model.find.jumps, 1, 'the jump bumps the reveal key once')
    assert.isFalse(
      typed.commands.some(command => command.name === 'RevealMessage'),
      'the marks bring the word into view, not a row reveal',
    )
    const older = send(typed.model, { _tag: 'FindStepped', direction: 'older' })
    assert.strictEqual(older.model.find.index, 0, 'Enter walks older')
    assert.strictEqual(older.model.find.jumps, typed.model.find.jumps + 1)
    const wrapped = send(older.model, { _tag: 'FindStepped', direction: 'older' })
    assert.strictEqual(wrapped.model.find.index, 1, 'and wraps at the oldest')
    const newer = send(wrapped.model, { _tag: 'FindStepped', direction: 'newer' })
    assert.strictEqual(newer.model.find.index, 0, 'Shift+Enter walks newer, wrapping at the newest')
    assert.strictEqual(newer.model.find.jumps, wrapped.model.find.jumps + 1, 'each jump bumps the reveal key again')
  })

  it('leaves tool calls out until the toggle, then opens the call’s row on its match', () => {
    const typed = send(send(three, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher.ts' })
    assert.deepStrictEqual(typed.model.find.matches, [], 'the call’s input is not searched by default')
    const toggled = send(typed.model, { _tag: 'FindScoped', kind: 'tools' })
    assert.deepStrictEqual(toggled.model.find.kinds, ['user', 'agent', 'tools'])
    assert.deepStrictEqual(
      toggled.model.find.matches.map(match => `${match.messageId}:${match.callId}`),
      ['m2:c1'],
    )
    assert.ok(names(toggled).includes('RevealCall'), 'the match’s row opens and is washed')
    assert.isTrue(toggled.model.expanded.includes('c1'))
  })

  it('loads around a match outside the window once, for a message and for a tool call', () => {
    const opened = send(long, { _tag: 'FindOpened' })
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'old needle' })
    assert.deepStrictEqual(pageReads(typed), [], 'the query itself reads no page')
    const messageAnswer = foundOn(typed.model, {
      part: 'messages',
      query: 'old needle',
      newest: 180,
      searchedTo: null,
      found: [{ id: 'm10', seq: 10, callId: '', count: 1 }],
    })
    assert.strictEqual(messageAnswer.commands.filter(command => command.name === 'LoadAround').length, 1, 'one LoadAround for the jump')
    assert.deepInclude(argsOf(messageAnswer.commands.find(command => command.name === 'LoadAround')), {
      threadId: 't1',
      opened: long.opened,
      messageId: 'm10',
      seq: 0,
      tries: 1,
    })
    assert.strictEqual(messageAnswer.commands.filter(command => command.name === 'LoadEarlier').length, 0)

    const toolTyped = send(send(long, { _tag: 'FindOpened' }).model, { _tag: 'FindScoped', kind: 'tools' })
    const toolQuery = send(toolTyped.model, { _tag: 'FindTyped', value: 'callneedle' })
    const toolAnswer = foundOn(toolQuery.model, {
      part: 'tools',
      query: 'callneedle',
      newest: 180,
      searchedTo: null,
      found: [{ id: 'm10', seq: 10, callId: 'c1', count: 1 }],
    })
    assert.strictEqual(toolAnswer.commands.filter(command => command.name === 'LoadAround').length, 1, 'the tool match loads around its message first')
    assert.isFalse(toolAnswer.model.expanded.includes('c1'), 'its row opens only once the page holds it')
    const around = send(toolAnswer.model, {
      _tag: 'ReceivedAround',
      threadId: 't1',
      opened: long.opened,
      messageId: 'm10',
      seq: 0,
      messages: [wrote(10, [{ _tag: 'ToolCall', callId: 'c1', tool: 'fs.read', input: { path: 'callneedle.ts' } }])],
      next: null,
    })
    assert.ok(names(around).includes('RevealCall'), 'once the message is loaded, its tool row opens')
    assert.isTrue(around.model.expanded.includes('c1'))
  })

  it('closes on Escape, keeps the query for the next open, and a new open searches it again', () => {
    const typed = send(send(three, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    const closed = send(typed.model, { _tag: 'FindClosed' })
    assert.isFalse(closed.model.find.open)
    assert.strictEqual(closed.model.find.query, 'watcher', 'the bar keeps its text, as a browser’s find does')
    const reopened = send(closed.model, { _tag: 'FindOpened' })
    assert.isTrue(reopened.model.find.open)
    assert.strictEqual(reopened.model.find.opens, typed.model.find.opens + 1, 'the field focuses again')
    assert.strictEqual(reopened.model.find.index, 1, 'and lands on the newest match again')
  })

  it('closes on a current match in place, and with no match puts the reader back where they were', () => {
    const place = { top: -120, messageId: 'm2', offset: 16 }
    const opened = send(three, { _tag: 'FindOpened', place })
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'watcher' })
    assert.isTrue(typed.model.find.moved)
    const stayed = send({ ...typed.model, following: false }, { _tag: 'FindClosed' })
    assert.deepStrictEqual(names(stayed), ['Interrupt FindMessages'], 'closing on a match only stops the search')
    assert.isFalse(stayed.model.following, 'following is not switched on')
    assert.deepStrictEqual(stayed.model.messages, typed.model.messages, 'the window stays around the match')
    assert.deepStrictEqual(stayed.model.find.matches, [])
    assert.isFalse(stayed.model.find.open)

    const far = { ...typed.model, later: 150, following: false }
    const stayedFar = send(far, { _tag: 'FindClosed' })
    assert.strictEqual(stayedFar.model.later, 150, 'the way to the newest message stays offered')
    assert.isFalse(names(stayedFar).includes('LoadTail'))
    assert.isFalse(names(stayedFar).includes('RestoreFindPlace'))
    assert.isFalse(stayedFar.model.following)

    const emptied = send(typed.model, { _tag: 'FindTyped', value: '' })
    const closed = send(emptied.model, { _tag: 'FindClosed' })
    assert.deepStrictEqual(
      argsOf(closed.commands.find(command => command.name === 'RestoreFindPlace')),
      { root: 'thread-scroll', place },
      'no current match: back to the saved message and its offset',
    )
    assert.isNull(closed.model.find.restoreAfter)

    const missed = send(typed.model, { _tag: 'FindTyped', value: 'nowhere' })
    assert.strictEqual(missed.model.find.matches.length, 0)
    const closedMiss = send(missed.model, { _tag: 'FindClosed' })
    assert.deepStrictEqual(
      argsOf(closedMiss.commands.find(command => command.name === 'RestoreFindPlace')),
      { root: 'thread-scroll', place },
      'a query without a match after a move also puts them back',
    )

    const atNewest = send(send(three, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    const back = send(send(atNewest.model, { _tag: 'FindTyped', value: '' }).model, { _tag: 'FindClosed' })
    assert.deepStrictEqual(argsOf(back.commands.find(command => command.name === 'RestoreFindPlace')), { root: 'thread-scroll', place: null })
    assert.isTrue(back.model.following, 'a reader who was at the newest message follows again')

    const away = { ...atNewest.model, later: 150 }
    const home = send(send(away, { _tag: 'FindTyped', value: '' }).model, { _tag: 'FindClosed' })
    assert.ok(names(home).includes('LoadTail'), 'the newest page is read again when the window had moved away')

    const unloadedPlace = { top: -200, messageId: 'm99', offset: 8 }
    const awayPlace = send(send(three, { _tag: 'FindOpened', place: unloadedPlace }).model, { _tag: 'FindTyped', value: 'watcher' })
    const closedAway = send(send(awayPlace.model, { _tag: 'FindTyped', value: '' }).model, { _tag: 'FindClosed' })
    assert.isTrue(closedAway.model.seek?.restore === true, 'the saved message is loaded without a reveal')
    assert.deepInclude(closedAway.model.find.restoreAfter, unloadedPlace)
    assert.strictEqual(closedAway.commands.filter(command => command.name === 'LoadAround').length, 1)
    const landed = send(closedAway.model, {
      _tag: 'ReceivedAround',
      threadId: 't1',
      opened: three.opened,
      messageId: 'm99',
      seq: 0,
      messages: [wrote(99, [{ _tag: 'Text', text: 'here' }])],
      next: null,
    })
    assert.ok(names(landed).includes('RestoreFindPlace'), 'once its row is loaded, the saved place is put back')
    assert.isNull(landed.model.find.restoreAfter)

    const notMoved = send(send(three, { _tag: 'FindOpened', place }).model, { _tag: 'FindClosed' })
    assert.deepStrictEqual(names(notMoved), ['Interrupt FindMessages'], 'not moved: nothing moves')

    const wide = {
      ...long,
      messages: Array.from({ length: 250 }, (_, index) => wrote(index + 1, [{ _tag: 'Text', text: `#${String(index + 1)}` }])),
      earlier: 251,
    }
    const wideOpen = send(wide, { _tag: 'FindOpened' })
    const joined = send(wideOpen.model, { _tag: 'ReceivedEarlier', threadId: 't1', opened: wide.opened, cursor: 251, messages: page(1, 2), next: null })
    assert.ok(names(joined).includes('MeasureWindow'), 'trimming is allowed while the bar is open')
  })

  it('closes while the page around a match loads, lands on the match, and the bar stays closed', () => {
    const opened = send(long, { _tag: 'FindOpened' })
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'old needle' })
    const answer = foundOn(typed.model, {
      part: 'messages',
      query: 'old needle',
      newest: 180,
      searchedTo: null,
      found: [{ id: 'm10', seq: 10, callId: '', count: 1 }],
    })
    assert.strictEqual(answer.model.seek?.messageId, 'm10')
    assert.strictEqual(answer.commands.filter(command => command.name === 'LoadAround').length, 1)
    const closed = send(answer.model, { _tag: 'FindClosed' })
    assert.isFalse(closed.model.find.open)
    assert.strictEqual(closed.model.seek?.messageId, 'm10', 'the load goes on')
    assert.deepStrictEqual(names(closed), ['Interrupt FindMessages'])
    assert.isNull(closed.model.find.restoreAfter)
    const landed = send(closed.model, {
      _tag: 'ReceivedAround',
      threadId: 't1',
      opened: long.opened,
      messageId: 'm10',
      seq: 0,
      messages: [wrote(10, [{ _tag: 'Text', text: 'The old needle.' }])],
      next: null,
    })
    assert.isFalse(landed.model.find.open, 'the bar stays closed')
    assert.isNull(landed.model.seek)
    assert.ok(names(landed).includes('RevealMessage'), 'the loaded page lands on the match')
    assert.ok(landed.model.messages.some(item => item.id === 'm10'))
    assert.isFalse(names(landed).includes('RestoreFindPlace'))
  })

  it('lets bounded trim let go of the pages the search loaded once the bar closes on a match', () => {
    const wide = {
      ...long,
      messages: Array.from({ length: 250 }, (_, index) =>
        wrote(index + 1, [{ _tag: 'Text', text: index === 0 ? 'The watcher starts here.' : `#${String(index + 1)}` }]),
      ),
      earlier: 251,
      latest: 250,
    }
    const opened = send(wide, { _tag: 'FindOpened', place: { top: -40, messageId: 'm1', offset: 4 } })
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'watcher' })
    assert.ok(typed.model.find.matches[typed.model.find.index] !== undefined)
    const closed = send(typed.model, { _tag: 'FindClosed' })
    assert.deepStrictEqual(names(closed), ['Interrupt FindMessages', 'MeasureWindow'], 'trimming runs with the bar closed and a match current')
    const cut = send(closed.model, {
      _tag: 'MeasuredWindow',
      threadId: 't1',
      opened: wide.opened,
      from: 'm60',
      until: null,
    })
    assert.ok(cut.model.messages.length < 250, 'the pages far from the reader are let go')
  })

  it('the shortcut over an open bar takes the field again and keeps the match and the place to go back to', () => {
    const place = { top: -900, messageId: 'm2', offset: 12 }
    const typed = send(send(three, { _tag: 'FindOpened', place }).model, { _tag: 'FindTyped', value: 'watcher' })
    const older = send(typed.model, { _tag: 'FindStepped', direction: 'older' })
    const again = send(older.model, { _tag: 'FindOpened', place: { top: -50, messageId: 'm1', offset: 0 } })
    assert.deepStrictEqual(names(again), [], 'nothing is asked or moved')
    assert.strictEqual(again.model.find.opens, older.model.find.opens + 1)
    assert.strictEqual(again.model.find.index, older.model.find.index)
    assert.deepStrictEqual(again.model.find.returnPlace, place)
    assert.isTrue(again.model.find.moved)
  })

  it('asks once, not for ever, about a seq the server does not know of yet', () => {
    const ahead = { ...three, latest: 9 }
    const scoped = send(send(send(ahead, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' }).model, { _tag: 'FindScoped', kind: 'tools' })
    const kinds = ['user', 'agent', 'tools'] as const
    const first = foundOn(scoped.model, { part: 'tools', kinds: [...kinds], newest: 3, searchedTo: null })
    assert.deepStrictEqual(
      asks(first).map(command => argsField(command)?.after),
      [3],
    )
    const same = foundOn(first.model, { part: 'tools', kinds: [...kinds], after: 3, newest: 3, searchedTo: null })
    assert.deepStrictEqual(asks(same), [])
  })

  it('counts a message that arrives while the bar is open, without moving the reader', () => {
    const typed = send(send(three, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    const answered = foundOn(typed.model, {
      part: 'messages',
      newest: 3,
      searchedTo: null,
      found: [
        { id: 'm3', seq: 3, callId: '', count: 1 },
        { id: 'm1', seq: 1, callId: '', count: 1 },
      ],
    })
    const before = answered.model.find.index
    const atNewest = send(answered.model, {
      _tag: 'ReceivedMessages',
      event: { _tag: 'Delta', message: wrote(4, [{ _tag: 'Text', text: 'A new watcher.' }]), cursor: 4 },
    })
    assert.strictEqual(atNewest.model.find.matches.length, 3, 'the loaded message is counted at once')
    assert.strictEqual(atNewest.model.find.matches[atNewest.model.find.index]?.messageId, 'm3', 'the reader stays on their match')
    assert.isFalse(
      names(atNewest).some(name => name === 'FindMessages' || name === 'RevealMessage'),
      'no server ask and no jump',
    )
    assert.ok(before >= 0)

    const away = { ...answered.model, later: 2 }
    const asked = send(away, {
      _tag: 'ReceivedMessages',
      event: { _tag: 'Delta', message: wrote(4, [{ _tag: 'Text', text: 'A new watcher.' }]), cursor: 4 },
    })
    const afterAsk = asks(asked).find(command => argsField(command)?.after !== undefined)
    assert.ok(afterAsk !== undefined, 'a window that stops before the newest asks after the newest it searched')
    assert.deepInclude(argsOf(afterAsk), { part: 'messages', after: 3 })
    const later = foundOn(asked.model, { part: 'messages', after: 3, newest: 4, found: [{ id: 'm4', seq: 4, callId: '', count: 1 }] })
    assert.strictEqual(later.model.find.matches.length, 3, 'the new answer is counted once')
    assert.strictEqual(later.model.find.matches[later.model.find.index]?.messageId, 'm3', 'the reader is not moved by an arrival')
  })

  it('keeps its match while an older page lands, and finds a message that page brought in', () => {
    const older = {
      ...three,
      messages: [wrote(41, [{ _tag: 'Text', text: 'The watcher was added here.' }])],
      earlier: 41,
    }
    const opened = send(older, { _tag: 'FindOpened' })
    const typed = send(opened.model, { _tag: 'FindTyped', value: 'watcher' })
    assert.strictEqual(typed.model.find.matches.length, 1, 'only the loaded message holds it yet')
    const landed = send(typed.model, {
      _tag: 'ReceivedEarlier',
      threadId: 't1',
      opened: older.opened,
      cursor: 41,
      messages: [wrote(1, [{ _tag: 'Text', text: 'A watcher, from the start.' }])],
      next: null,
    })
    assert.deepStrictEqual(
      landed.model.find.matches.map(match => match.messageId),
      ['m1', 'm41'],
    )
    assert.strictEqual(landed.model.find.matches[landed.model.find.index]?.messageId, 'm41', 'the bar stays on its match')
  })

  it('searches a replay over the messages it holds and a side chat over its own part, and keeps two threads’ searches apart', () => {
    const replay = { ...three, replay: true }
    const replayTyped = send(send(replay, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    assert.deepStrictEqual(asks(replayTyped), [], 'a replay asks no server')
    assert.deepStrictEqual(
      replayTyped.model.find.matches.map(match => match.messageId),
      ['m1', 'm3'],
    )
    assert.isFalse(replayTyped.model.find.loading)

    const side = {
      ...three,
      after: 1,
      messages: [wrote(1, [{ _tag: 'Text', text: 'The watcher fails.' }]), wrote(2, [{ _tag: 'Text', text: 'Own watcher.' }])],
    }
    const sideTyped = send(send(side, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    assert.lengthOf(asks(sideTyped), 1, 'a side chat asks the server too: its own older messages may not be loaded')
    assert.deepStrictEqual(
      sideTyped.model.find.matches.map(match => match.messageId),
      ['m2'],
      'it searches from after',
    )

    const sideFound = foundOn(sideTyped.model, {
      part: 'messages',
      newest: 9,
      searchedTo: 2,
      found: [
        { id: 'm2', seq: 2, callId: '', count: 1 },
        { id: 'm1', seq: 1, callId: '', count: 1 },
      ],
    })
    assert.deepStrictEqual(
      sideFound.model.find.matches.map(match => match.messageId),
      ['m2'],
      'a match in the part it only shares is not its own',
    )
    assert.deepStrictEqual(asks(sideFound), [], 'nothing older than its own first message is asked for')

    const left = send(send(three, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'watcher' })
    const right = send(send({ ...three, threadId: 't2' }, { _tag: 'FindOpened' }).model, { _tag: 'FindTyped', value: 'retries' })
    assert.strictEqual(left.model.find.query, 'watcher')
    assert.strictEqual(right.model.find.query, 'retries')
    assert.strictEqual(left.model.find.matches.length, 2)
    assert.strictEqual(right.model.find.matches.length, 1)
  })
})

// Owner 2026-12-11: the gallery's strip showed broken pictures: a sent picture's address carries a read handle that
// expires after five minutes, and the page kept the address for as long as the thread was open.
describe('a picture whose address broke', () => {
  const uri = 'artifact:sha256:ab'
  const expired = 'http://127.0.0.1:7340/artifacts/sha256%3Aab?token=1000.sig'
  const withPicture = { ...threadViewInitial('t1', 'Fix login'), thumbs: { [uri]: expired }, full: { [uri]: expired } }

  it('forgets the address it is drawn from and asks for a fresh read, once', () => {
    const broke = send(withPicture, ThreadViewMessage.BrokeImage({ uri, src: expired }))
    assert.strictEqual(broke.model.thumbs[uri], '')
    assert.isUndefined(broke.model.full[uri])
    assert.deepStrictEqual(argsOf(broke.commands[0]), { uri, src: expired, threadId: 't1' })
    // The same broken address reported again (the strip and the bubble both drew it) issues nothing more.
    assert.lengthOf(send(broke.model, ThreadViewMessage.BrokeImage({ uri, src: expired })).commands, 0)
  })

  it('ignores the error of an address it no longer draws', () => {
    const fresh = { ...withPicture, thumbs: { [uri]: 'http://127.0.0.1:7340/artifacts/sha256%3Aab?token=9999999999999.sig' } }
    assert.lengthOf(send({ ...fresh, full: {} }, ThreadViewMessage.BrokeImage({ uri, src: expired })).commands, 0)
  })
})

it('a refused device save leaves the draft and its attachment sendable', () => {
  const file = { name: 'a.txt', dataUrl: 'data:text/plain;base64,YQ==', mediaType: 'text/plain', size: 1 }
  const model = { ...threadViewInitial('device-test', 'Files'), turnKnown: true, draft: 'Read this', pending: [file] }
  const notice = 'Device storage is full. You can still send now.'
  const refused = send(model, ThreadViewMessage.DeviceDraft({ key: 'device-test', id: '', pending: [], notice })).model
  assert.strictEqual(refused.notice, notice)
  assert.deepStrictEqual(refused.pending, [file])
  const sent = send(refused, { _tag: 'Submitted' })
  assert.strictEqual(sent.model.draft, '')
  assert.isAbove(sent.commands.length, 0)
})
