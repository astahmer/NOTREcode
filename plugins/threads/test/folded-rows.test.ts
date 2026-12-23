import type { Command } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import type { Message, MessagePart } from '@notrecode/threads/contracts'
import { MessageLines } from '@notrecode/threads/timeline'
import { openThread, pendingCall, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/**
 * The page holds folded messages (`dropped` on a part) and reads the whole one when a person needs it: opened, copied,
 * searched, or waiting for their approval. `folded-page.test.ts` covers what the server leaves out.
 */

const message = (seq: number, parts: ReadonlyArray<MessagePart>): Message => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  author: { id: 'claude', kind: 'agent', installation: null },
  onBehalfOf: null,
  parts,
  at: seq,
  correlationId: `c${seq}`,
})
const cut = (dropped: number) => (dropped === 0 ? {} : { dropped })
const text = (value: string, dropped = 0): MessagePart => ({ _tag: 'Text', text: value, ...cut(dropped) })
const call = (callId: string, dropped = 0): MessagePart => ({ _tag: 'ToolCall', callId, tool: 'shell.run', input: { command: 'ls' }, ...cut(dropped) })
const result = (callId: string, output: string, dropped = 0): MessagePart => ({ _tag: 'ToolResult', callId, output, isError: false, ...cut(dropped) })

const holding = (messages: ReadonlyArray<Message>): ThreadViewModel => ({ ...openThread(ThreadViewPart.init().model, 't1', 'Fix login', undefined), messages })
const send = (model: ThreadViewModel, event: ThreadViewMessage) => ThreadViewPart.update(model, event)
const arrives = (model: ThreadViewModel, next: Message) =>
  send(model, ThreadViewMessage.ReceivedMessages({ event: { _tag: 'Delta', message: next, cursor: next.seq } }))
const answers = (model: ThreadViewModel, seq: number, messages: ReadonlyArray<Message>) =>
  send(model, ThreadViewMessage.ReceivedWhole({ threadId: 't1', opened: model.opened, seq, messages: [...messages] }))
const argsOf = (command: Command.Command<unknown, unknown>) => (command._tag === 'Interrupt' ? undefined : command.args)

/** The whole reads a step asks for: which message, how many, carrying what. */
const reads = (step: { readonly commands: ReadonlyArray<Command.Command<unknown, unknown>> }) =>
  step.commands
    .filter(command => command.name === 'LoadMessage')
    .map(argsOf)
    .map(args =>
      typeof args === 'object' && args !== null && 'seq' in args && 'count' in args && 'carries' in args ? [args.seq, args.count, args.carries] : [],
    )

const searching = (model: ThreadViewModel, query: string) =>
  send(send(model, ThreadViewMessage.FindOpened({})).model, ThreadViewMessage.FindTyped({ value: query }))

describe('a folded row that is opened', () => {
  it('reads the message of a cut result once, draws it whole, and asks for nothing when it is opened again', () => {
    const page = holding([message(1, [call('c1')]), message(2, [result('c1', 'first line…', 900)])])
    const opened = send(page, ThreadViewMessage.ToggledTool({ callId: 'c1' }))
    assert.deepStrictEqual(reads(opened), [[2, 1, 'whole']], 'the result is cut, its call is not')
    const whole = answers(opened.model, 2, [message(2, [result('c1', 'first line and all the rest')])])
    assert.deepStrictEqual(whole.model.messages[1]?.parts, [result('c1', 'first line and all the rest')])
    const closed = send(whole.model, ThreadViewMessage.ToggledTool({ callId: 'c1' }))
    assert.deepStrictEqual([reads(closed), reads(send(closed.model, ThreadViewMessage.ToggledTool({ callId: 'c1' })))], [[], []])
  })

  it('reads a long message whose lines are unfolded, and a row nothing was left out of asks for nothing', () => {
    const page = holding([message(1, [text('A report…', 5_000)]), message(2, [text('Short.')])])
    assert.deepStrictEqual(reads(send(page, ThreadViewMessage.ToggledTool({ callId: MessageLines.key('m1') }))), [[1, 1, 'whole']])
    assert.deepStrictEqual(reads(send(page, ThreadViewMessage.ToggledTool({ callId: MessageLines.key('m2') }))), [])
  })

  it('reads a cut message that arrives under a row opened before it', () => {
    const opened = send(holding([message(1, [call('c1')])]), ThreadViewMessage.ToggledTool({ callId: 'c1' }))
    assert.deepStrictEqual(reads(opened), [])
    assert.deepStrictEqual(reads(arrives(opened.model, message(2, [result('c1', 'first line…', 900)]))), [[2, 1, 'whole']])
    assert.deepStrictEqual(reads(arrives(opened.model, message(2, [result('c2', 'first line…', 900)]))), [], 'another call’s row is closed')
  })

  it('keeps the fuller copy, ignores an answer for an earlier open, and adds no message the page does not hold', () => {
    const page = holding([message(5, [result('c1', 'all of it'), text('Words…', 40)])])
    assert.deepStrictEqual(answers(page, 5, [message(5, [result('c1', 'al…', 700), text('Words and more')])]).model.messages, page.messages)
    assert.deepStrictEqual(
      answers(page, 5, [message(5, [result('c1', 'all of it'), text('Words and more')]), message(9, [text('Far below')])]).model.messages.map(item => item.seq),
      [5],
    )
    const stale = send(page, ThreadViewMessage.ReceivedWhole({ threadId: 't1', opened: page.opened - 1, seq: 5, messages: [message(5, [text('Old')])] }))
    assert.deepStrictEqual(stale.model.messages, page.messages)
  })

  it('reads the message a copy needs', () => {
    const page = holding([message(3, [text('A report…', 5_000)])])
    assert.deepStrictEqual(reads(send(page, ThreadViewMessage.NeededWhole({ messageId: 'm3' }))), [[3, 1, 'whole']])
    assert.deepStrictEqual(reads(send(page, ThreadViewMessage.NeededWhole({ messageId: 'gone' }))), [])
  })
})

