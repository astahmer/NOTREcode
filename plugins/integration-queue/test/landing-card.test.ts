import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { Schema } from 'effect'
import { integrationsList } from '../src/contracts.ts'
import { landingCard } from '../src/ui-metadata.ts'

/**
 * The context column's Landing card (owner 2026-12-17, item 2), drawn from an `integrations.list` answer encoded with the
 * operation's own output Schema, so a field the card names that the answer lost fails here.
 */
const entry = (status: 'queued' | 'running' | 'failed') => ({
  id: 'i1',
  thread: 't1',
  project: '/repo',
  base: 'main',
  target: '/repo#main',
  status,
  attempts: status === 'running' ? 1 : 0,
  runId: null,
  description: 'Fix the login retry',
  requestedBy: { id: 'local', kind: 'human', installation: null },
  enqueuedAt: 100,
  startedAt: null,
  settledAt: status === 'failed' ? 200 : null,
  checkRunId: null,
  conflicts: [],
  failedChecks: [],
  note: null,
})
const answer = (entries: ReadonlyArray<ReturnType<typeof entry>>) =>
  Schema.decodeUnknownSync(Schema.Json)(Schema.encodeSync(integrationsList.output)(Schema.decodeUnknownSync(integrationsList.output)(entries)))

describe('the Landing card', () => {
  it('shows the thread’s landing while it is in flight, with the way to the queue', () => {
    const card = ContextCards.view({ now: 0, card: landingCard, answer: answer([entry('running')]), threadId: 't1' })
    assert.strictEqual(card?.summary, 'running')
    assert.deepStrictEqual(
      card?.rows.map(row => [row.label, row.state]),
      [['Fix the login retry', 'running']],
    )
    assert.deepStrictEqual(
      card?.actions.map(action => action.command),
      ['page.panel.open'],
    )
  })

  it('keeps a failed landing on the card with Dismiss, which a landing in flight does not offer', () => {
    const card = ContextCards.view({ now: 0, card: landingCard, answer: answer([entry('failed')]), threadId: 't1' })
    assert.strictEqual(card?.summary, 'failed')
    assert.deepStrictEqual(
      card?.actions.map(action => [action.command, action.input]),
      [
        ['page.panel.open', { kind: 'integration-queue', params: {} }],
        ['page.integrationqueue.dismiss', { threadId: 't1' }],
      ],
    )
  })

  it('draws nothing once nothing of the thread is queued, landing or left undismissed', () => {
    assert.isNull(ContextCards.view({ now: 0, card: landingCard, answer: answer([]), threadId: 't1' }))
  })
})
