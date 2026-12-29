import { assert, describe, it } from '@effect/vitest'
import { RecapCount, type TurnRow } from '@notrecode/catch-up/fold'
import type { Message, MessagePart } from '@notrecode/threads/contracts'

/**
 * The recap after a reader's place: only what someone else posted after it counts, the turns are told apart by their
 * step stamps, and the newest of those turns says how it ended.
 */

const me = 'person-1'
const agent = 'agent-1'

const message = (seq: number, author: string, parts: ReadonlyArray<MessagePart>): Message => ({
  id: `m${String(seq)}`,
  thread: 't1',
  seq,
  parts,
  author: { id: author, kind: author === me ? 'human' : 'agent', installation: null },
  onBehalfOf: null,
  correlationId: `c${String(seq)}`,
  at: seq * 1_000,
})

const step = (runId: string): MessagePart => ({ _tag: 'Extension', kind: 'agent.step', data: { runId, step: 1 } })
const call = (callId: string): MessagePart => ({ _tag: 'ToolCall', callId, tool: 'fs.edit', input: { path: 'a.ts' } })
const text = (value: string): MessagePart => ({ _tag: 'Text', text: value })

const turn = (runId: string, state: string, startedAt: number, edited: ReadonlyArray<string>): TurnRow => ({ runId, state, startedAt, counts: { edited } })

const messages = [
  message(1, me, [text('Start')]),
  message(2, agent, [step('r1'), text('Read before you left.')]),
  message(3, me, [text('Go on')]),
  message(4, agent, [step('r2'), call('c1'), call('c2')]),
  message(5, agent, [step('r2'), text('\n  Edited two files.\nDetails follow.')]),
  message(6, me, [text('And tests?')]),
  message(7, agent, [step('r3'), call('c3')]),
  message(8, agent, [step('r3'), text('Tests fail on CI.')]),
]

const turns = [turn('r1', 'completed', 2_000, ['old.ts']), turn('r2', 'completed', 4_000, ['a.ts', 'b.ts']), turn('r3', 'failed', 7_000, ['b.ts', 'c.ts'])]

const recapAfter = (after: number, read: ReadonlyArray<Message>, rows: ReadonlyArray<TurnRow>) =>
  RecapCount.recap({ threadId: 't1', after, counted: RecapCount.add(RecapCount.none(after), { me, messages: read }), turns: rows, complete: true })

describe('catch-up recap fold', () => {
  it('counts only what others posted after the place, and the newest turn says how it ended', () => {
    const recap = recapAfter(3, messages, turns)
    assert.deepStrictEqual(recap, {
      threadId: 't1',
      after: 3,
      messages: 4,
      turns: 2,
      toolCalls: 3,
      changedFiles: ['a.ts', 'b.ts', 'c.ts'],
      status: 'failed',
      runId: 'r3',
      subagentsRunning: 0,
      lastAnswer: 'Tests fail on CI.',
      since: 4_000,
      complete: true,
    })
  })

  it('takes the first non-empty line of the last answer, and a turn parked on a person needs you', () => {
    const waiting = [turn('r2', 'waitingApproval', 4_000, [])]
    const recap = recapAfter(3, messages.slice(0, 5), waiting)
    assert.strictEqual(recap.lastAnswer, 'Edited two files.')
    assert.strictEqual(recap.status, 'needs-you')
  })

  it('is empty once the place is at the end, and knows no status without the agent loop', () => {
    const read = recapAfter(8, messages, turns)
    assert.deepStrictEqual([read.messages, read.turns, read.toolCalls, read.since, read.lastAnswer], [0, 0, 0, null, ''])
    const blind = recapAfter(3, messages, [])
    assert.deepStrictEqual([blind.turns, blind.status, blind.changedFiles], [2, 'unknown', []])
  })

  it("an unstamped message (a trigger's report of the subagents) is not the last answer", () => {
    const report = message(9, 'delegation:t1', [text('Subagent results (3 reported):'), { _tag: 'Extension', kind: 'delegation.results', data: {} }])
    const recap = recapAfter(3, [...messages, report], turns)
    assert.strictEqual(recap.lastAnswer, 'Tests fail on CI.')
  })

  it('counting in two reads, the second overlapping the first, says what one read says', () => {
    const whole = RecapCount.add(RecapCount.none(1), { me, messages })
    for (const cut of [1, 3, 5, 7]) {
      const first = RecapCount.add(RecapCount.none(1), { me, messages: messages.slice(0, cut) })
      assert.deepStrictEqual(RecapCount.add(first, { me, messages: messages.slice(cut - 1) }), whole)
    }
  })

  it('quotes the answer as plain text: a link as its label, no marks, a fence or rule skipped, a long line cut with an ellipsis', () => {
    const answer = (value: string) => recapAfter(8, [...messages, message(9, agent, [step('r4'), text(value)])], turns).lastAnswer
    assert.strictEqual(answer('Here is [Opus 5.5 vs Opus 5.6](artifact:sha256:0123456789abcdef) as a page.'), 'Here is Opus 5.5 vs Opus 5.6 as a page.')
    assert.strictEqual(
      answer('## **Done**: `fs.edit` ran on _two_ files, see <https://example.com/x>'),
      'Done: fs.edit ran on two files, see https://example.com/x',
    )
    assert.strictEqual(answer('```ts\nconst a = 1\n```'), 'const a = 1')
    assert.strictEqual(answer('---\n- [x] ![chart](a.png) shipped'), 'chart shipped')
    assert.strictEqual(answer('snake_case_name and 2 * 3 * 4 stay'), 'snake_case_name and 2 * 3 * 4 stay')
    const long = answer('word '.repeat(80))
    assert.strictEqual(long.length, 200)
    assert.isTrue(long.endsWith('word…'))
  })
})