describe('a cut call waiting for approval', () => {
  it('says how much of the call is not shown, reads it at once, and then says nothing', () => {
    const page = holding([message(1, [call('c1', 1_200)])])
    const asked = send(
      page,
      ThreadViewMessage.ReceivedAgentEvent({ event: { _tag: 'ApprovalNeeded', runId: 'r1', threadId: 't1', step: 1, callId: 'c1', reason: 'Review' } }),
    )
    assert.deepStrictEqual(reads(asked), [[1, 1, 'whole']])
    assert.strictEqual(pendingCall(asked.model)?.cut, 1_200)
    assert.isUndefined(pendingCall(answers(asked.model, 1, [message(1, [call('c1')])]).model)?.cut)
  })
})

describe('find in a folded thread', () => {
  const folded = holding([message(1, [text('A report…', 5_000)]), message(2, [call('c1')]), message(3, [result('c1', 'first line…', 900)])])

  it('reads the words the page left out before the count is final, and finds a match in them', () => {
    assert.deepStrictEqual(reads(send(folded, ThreadViewMessage.FindOpened({}))), [], 'nothing is searched yet')
    const typed = searching(folded, 'needle')
    assert.deepStrictEqual(reads(typed), [[1, 80, 'texts']], 'the tool result is not searched, so it stays folded')
    assert.isTrue(typed.model.find.loading)
    const found = answers(typed.model, 1, [message(1, [text('A report with the needle at its end')])])
    assert.deepStrictEqual(
      found.model.find.matches.map(match => match.messageId),
      ['m1'],
    )
    assert.isFalse(found.model.find.loading)
    assert.deepStrictEqual(reads(found), [])
  })

  it('reads tool output whole once the bar searches tools, and opens the row of a match in it', () => {
    const typed = searching(holding(folded.messages.slice(1)), 'needle')
    assert.deepStrictEqual(reads(typed), [])
    const tools = send(typed.model, ThreadViewMessage.FindScoped({ kind: 'tools' }))
    assert.deepStrictEqual(reads(tools), [[3, 80, 'whole']])
    const found = answers(tools.model, 3, [message(3, [result('c1', 'a needle far down the output')])])
    assert.deepStrictEqual(
      found.model.find.matches.map(match => match.callId),
      ['c1'],
    )
    assert.include(found.model.expanded, 'c1')
  })

  it('does not ask twice for a message the server still answers cut', () => {
    const typed = searching(folded, 'needle')
    const still = answers(typed.model, 1, [message(1, [text('A report…', 5_000)])])
    assert.deepStrictEqual(reads(still), [])
    assert.isFalse(still.model.find.loading)
  })

  it('a message that arrives while the bar is open is searched whole, and the page cache is still dropped', () => {
    const typed = searching(holding([message(1, [text('Hello')])]), 'needle')
    const arrived = arrives(typed.model, message(2, [text('Another report…', 3_000)]))
    assert.deepStrictEqual(reads(arrived), [[2, 80, 'texts']])
    assert.include(
      arrived.commands.map(command => command.name),
      'InvalidateMessages',
    )
  })
})
