import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { threadsGet } from '@notrecode/threads/contracts'
import { Schema } from 'effect'
import { threadsMute, threadsSubscriptionsWatch, threadsUnsubscribe } from '../src/contracts.ts'
import { muteCommand, subscribersCard, subscriptionsCard, subscriptionsCommand, unsubscribeCommand } from '../src/ui-metadata.ts'
import { WatchModel } from '../src/watch-model.ts'

/**
 * The Subscriptions and Subscribers cards (owner, 2026-12-18: a card beside the thread, not a panel): the shared reader
 * draws what the thread hears and who hears it, from one `threads.subscriptions` answer; Mute and Resume change one pair
 * through `threads.mute` and Unsubscribe ends it through `threads.unsubscribe`.
 */

const entry = { thread: 'th-child', title: 'Child', muted: false, state: null, source: 'create', origin: 'created here', events: ['turn-end'], since: 0 }

describe('the Subscriptions card', () => {
  it('answers the thread it sits beside, so one card reads one thread', () => {
    assert.strictEqual(subscriptionsCard.query.operation, 'threads.subscriptions')
    assert.deepStrictEqual(subscriptionsCard.query.input, { thread: '{threadId}' })
  })

  it('draws one row per subscribed thread, and names the Unsubscribe command on it', () => {
    const view = ContextCards.view({ card: subscriptionsCard, answer: { thread: 'th-lead', watching: [entry], watchers: [] }, threadId: 'th-lead', now: 0 })
    assert.deepStrictEqual(
      view?.rows.map(row => [row.label, row.detail]),
      [['Child', 'created here']],
      // Owner 2026-12-19: 199 rows each said "create", the stored source, not what it means.
      'a row names the other thread and, in words, why this thread hears it',
    )
    assert.deepStrictEqual(
      view?.rows[0]?.actions?.map(action => [action.command, action.input]),
      [
        ['page.threadnotify.mute', { subscriberThreadId: 'th-lead', threadId: 'th-child', muted: true }],
        ['page.threadnotify.unsubscribe', { threadId: 'th-child', subscriberThreadId: 'th-lead' }],
      ],
      'both name the row’s thread and the thread the card sits beside: a page has no thread of its own to default to',
    )
    assert.deepStrictEqual(view?.rows[0]?.open, { command: 'page.thread.open', input: { threadId: 'th-child', newTab: true } }, 'the row opens its thread')
  })

  it('says a muted one is muted, and offers Resume in place of Mute', () => {
    const muted = { ...entry, muted: true, state: 'muted' }
    const view = ContextCards.view({ card: subscriptionsCard, answer: { thread: 'th-lead', watching: [muted], watchers: [] }, threadId: 'th-lead', now: 0 })
    assert.strictEqual(view?.rows[0]?.detail, 'muted · created here')
    assert.deepStrictEqual(
      view?.rows[0]?.actions?.map(action => [action.title, action.input]),
      [
        ['Resume', { subscriberThreadId: 'th-lead', threadId: 'th-child', muted: false }],
        ['Unsubscribe', { threadId: 'th-child', subscriberThreadId: 'th-lead' }],
      ],
    )
  })

  it('lists who hears the thread on a card of its own, whose actions name the other thread as the subscriber', () => {
    const answer = { thread: 'th-child', watching: [], watchers: [{ ...entry, thread: 'th-lead', title: 'Lead', origin: 'created this thread' }] }
    assert.isNull(ContextCards.view({ card: subscriptionsCard, answer, threadId: 'th-child', now: 0 }), 'it hears nothing, so only one card shows')
    const view = ContextCards.view({ card: subscribersCard, answer, threadId: 'th-child', now: 0 })
    assert.strictEqual(view?.summary, '1')
    assert.deepStrictEqual(
      view?.rows.map(row => [row.label, row.detail, row.open?.input]),
      [['Lead', 'created this thread', { threadId: 'th-lead', newTab: true }]],
    )
    assert.deepStrictEqual(
      view?.rows[0]?.actions?.map(action => [action.title, action.input]),
      [
        ['Mute', { subscriberThreadId: 'th-lead', threadId: 'th-child', muted: true }],
        ['Unsubscribe', { threadId: 'th-child', subscriberThreadId: 'th-lead' }],
      ],
    )
  })

  it('names operations with inputs they take, and leaves muting from a page to a person', () => {
    assert.strictEqual(muteCommand.run.operation, threadsMute.id)
    assert.doesNotThrow(() => Schema.decodeUnknownSync(threadsMute.input)({ ...muteCommand.run.input, muted: true }))
    assert.strictEqual(unsubscribeCommand.run.operation, threadsUnsubscribe.id)
    assert.strictEqual(muteCommand.authority, 'human', 'an agent mutes only its own subscriptions, through threads.mute')
    for (const card of [subscriptionsCard, subscribersCard]) assert.strictEqual(card.query.watch, threadsSubscriptionsWatch.id)
  })

  it('shows no card on a thread that hears nothing and is heard by nobody', () => {
    for (const card of [subscriptionsCard, subscribersCard])
      assert.isNull(ContextCards.view({ card, answer: { thread: 'th-lead', watching: [], watchers: [] }, threadId: 'th-lead', now: 0 }))
  })

  it('is opened from the thread’s ⋯ by a call the operation takes: a refused one opens the palette over the page', () => {
    assert.strictEqual(subscriptionsCommand.run.operation, threadsGet.id)
    assert.doesNotThrow(() => Schema.decodeUnknownSync(threadsGet.input)(subscriptionsCommand.run.input))
  })

  it('is the plugin’s only subscription surface in the page: two cards and the commands around them', () => {
    const own: ReadonlyArray<{ readonly _tag: string }> = [subscriptionsCard, subscribersCard, subscriptionsCommand, muteCommand, unsubscribeCommand]
    assert.deepStrictEqual(
      own.map(entry => entry._tag),
      ['ContextCard', 'ContextCard', 'PageCommand', 'PageCommand', 'PageCommand'],
      'a thread’s subscriptions are cards and the commands that act on it, never a panel kind',
    )
  })
})

describe('why a thread hears another, in words', () => {
  it('says it from the side the row is read on', () => {
    assert.deepStrictEqual(
      (['create', 'prompt', 'manual'] as const).map(source => [
        WatchModel.originOf({ source, side: 'watching' }),
        WatchModel.originOf({ source, side: 'watchers' }),
      ]),
      [
        ['created here', 'created this thread'],
        ['asked to watch from here', 'asked to watch this thread'],
        ['subscribed here', 'subscribed to this thread'],
      ],
    )
  })
})
