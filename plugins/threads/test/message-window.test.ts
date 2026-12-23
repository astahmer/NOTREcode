import type { Command } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import type { Message as ThreadMessage } from '@notrecode/threads/contracts'
import { timelinePage } from '@notrecode/threads/timeline'
import { openThread, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { MessageWindow, windowLimit } from '../src/ui/message-window.ts'

/**
 * The budget of a thread tab (`verification/bench/tab-memory`): however far a reader scrolls, the tab holds at most
 * `windowLimit` messages plus the page being read. A reader walks a whole day of agent work up and back, page by page,
 * against the thread's own seqs; what the pane shows is a range of messages, as the browser measures it.
 */

const argsOf = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined || command._tag === 'Interrupt' ? undefined : command.args)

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

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => message(from + index))
const seqs = (model: ThreadViewModel) => model.messages.map(item => item.seq)
const names = (commands: ReadonlyArray<Command.Command<unknown, unknown>>) => commands.map(command => command.name)
const delta = (seq: number) => ThreadViewMessage.ReceivedMessages({ event: { _tag: 'Delta', message: message(seq), cursor: seq } })

/** Rows a pane keeps around the reader: the pane and the kept screens on both sides, at four messages a screen. */
const reach = 18

/** A reader of a thread holding `total` messages: every read is answered from it, every measure from where they are. */
class Reader {
  model: ThreadViewModel
  at: number
  most = 0
  total: number
  constructor(total: number) {
    this.total = total
    this.at = total
    this.model = openThread(ThreadViewPart.init().model, 't1', 't1', undefined)
    this.send(
      ThreadViewMessage.ReceivedMessages({
        event: { _tag: 'Snapshot', thread: 't1', messages: range(total - timelinePage + 1, total), cursor: total, earlier: total - timelinePage + 1 },
      }),
    )
  }

  /** Sends one message and answers every read it starts, as the server and the pane would. */
  readonly send = (sent: ThreadViewMessage) => {
    const waiting = [sent]
    const run: Array<string> = []
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
      const step = ThreadViewPart.update(this.model, next)
      this.model = step.model
      this.most = Math.max(this.most, step.model.messages.length)
      const held = seqs(step.model)
      assert.deepStrictEqual(
        held,
        range(held[0] ?? 1, held.at(-1) ?? 0).map(item => item.seq),
        'no hole and no message twice',
      )
      for (const command of step.commands) {
        run.push(command.name)
        const answer = this.answer(command)
        if (answer !== undefined) waiting.push(answer)
      }
    }
    return run
  }

  private readonly answer = (command: Command.Command<unknown, unknown>): ThreadViewMessage | undefined => {
    const { opened } = this.model
    // SAFETY: every command this reader answers by a cursor declares it as a number; one without it reads 0.
    const { cursor = 0 } = (argsOf(command) ?? {}) as { readonly cursor?: number }
    if (command.name === 'LoadEarlier') {
      const from = Math.max(1, cursor - timelinePage)
      return ThreadViewMessage.ReceivedEarlier({ threadId: 't1', opened, cursor, messages: range(from, cursor - 1), next: from > 1 ? from : null })
    }
    if (command.name === 'LoadLater') {
      const to = Math.min(this.total, cursor + timelinePage)
      return ThreadViewMessage.ReceivedLater({ threadId: 't1', opened, cursor, messages: range(cursor + 1, to), next: to < this.total ? to : null })
    }
    if (command.name === 'LoadTail') {
      const from = Math.max(1, this.total - timelinePage + 1)
      return ThreadViewMessage.ReceivedTail({ threadId: 't1', opened, messages: range(from, this.total), next: from > 1 ? from : null })
    }
    if (command.name !== 'MeasureWindow') return undefined
    const held = seqs(this.model)
    const above = held.findLast(seq => seq < this.at - reach)
    const below = held.find(seq => seq > this.at + reach)
    return ThreadViewMessage.MeasuredWindow({
      threadId: 't1',
      opened,
      from: above === undefined ? null : `m${above}`,
      until: below === undefined ? null : `m${below}`,
    })
  }

  readonly toTop = () => {
    while (this.model.earlier !== null) {
      this.at = this.model.messages[0]?.seq ?? 1
      this.send(ThreadViewMessage.ShowedEarlier())
      assert.include(seqs(this.model), this.at, 'the row the reader is on stays')
    }
    this.at = 1
  }

  readonly toEnd = () => {
    while (this.model.later !== null) {
      this.at = this.model.later
      this.send(ThreadViewMessage.ShowedLater())
      assert.include(seqs(this.model), this.at, 'the row the reader is on stays')
    }
    this.at = this.total
    this.send(ThreadViewMessage.ReachedNewest())
  }
}

