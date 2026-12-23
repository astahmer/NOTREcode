import { assert, describe, it } from '@effect/vitest'
import type { Message, MessagePart } from '../src/contracts.ts'
import { withoutRepeats } from '../src/message-repeats.ts'
import { timelineItems } from '../src/ui/timeline.ts'

const claude = { kind: 'agent', id: 'agent:claude-code', installation: null } as const
const line = (seq: number, correlationId: string, parts: ReadonlyArray<MessagePart>): Message => ({
  id: `m${String(seq)}`,
  thread: 't1',
  seq,
  author: claude,
  parts,
  onBehalfOf: null,
  correlationId,
  at: seq,
})
const step = (runId: string): MessagePart => ({ _tag: 'Extension', kind: 'agent.step', data: { runId, step: 1, promptThrough: 0 } })
const say = (text: string): MessagePart => ({ _tag: 'Text', text })
const call: MessagePart = { _tag: 'ToolCall', callId: 'toolu_01ABCDEFGHJKLMN', tool: 'Bash', input: { command: 'ls' } }
const answered: MessagePart = { _tag: 'ToolResult', callId: 'toolu_01ABCDEFGHJKLMN', output: 'a.ts', isError: false }
const answer = 'Both background tasks are done and the report is written.'
const seqsOf = (messages: ReadonlyArray<Message>) => withoutRepeats(messages).map(message => message.seq)

describe('a line two runs stored', () => {
  // Owner 2026-12-23: "some stuff are seemingly sent twice". Two wake runs of one session, armed at 3380 and 3392.
  it('is left out the second time, call, answer and text, and the first stays', () => {
    const copies = ['wake-s-3392', 'wake-s-3380'].flatMap((run, index) => [
      line(index * 3 + 1, `${run}:3402.0/${String(index + 1)}`, [step(run), call]),
      line(index * 3 + 2, `${run}:3403.0/1`, [step(run), answered]),
      line(index * 3 + 3, `${run}:3404.0/1`, [step(run), say(answer)]),
    ])
    assert.deepStrictEqual(seqsOf(copies), [1, 2, 3])
  })

  it('is told by its place and its words: anything else at the same place is another line', () => {
    assert.deepStrictEqual(seqsOf([line(1, 'run-a:5.0/1', [say(answer)]), line(2, 'run-b:5.0/1', [say(`${answer} Again.`)])]), [1, 2], 'other words')
    assert.deepStrictEqual(seqsOf([line(1, 'run-a:5.0/1', [say(answer)]), line(2, 'run-b:6.0/1', [say(answer)])]), [1, 2], 'another place')
    assert.deepStrictEqual(seqsOf([line(1, 'run-a:5.0/1', [say(answer)]), line(2, 'run-a:5.0/2', [say(answer)])]), [1, 2], 'one run repeating itself')
    assert.deepStrictEqual(seqsOf([line(1, 'web:1', [say(answer)]), line(2, 'web:2', [say(answer)])]), [1, 2], 'no line of a session')
  })

  it('keeps short words and short call ids, which two turns say at the same place', () => {
    assert.deepStrictEqual(seqsOf([line(1, 'run-a:5.0/1', [say('Done.')]), line(2, 'run-b:5.0/1', [say('Done.')])]), [1, 2])
    const short: MessagePart = { _tag: 'ToolCall', callId: 'item_1', tool: 'shell', input: {} }
    assert.deepStrictEqual(seqsOf([line(1, 'run-a:5.0/1', [short]), line(2, 'run-b:5.0/1', [short])]), [1, 2])
  })

  it('is drawn once, with the answer only the other run stored', () => {
    const items = timelineItems({
      messages: [
        line(1, 'wake-s-3392:3402.0/1', [step('wake-s-3392'), call]),
        line(2, 'wake-s-3380:3402.0/1', [step('wake-s-3380'), call]),
        line(3, 'wake-s-3380:3403.0/1', [step('wake-s-3380'), answered]),
        line(4, 'wake-s-3380:3404.0/1', [step('wake-s-3380'), say(answer)]),
        line(5, 'wake-s-3392:3404.0/1', [step('wake-s-3392'), say(answer)]),
      ],
      live: { runId: '', step: 0, text: '', calls: [] },
      toolStatus: {},
      me: 'web-dev',
      defaultAuthor: claude.id,
      busy: false,
      foldsOpen: true,
    })
    assert.deepStrictEqual(
      items.flatMap(item => (item._tag === 'Tool' ? [[item.callId, item.status]] : [])),
      [[call.callId, 'done']],
    )
    assert.strictEqual(JSON.stringify(items).split(answer).length - 1, 1)
  })

  it('says what the page left out of an answer only the other run stored, so opening its row reads the rest', () => {
    const items = timelineItems({
      messages: [
        line(1, 'wake-s-3392:3402.0/1', [step('wake-s-3392'), call]),
        line(2, 'wake-s-3380:3402.0/1', [step('wake-s-3380'), call]),
        line(3, 'wake-s-3380:3403.0/1', [step('wake-s-3380'), { ...answered, dropped: 900 }]),
      ],
      live: { runId: '', step: 0, text: '', calls: [] },
      toolStatus: {},
      me: 'web-dev',
      defaultAuthor: claude.id,
      busy: false,
      foldsOpen: true,
    })
    assert.deepStrictEqual(
      items.flatMap(item => (item._tag === 'Tool' ? [[item.callId, item.status, item.cut]] : [])),
      [[call.callId, 'done', 900]],
    )
  })
})
