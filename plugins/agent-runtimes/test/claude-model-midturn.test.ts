import { assert, describe, it } from '@effect/vitest'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { Option } from 'effect'
import { claudeCodeProtocol } from '../src/protocols.ts'

/**
 * Claude Code names its model once, on the session's `system` line, and then on every answer (`message.model`). A CLI that
 * moves its own session in the middle of a turn — `switchModelsOnFlag` moving a flagged turn onto a fallback model, said
 * to happen unnoticed (reported on 29 Dec 2026) — says so only on the answers that follow. Reading the model from the
 * session line alone left that switch unseen: the turn's model check and the thread's model line never heard of it.
 */

/** A turn that starts on the model the thread asked for and goes on, after a flagged request, on another one. */
const stream = [
  { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-opus-5-6' },
  { type: 'assistant', session_id: 's1', message: { id: 'm1', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'reading' }] } },
  // A subagent answers on its own model: that is not the session's model, and is never reported as it.
  {
    type: 'assistant',
    session_id: 's1',
    parent_tool_use_id: 'call-1',
    message: { id: 'm2', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'looked' }] },
  },
  { type: 'assistant', session_id: 's1', message: { id: 'm3', model: 'claude-opus-5', content: [{ type: 'text', text: 'done' }] } },
  // The CLI's own notice is no model at all.
  { type: 'assistant', session_id: 's1', message: { model: '<synthetic>', content: [{ type: 'text', text: 'limit reached' }] } },
]

const modelsOf = (lines: ReadonlyArray<unknown>) =>
  lines
    .flatMap(line => Option.getOrElse(claudeCodeProtocol.parseLine(JSON.stringify(line)), (): ReadonlyArray<ExternalEvent> => []))
    .flatMap(event => (event._tag === 'Model' ? [event.model] : []))

describe('a Claude session whose model changes in the middle of a turn', () => {
  it('reports the model each answer of the agent itself names, so the switch reaches the turn', () => {
    const models = modelsOf(stream)
    assert.strictEqual(models.at(-1), 'claude-opus-5', 'the last model reported is the one the CLI answered on last')
    assert.deepStrictEqual(models, ['claude-opus-5-6', 'claude-opus-5-6', 'claude-opus-5'], 'one report per line that names it, none for a subagent')
  })
})
