import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { subscriptionsCard, subscriptionsCommand, unsubscribeCommand } from '../src/ui-metadata.ts'

/**
 * The Subscriptions card (owner, 2026-12-18: a card beside the thread, not a panel): the shared reader draws what the
 * thread hears and who hears it, from the same `threads.subscriptions` answer the panel read, and the Stop button stops
 * one pair through `threads.unsubscribe`.
 */

const entry = { thread: 'th-lead', title: 'Lead', muted: false, source: 'manual', events: ['turn-end'], since: 0 }

describe('the Subscriptions card', () => {
  it('answers the thread it sits beside, so one card reads one thread', () => {
    assert.strictEqual(subscriptionsCard.query.operation, 'threads.subscriptions')
    assert.deepStrictEqual(subscriptionsCard.query.input, { thread: '{threadId}' })
  })

  it('draws one row per subscribed thread, and names the Stop command on it', () => {
    const view = ContextCards.view({ card: subscriptionsCard, answer: { thread: 'th-lead', watching: [entry], watchers: [] }, threadId: 'th-lead', now: 0 })
    assert.deepStrictEqual(
      view?.rows.map(row => [row.label, row.detail]),
      [['Lead', 'manual']],
      'a row names the other thread and where the subscription came from',
    )
    assert.deepStrictEqual(
      view?.rows[0]?.actions?.map(action => [action.command, action.input]),
      [['page.threadnotify.unsubscribe', { threadId: 'th-lead' }]],
      'Stop acts on the row it sits on',
    )
  })

  it('shows no card on a thread that hears nothing and is heard by nobody', () => {
    assert.isNull(ContextCards.view({ card: subscriptionsCard, answer: { thread: 'th-lead', watching: [], watchers: [] }, threadId: 'th-lead', now: 0 }))
  })

  it('is the plugin’s only subscription surface in the page: a card, the two commands around it, and its menu entry', () => {
    const own: ReadonlyArray<{ readonly _tag: string }> = [subscriptionsCard, subscriptionsCommand, unsubscribeCommand]
    assert.deepStrictEqual(
      own.map(entry => entry._tag),
      ['ContextCard', 'PageCommand', 'PageCommand'],
      'a thread’s subscriptions are a card and the commands that act on it, never a panel kind',
    )
  })
})
