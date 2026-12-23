import { assert, describe, it } from '@effect/vitest'
import type { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import type { Message, MessagePart } from '../src/contracts.ts'
import { MailTexts } from '../src/mail-text.ts'
import { MessageViews } from '../src/message-view.ts'

const message = (seq: number, parts: ReadonlyArray<MessagePart>, kind: 'human' | 'agent' = 'agent'): Message => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  author: { id: kind === 'human' ? 'alice' : 'claude', kind, installation: null },
  onBehalfOf: null,
  parts,
  at: seq,
  correlationId: 'c1',
})

const long = 'a long line of output, '.repeat(200)
const call = (callId: string, tool: string, input: string): MessagePart => ({ _tag: 'ToolCall', callId, tool, input: { input } })
const result = (callId: string, output: string): MessagePart => ({ _tag: 'ToolResult', callId, output: { output }, isError: false })
const text = (value: string): MessagePart => ({ _tag: 'Text', text: value })
/** A message that is not there is never small. */
const bytes = (parts: ReadonlyArray<MessagePart> | undefined) =>
  parts === undefined ? Number.POSITIVE_INFINITY : new TextEncoder().encode(JSON.stringify(parts)).length

const slot = (name: string, brief?: true): UiContribution => ({
  _tag: 'SlotItem',
  plugin: 'example',
  id: name,
  slot: name,
  ...(brief === undefined ? {} : { brief }),
  source: { _tag: 'Island', module: '@notrecode/example/ui/example' },
})
const folds = MessageViews.folds([slot('timeline.card:agents.send'), slot('timeline.part:example.report', true), slot('timeline.part:example.whole')])
const page = (messages: ReadonlyArray<Message>) => MessageViews.page(messages, folds)
const mail = (lines: number) =>
  `Message id-1 from claude:\n\n${Array.from({ length: lines }, (_, index) => `line ${index} ${'of a report '.repeat(6)}`).join('\n')}\n\nAnswer it with agents_send { "replyTo": "id-1" }.`

/** What a part says it left out, for one part of one message. */
const droppedAt = (messages: ReadonlyArray<Message>, index: number, at = 0) => {
  const part = messages[index]?.parts[at]
  return part !== undefined && 'dropped' in part ? part.dropped : undefined
}

describe('a folded page of messages', () => {
  it('keeps one line of an answered call and of its result, stored in a later message, and says what it left out', () => {
    const folded = page([message(1, [call('c1', 'bash', long)]), message(2, [result('c1', long)])])
    assert.isBelow(bytes(folded[0]?.parts), 400)
    assert.isBelow(bytes(folded[1]?.parts), 400)
    // 237 bytes and the mark stay.
    assert.strictEqual(droppedAt(folded, 0), long.length - 237)
    assert.strictEqual(droppedAt(folded, 1), long.length - 237)
  })

  it('keeps 2 kB of a call that draws a card, under its Codex name too, and of a result whose call is on another page', () => {
    const folded = page([message(1, [call('c1', 'notrecode/agents.send', long), result('c1', long), result('c3', long)])])
    for (const at of [0, 1, 2]) assert.strictEqual(droppedAt(folded, 0, at), long.length - 1_997, `part ${at}`)
  })

  it('keeps a call nobody answered whole: a person asked to approve it reads it to its end', () => {
    const waiting = message(1, [call('c1', 'bash', long)])
    assert.deepStrictEqual(page([waiting]), [waiting])
  })

  it('folds reasoning, a turn trigger and a brief report, and leaves a part drawn whole alone', () => {
    const parts: ReadonlyArray<MessagePart> = [
      { _tag: 'Extension', kind: 'agent.reasoning', data: { text: long } },
      { _tag: 'Extension', kind: 'agent.turn-trigger', data: { source: 'wake', text: long } },
      { _tag: 'Extension', kind: 'example.whole', data: { text: long } },
    ]
    const folded = page([message(1, parts), message(2, [{ _tag: 'Extension', kind: 'example.report', data: { reports: [{ text: long }] } }, text(long)])])
    assert.strictEqual(droppedAt(folded, 0, 0), long.length - 237)
    assert.strictEqual(droppedAt(folded, 0, 1), long.length - 237)
    assert.deepStrictEqual(folded[0]?.parts[2], parts[2])
    assert.strictEqual(droppedAt(folded, 1, 0), long.length - 497)
    assert.strictEqual(droppedAt(folded, 1, 1), long.length - 237, 'the text its view stands for')
  })

  it('folds a long mail to its first lines, still a mail, and leaves prose, a short mail and a person’s words whole', () => {
    const [folded] = page([message(1, [text(mail(40))])])
    const part = folded?.parts[0]
    assert.isTrue(part?._tag === 'Text' && part.lines === 40)
    const read = part?._tag === 'Text' ? MailTexts.parse(part.text) : null
    assert.strictEqual(read?.from, 'claude')
    assert.lengthOf(read?.body.split('\n') ?? [], MailTexts.fold)

    const whole = [message(1, [text(long)]), message(2, [text(mail(5))]), message(3, [text(mail(40))], 'human')]
    assert.deepStrictEqual(page(whole), whole)
  })

  it('keeps every text whole for a search over what was said', () => {
    const messages = [message(1, [text(mail(40)), call('c1', 'bash', long), result('c1', long)])]
    const [read] = MessageViews.page(messages, folds, { wholeTexts: true })
    assert.deepStrictEqual(read?.parts[0], messages[0]?.parts[0])
    assert.isDefined(droppedAt([read ?? message(1, [])], 0, 1))
  })

  it('answers the same page when a paired server already folded it', () => {
    const messages = [message(1, [text(mail(40)), call('c1', 'bash', 'é'.repeat(900)), result('c1', long)])]
    assert.deepStrictEqual(page(page(messages)), page(messages))
  })

  it('leaves a message arriving on an open page as it was, but for a tool payload over 2 kB', () => {
    const arriving = MessageViews.arriving(message(1, [text(mail(40)), result('c1', long), result('c2', 'x'.repeat(1_500))]))
    assert.strictEqual(droppedAt([arriving], 0, 0), undefined)
    assert.strictEqual(droppedAt([arriving], 0, 1), long.length - 1_997)
    assert.strictEqual(droppedAt([arriving], 0, 2), undefined)
  })
})