describe('the pages a thread tab holds', () => {
  it('stay bounded while a reader scrolls a whole day of work up and back, and end at one page and what the pane shows', () => {
    const reader = new Reader(6_000)
    reader.toTop()
    assert.strictEqual(reader.model.messages[0]?.seq, 1, 'every message is still reachable')
    assert.isAtMost(reader.most, windowLimit + timelinePage)
    assert.isAtMost(reader.model.messages.length, windowLimit)
    assert.isNotNull(reader.model.later, 'the newest pages were let go')

    reader.toEnd()
    assert.strictEqual(reader.model.messages.at(-1)?.seq, 6_000)
    assert.isAtMost(reader.most, windowLimit + timelinePage)
    assert.isAtMost(reader.model.messages.length, timelinePage + reach + 1)
    assert.strictEqual(reader.model.earlier, reader.model.messages[0]?.seq, 'the pages before are one read away')
  })

  it('stay bounded in a thread followed for hours without a scroll', () => {
    const reader = new Reader(200)
    for (let seq = 201; seq <= 2_000; seq++) {
      reader.total = seq
      reader.at = seq
      reader.send(delta(seq))
    }
    assert.strictEqual(reader.model.messages.at(-1)?.seq, 2_000)
    assert.isAtMost(reader.most, windowLimit + 1)
  })

  it('draw no message past a hole: one that arrives far below waits, and the way back down reaches it', () => {
    const reader = new Reader(1_000)
    reader.toTop()
    const held = seqs(reader.model)
    reader.total = 1_001
    reader.send(delta(1_001))
    assert.deepStrictEqual(seqs(reader.model), held)
    // A socket that redials snapshots the newest page: the reader stays where they are.
    reader.total = 1_002
    reader.send(ThreadViewMessage.ReceivedMessages({ event: { _tag: 'Snapshot', thread: 't1', messages: range(923, 1_002), cursor: 1_002, earlier: 923 } }))
    assert.deepStrictEqual(seqs(reader.model), held)
    reader.toEnd()
    assert.strictEqual(reader.model.messages.at(-1)?.seq, 1_002)
    assert.isNull(reader.model.later)
  })

  it('draw no live step past a hole, and a step stored meanwhile is not drawn twice at the end', () => {
    const reader = new Reader(1_000)
    const step = (runId: string, text: string) => {
      for (const event of [
        { _tag: 'StepStarted', threadId: 't1', runId, step: 1 },
        { _tag: 'TextDelta', threadId: 't1', runId, step: 1, delta: text },
      ] as const)
        reader.send(ThreadViewMessage.ReceivedAgentEvent({ event }))
    }
    const prose = () => ThreadViewPart.rows(reader.model).flatMap(item => (item._tag === 'Prose' ? [item.text] : []))
    step('r1', 'First reply')
    step('r2', 'Second reply')
    assert.deepStrictEqual(prose(), ['First reply', 'Second reply'])
    reader.toTop()
    assert.deepStrictEqual(prose(), [], 'the end of the thread is not on this window')
    const stored: ThreadMessage = {
      ...message(1_001),
      author: { id: 'agent:default', kind: 'agent', installation: null },
      parts: [
        { _tag: 'Text', text: 'First reply' },
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1 } },
      ],
    }
    reader.send(ThreadViewMessage.ReceivedMessages({ event: { _tag: 'Delta', message: stored, cursor: 1_001 } }))
    assert.deepStrictEqual(prose(), [])
    // The page read at the end holds plain messages: a first reply drawn there would be the live copy, left behind.
    reader.total = 1_001
    reader.toEnd()
    assert.deepStrictEqual(prose(), ['Second reply'])
  })

  it('keep the gap open when a message lands while the last page is read', () => {
    const reader = new Reader(1_000)
    reader.toTop()
    const model = { ...reader.model, messages: range(900, 950), later: 950, latest: 1_000 }
    const arrived = ThreadViewPart.update(model, delta(1_001)).model
    const closed = ThreadViewPart.update(
      arrived,
      ThreadViewMessage.ReceivedLater({ threadId: 't1', opened: model.opened, cursor: 950, messages: range(951, 1_000), next: null }),
    ).model
    assert.strictEqual(closed.later, 1_000, 'message 1001 is still to read')
  })

  it('go straight to the newest page from the back-to-newest button and after a send', () => {
    const reader = new Reader(1_000)
    reader.toTop()
    const top = reader.model
    assert.deepStrictEqual(names(ThreadViewPart.update(top, ThreadViewMessage.ReturnedToNewest()).commands), ['LoadTail'])
    const sent = ThreadViewPart.update({ ...top, draft: 'And the tests?' }, ThreadViewMessage.Submitted({}))
    assert.include(names(sent.commands), 'LoadTail', 'the message shows where it lands')
    assert.strictEqual(sent.model.ownSend?.after, 1_000, 'and is told apart from every message before it')
  })

  it('reach a linked message below the window, and one above it', () => {
    const reader = new Reader(1_000)
    reader.toTop()
    for (const target of [700, 5]) {
      const run = reader.send(ThreadViewMessage.RevealedMessage({ messageId: `m${target}`, root: 'thread-scroll' }))
      assert.include(seqs(reader.model), target)
      assert.include(run, 'RevealMessage')
      reader.at = target
    }
  })

  it('are all read while Find is open, and let go once it closes', () => {
    const reader = new Reader(1_000)
    reader.send(ThreadViewMessage.FindOpened({}))
    assert.lengthOf(reader.model.messages, 1_000, 'Find matches over the whole thread')
    reader.send(ThreadViewMessage.FindClosed())
    assert.isAtMost(reader.model.messages.length, windowLimit)
  })

  it('come back where they were left after another thread was shown', () => {
    const reader = new Reader(1_000)
    reader.toTop()
    const back = openThread(openThread(reader.model, 't2', 't2', undefined), 't1', 't1', undefined)
    assert.deepStrictEqual(seqs(back), seqs(reader.model))
    assert.strictEqual(back.later, reader.model.later)
    assert.strictEqual(back.since, 0, 'the watch reads one page, not every message after the window')
  })
})

