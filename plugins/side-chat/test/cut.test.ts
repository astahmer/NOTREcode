import { assert, describe, it } from '@effect/vitest'
import type { Message, MessagePart } from '@notrecode/threads/contracts'
import { cutOf } from '../src/cut.ts'

const text = (words: string): MessagePart => ({ _tag: 'Text', text: words })
const mark = (kind: string, data: Record<string, string | number> = {}): MessagePart => ({ _tag: 'Extension', kind, data })
const step = (runId: string, promptThrough: number) => mark('agent.step', { runId, step: 1, promptThrough })
const call = (callId: string): MessagePart => ({ _tag: 'ToolCall', callId, tool: 'fs.read', input: {} })
const result = (callId: string): MessagePart => ({ _tag: 'ToolResult', callId, output: 'read', isError: false })

type Author = 'human' | 'agent' | 'other'

/** Messages numbered from `from`, each by its author. */
const history = (from: number, ...entries: ReadonlyArray<readonly [Author, ...ReadonlyArray<MessagePart>]>): ReadonlyArray<Message> =>
  entries.map(([author, ...parts], index) => ({
    id: `m${from + index}`,
    thread: 't',
    seq: from + index,
    author:
      author === 'human'
        ? { id: 'alice', kind: 'human', installation: null }
        : { id: author === 'agent' ? 'agent:default' : 'agent:other', kind: 'agent', installation: null },
    onBehalfOf: null,
    correlationId: 'c',
    parts,
    at: from + index,
  }))

describe('where a side chat’s fork ends', () => {
  it('ends after the answer of a thread at rest', () => {
    assert.deepStrictEqual(cutOf(history(1, ['human', text('hi')], ['agent', text('hello'), step('r1', 1)]), true), { seq: 2, leftOut: false })
  })

  it('ends at 0 while nothing was answered', () => {
    assert.deepStrictEqual(cutOf([], true), { seq: 0, leftOut: false })
    assert.deepStrictEqual(cutOf(history(1, ['human', text('hi')]), true), { seq: 0, leftOut: true })
  })

  it('never ends between a tool call and its result', () => {
    const running = history(1, ['human', text('hi')], ['agent', text('first'), step('r1', 1)], ['human', text('go')], ['agent', call('a'), step('r2', 3)])
    assert.deepStrictEqual(cutOf(running, true), { seq: 2, leftOut: true })
    const done = [...running, ...history(5, ['agent', result('a'), step('r2', 3)])]
    assert.deepStrictEqual(cutOf(done, true), { seq: 5, leftOut: false })
    const half = history(1, ['human', text('hi')], ['agent', call('a'), call('b'), step('r1', 1)], ['agent', result('a'), step('r1', 1)])
    assert.deepStrictEqual(cutOf(half, true), { seq: 0, leftOut: true })
  })

  it('leaves out a message nobody answered, also when the running step wrote after it', () => {
    const waiting = history(1, ['human', text('hi')], ['agent', text('hello'), step('r1', 1)], ['human', text('and?')])
    assert.deepStrictEqual(cutOf(waiting, true), { seq: 2, leftOut: true })
    const late = [...waiting, ...history(4, ['agent', text('still on the first'), step('r1', 1)])]
    assert.deepStrictEqual(cutOf(late, true), { seq: 2, leftOut: true })
  })

  it('leaves out input sent while a question without a run id was open', () => {
    const asking = history(
      1,
      ['human', text('start')],
      ['agent', text('started'), step('r1', 1)],
      ['human', text('continue')],
      ['agent', { _tag: 'ToolCall', callId: 'q', tool: 'questions.ask', input: {} }, mark('agent.step', { promptThrough: 3 })],
    )
    const answered = ['agent', result('q'), mark('agent.step', { promptThrough: 0 })] as const
    assert.deepStrictEqual(cutOf([...asking, ...history(5, answered)], true), { seq: 5, leftOut: false })
    const waiting = [...asking, ...history(5, ['human', text('also this')], answered)]
    assert.deepStrictEqual(cutOf(waiting, true), { seq: 2, leftOut: true })
    assert.deepStrictEqual(cutOf(waiting, false), { seq: 2, leftOut: true })
    assert.deepStrictEqual(cutOf([...waiting, ...history(7, ['agent', text('both'), step('r2', 5)])], true), { seq: 7, leftOut: false })
  })

  it('counts another agent’s words as something to answer', () => {
    const mailed = history(1, ['human', text('hi')], ['agent', text('hello'), step('r1', 1)], ['other', text('news'), mark('agent-mail')])
    assert.deepStrictEqual(cutOf(mailed, true), { seq: 2, leftOut: true })
    const plain = history(1, ['human', text('hi')], ['agent', text('hello'), step('r1', 1)], ['other', text('news')])
    assert.deepStrictEqual(cutOf(plain, true), { seq: 2, leftOut: true })
  })

  it('does not wait for a message the running turn was handed, nor for the record of a CLI session', () => {
    const steered = history(
      1,
      ['human', text('hi')],
      ['human', text('and this'), mark('agent.steered')],
      ['agent', text('both'), step('r1', 1)],
      ['agent', mark('agent.external.session')],
    )
    assert.deepStrictEqual(cutOf(steered, true), { seq: 3, leftOut: false })
  })

  it('goes on past a call of an earlier turn that never got its result', () => {
    const stopped = history(1, ['human', text('hi')], ['agent', call('a'), step('r1', 1)], ['human', text('again')], ['agent', text('done'), step('r2', 3)])
    assert.deepStrictEqual(cutOf(stopped, true), { seq: 4, leftOut: false })
  })

  it('asks for older messages until a prompt and every call of the step are in sight', () => {
    assert.isUndefined(cutOf(history(9, ['agent', result('a'), step('r1', 7)]), false))
    assert.isUndefined(cutOf(history(8, ['agent', call('a'), step('r1', 7)], ['agent', result('a'), step('r1', 7)]), false))
    assert.deepStrictEqual(cutOf(history(7, ['human', text('go')], ['agent', call('a'), step('r1', 7)], ['agent', result('a'), step('r1', 7)]), false), {
      seq: 9,
      leftOut: false,
    })
  })
})
