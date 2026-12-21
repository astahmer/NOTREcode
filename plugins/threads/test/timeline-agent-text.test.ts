import { assert, describe, it } from '@effect/vitest'
import type { Message as ThreadMessage, MessagePart } from '../src/contracts.ts'
import { timelineItems } from '../src/ui/timeline.ts'

/**
 * Text a plugin adds for the agent alone (`audience: 'agent'`) stays in the message, so the agent reads it, but the
 * timeline never draws it: a person's bubble shows only what they wrote, and an answer only its prose.
 */

const message = (seq: number, kind: 'human' | 'agent', parts: ReadonlyArray<MessagePart>): ThreadMessage => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts,
  author: { id: kind === 'human' ? 'web-dev' : 'agent:default', kind, installation: null },
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at: seq,
})

const texts = (messages: ReadonlyArray<ThreadMessage>) =>
  timelineItems({
    messages,
    live: { runId: '', step: 0, text: '', calls: [] },
    toolStatus: {},
    me: 'web-dev',
    defaultAuthor: 'agent:default',
    busy: false,
  }).flatMap(item => (item._tag === 'User' || item._tag === 'Prose' ? [item.text] : []))

describe('agent-only text', () => {
  it('is left out of the person`s bubble and of an answer', () => {
    const hidden: MessagePart = { _tag: 'Text', audience: 'agent', text: '[card state]' }
    assert.deepStrictEqual(
      texts([message(1, 'human', [{ _tag: 'Text', text: 'Actually, wait' }, hidden]), message(2, 'agent', [{ _tag: 'Text', text: 'Noted.' }, hidden])]),
      ['Actually, wait', 'Noted.'],
    )
  })
})
