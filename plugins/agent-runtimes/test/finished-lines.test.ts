import { assert, describe, it } from '@effect/vitest'
import { Message, type MessagePart } from '@notrecode/threads/contracts'
import { Option, Schema } from 'effect'
import { lastStoredLine } from '../src/finished-lines.ts'

const text = (words: string): MessagePart => ({ _tag: 'Text', text: words })
const call = (callId: string): MessagePart => ({ _tag: 'ToolCall', callId, tool: 'Bash', input: {} })
const step = (at: number): MessagePart => ({ _tag: 'Extension', kind: 'agent.step', data: { step: at } })

const message = (correlationId: string, ...parts: ReadonlyArray<MessagePart>) =>
  Schema.decodeUnknownSync(Message)({
    id: correlationId,
    thread: 'thread',
    seq: 1,
    parts,
    author: { id: 'claude-code', kind: 'agent', installation: null },
    onBehalfOf: null,
    correlationId,
    at: 0,
  })

const lines = [
  { seq: 11, parts: [text('one')] },
  { seq: 12, parts: [call('a')] },
  { seq: 13, parts: [text('two')] },
  { seq: 14, parts: [text('not stored yet')] },
]
const stored = [message('run:11.0/1', step(1), text('one')), message('run:12.0/1', step(2), call('a')), message('run:13.0/1', step(3), text('two'))]
const found = (input: Partial<Parameters<typeof lastStoredLine>[0]>) =>
  Option.getOrNull(lastStoredLine({ runId: 'run', prefix: '', messages: stored, lines, ...input }))

describe('where a turn taken over goes on', () => {
  it('goes on at the line of the last message it stored', () => assert.deepStrictEqual(found({}), { seq: 13, step: 3 }))

  it('reads only its own messages: another run’s, and those of a session resumed after its keeper died, do not count', () => {
    assert.deepStrictEqual(found({ messages: [...stored, message('other:14.0/1', text('not stored yet'))] }), { seq: 13, step: 3 })
    assert.deepStrictEqual(found({ messages: [...stored, message('run:retry:14.0/1', text('not stored yet'))] }), { seq: 13, step: 3 })
    assert.deepStrictEqual(found({ prefix: 'retry:', messages: [...stored, message('run:retry:11.0/1', text('one'))] }), { seq: 11, step: null })
  })

  it('goes on from the message before when the last one was removed', () =>
    assert.deepStrictEqual(found({ messages: stored.slice(0, 2) }), { seq: 12, step: 2 }))

  it('a session marker after the last words moves nothing', () =>
    assert.deepStrictEqual(found({ messages: [...stored, message('run:14.0/1', { _tag: 'Extension', kind: 'agent.external.session', data: {} })] }), {
      seq: 13,
      step: 3,
    }))

  it('names no line when it cannot be certain: nothing stored, a cut file, an edited last message, another session’s lines', () => {
    assert.isNull(found({ messages: [] }))
    assert.isNull(found({ lines: lines.slice(0, 2) }), 'the last line is gone')
    assert.isNull(found({ lines: lines.slice(1) }), 'the first is gone, so these may be other lines')
    assert.isNull(found({ messages: [...stored.slice(0, 2), message('run:13.0/1', step(3), text('edited'))] }))
    assert.isNull(found({ lines: lines.map(line => (line.seq === 12 ? { ...line, parts: [call('b')] } : line)) }))
  })

  it('an edited earlier message changes nothing', () =>
    assert.deepStrictEqual(found({ messages: [message('run:11.0/1', step(1), text('edited')), ...stored.slice(1)] }), { seq: 13, step: 3 }))
})
