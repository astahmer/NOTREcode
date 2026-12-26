import { assert, describe, it } from '@effect/vitest'
import type { Message } from '@notrecode/threads/contracts'
import { ExternalThreadHistory } from '../src/history.ts'

/**
 * Owner 2026-12-11: a message posted the second a warm Claude Code turn ended was never sent to the CLI. A background
 * task then woke the session; the wake run's answers, posted after the message but stamped with the prompt it read (up to
 * the turn before), moved the frontier past it, so the next turn started after them and skipped it. An answer now counts
 * only as far as the prompt its turn read.
 */
const message = (seq: number, author: Message['author'], parts: Message['parts']): Message => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  author,
  parts,
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at: 0,
})
const person = { kind: 'human', id: 'owner', installation: null } as const
const claude = { kind: 'agent', id: 'agent:claude-code', installation: null } as const
const answer = (seq: number, runId: string, promptThrough: number) =>
  message(seq, claude, [
    { _tag: 'Text', text: `answer ${String(seq)}` },
    { _tag: 'Extension', kind: 'agent.step', data: { runId, step: 1, promptThrough } },
  ])

describe("the frontier of an external runtime's answers", () => {
  const messages = [
    message(1, person, [{ _tag: 'Text', text: 'first' }]),
    answer(2, 'run-1', 1),
    message(3, person, [{ _tag: 'Text', text: 'posted as the turn ended' }]),
    answer(4, 'wake-keeper-1-9', 1),
    answer(5, 'wake-keeper-1-9', 1),
  ]

  it("counts a wake run's answers only as far as the prompt it read, so a message posted during it stays pending", () => {
    const after = ExternalThreadHistory.lastOwnSeq(messages, 'claude-code')
    assert.strictEqual(after, 1)
    const through = ExternalThreadHistory.pendingThrough(messages, { after, agent: 'claude-code' })
    assert.strictEqual(through, 3)
    assert.strictEqual(ExternalThreadHistory.promptOf(messages, { after, through: through ?? 0, agent: 'claude-code' }), 'posted as the turn ended')
  })

  it('counts a turn that read the message as answering it, so it is not sent again', () => {
    const answered = [...messages.slice(0, 3), answer(4, 'run-2', 3)]
    const after = ExternalThreadHistory.lastOwnSeq(answered, 'claude-code')
    assert.strictEqual(after, 3)
    assert.isNull(ExternalThreadHistory.pendingThrough(answered, { after, agent: 'claude-code' }))
  })

  it('keeps a message a warm session read on its stdin (a live steer) out of the next prompt', () => {
    const steered = message(3, person, [
      { _tag: 'Text', text: 'steered in' },
      { _tag: 'Extension', kind: 'agent.steered', data: { runId: 'run-1' } },
    ])
    const thread = [messages[0], answer(2, 'run-1', 1), steered, answer(4, 'run-1', 1)].flatMap(each => (each === undefined ? [] : [each]))
    assert.isNull(ExternalThreadHistory.pendingThrough(thread, { after: ExternalThreadHistory.lastOwnSeq(thread, 'claude-code'), agent: 'claude-code' }))
  })

  it('leaves what came before a message from a paired server unanswered: its agent wrote to the thread, it read nothing here', () => {
    const from = (id: string) => [...messages.slice(0, 3), message(4, { ...claude, id }, [{ _tag: 'Text', text: 'news from there' }])]
    assert.strictEqual(ExternalThreadHistory.lastOtherAnswerSeq(from('agent:helper@paired'), 'claude-code'), 0)
    assert.strictEqual(ExternalThreadHistory.lastOtherAnswerSeq(from('agent:helper'), 'claude-code'), 4)
  })
})