describe('MessageWindow.cut', () => {
  const held = range(1, 300)
  it('keeps what lies between the edges, a page at least, and the same array when nothing goes', () => {
    const kept = (from: string | null, until: string | null) => {
      const messages = MessageWindow.cut(held, { from, until })
      return [messages[0]?.seq, messages.at(-1)?.seq]
    }
    assert.deepStrictEqual(kept('m101', 'm201'), [101, 200])
    assert.deepStrictEqual(kept('m290', null), [221, 300])
    assert.deepStrictEqual(kept(null, 'm10'), [1, 80])
    assert.strictEqual(MessageWindow.cut(held, { from: null, until: null }), held)
    assert.strictEqual(MessageWindow.cut(held, { from: 'gone', until: 'gone' }), held)
  })
})

/** A drawn row as the row lookup reads it: what it is, where it ends, the rows it holds. */
const drawn = (part: string, bottom: number, children: ReadonlyArray<Element> = []): Element =>
  // SAFETY: the lookup reads these three members of an element and nothing else.
  ({
    children,
    getAttribute: (name: string) => (name === 'data-part' ? part : null),
    getBoundingClientRect: () => ({ bottom }),
  }) as unknown as Element

describe('MessageWindow.rowAt', () => {
  const [first, second, inner] = [drawn('message', 60), drawn('message', 200), drawn('message', 320)]
  const column = drawn('column', 400, [drawn('divider', 20), first, drawn('divider', 80), second, drawn('fold-group', 400, [drawn('divider', 220), inner])])

  it('never answers a day divider, which moves up when an older page of its day lands', () => {
    assert.strictEqual(MessageWindow.rowAt(column, 10), first)
    assert.strictEqual(MessageWindow.rowAt(column, 70), second)
    assert.strictEqual(MessageWindow.rowAt(column, 210), inner, 'nor the one inside an open turn')
    assert.strictEqual(MessageWindow.firstRow(column), first)
  })
})
