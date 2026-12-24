import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Subscription } from '@effect/ui'
import { type AttentionItem, ThreadBadges } from '../src/contracts.ts'
import { Configure, ReadThread, RowBadgeMessage, RowBadgeNoDeps } from '../src/ui/row-badge.ts'
import { rowBadge } from '../src/ui-metadata.ts'

/**
 * The thread row's unread count (read aloud, no pill), owned by the inbox (audit finding 9): the thread list draws `thread.row.badges` and
 * knows nothing of the inbox. The behaviours the list had, one assertion each:
 *
 * 1. the pill counts the reader's unread rows about the row's thread (`inbox.threadBadges`) and says how many;
 * 2. a thread open in a panel counts only what waits on the person;
 * 3. the thread the person picked in the list reads its rows, and every row that arrives while it stays picked;
 * 4. a settled ask counts nowhere, a question asked again counts once.
 */

const item = (id: string): AttentionItem => ({
  id,
  participant: { id: 'local', kind: 'human', installation: null },
  thread: 't1',
  runId: null,
  kind: 'notification',
  needsYou: false,
  title: 'Dev server',
  body: 'ready',
  url: null,
  source: { kind: 'process', id: 'dev-server' },
  status: 'unread',
  createdAt: 1,
  updatedAt: 1,
})

const pill = Locator.attr('data-part', 'unread')

/** The row's counts, keyed by its thread. */
const inbox = Subscription.keyOf('inbox', 't1')

const configured = (over: { readonly inPanel?: boolean; readonly selected?: boolean } = {}) =>
  RowBadgeMessage.Configured({ params: { threadId: 't1', inPanel: over.inPanel ?? false, selected: over.selected ?? false } })

const counted = (over: { readonly unread?: number; readonly waiting?: number; readonly readable?: number } = {}) =>
  RowBadgeMessage.Received({ badge: { thread: 't1', unread: over.unread ?? 0, waiting: over.waiting ?? 0, readable: over.readable ?? 0 } })

/** A stored row with its notice: only the notice's kind tells a question asked again. */
const asked = (id: string, title: string): AttentionItem & { readonly notification: { readonly kind: string } } => ({
  ...item(id),
  kind: 'needsApproval',
  needsYou: true,
  title,
  notification: { kind: 'questions.asked' },
})

describe('the inbox row badge', () => {
  it('is a thread.row.badges item the page loads from the inbox package', () => {
    assert.deepStrictEqual(rowBadge, {
      _tag: 'SlotItem',
      plugin: 'inbox',
      slot: 'thread.row.badges',
      id: 'inbox.row-badge',
      title: 'Unread notifications',
      source: { _tag: 'Island', module: '@notrecode/inbox/ui/row-badge' },
    })
  })

  it.effect("shows its thread's unread count as it changes", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowBadgeNoDeps, {})
      s.expectHas(Configure.make()).resolve(Configure, configured())
      s.expect(pill).toBeAbsent()
      s.subscription(inbox, counted({ unread: 2, readable: 2 }))
      // The count alone: `2 notified` left a 224 px sidebar row two letters of its title (dogfood 2026-12-04 #2).
      s.expect(pill).toHaveText('2')
      s.expect(pill).toHaveAttribute('aria-label', '2 unread')
      s.subscription(inbox, counted({ unread: 1, readable: 1 }))
      s.expect(pill).toHaveText('1')
      // An unpicked thread reads nothing itself.
      s.expectNone()
    }),
  )

  it.effect('a thread open in a panel counts only what waits on the person', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowBadgeNoDeps, {})
      s.resolve(Configure, configured({ inPanel: true }))
      s.subscription(inbox, counted({ unread: 1, readable: 1 }))
      s.expect(pill).toBeAbsent()
      s.subscription(inbox, counted({ unread: 2, waiting: 1, readable: 1 }))
      s.expect(pill).toHaveText('1')
    }),
  )

  // Council round 12 (codex-ask22): the selected row lost its count on the phone while its question still waited.
  it.effect('the picked thread reads its rows once, then each that arrives; an ask that waits keeps its count', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowBadgeNoDeps, {})
      s.resolve(Configure, configured({ inPanel: true, selected: true }))
      s.subscription(inbox, counted({ unread: 2, waiting: 1, readable: 1 }))
        .expectExact(ReadThread.make({ thread: 't1' }))
        .keepPending(ReadThread)
      // A count that arrives while the read runs asks nothing more.
      s.subscription(inbox, counted({ unread: 2, waiting: 1, readable: 1 }))
      s.expect(pill).toHaveText('1')
      s.resolve(ReadThread, RowBadgeMessage.MarkedRead())
      s.subscription(inbox, counted({ unread: 1, waiting: 1 })).expectNone()
      s.expect(pill).toHaveText('1')
      s.subscription(inbox, counted({ unread: 2, waiting: 1, readable: 1 }))
        .expectExact(ReadThread.make({ thread: 't1' }))
        .resolve(ReadThread, RowBadgeMessage.MarkedRead())
    }),
  )
})

describe("a thread row's counts", () => {
  // Council round 11 (codex-ask21): a question asked again in the thread counts once, as the Notifications page folds it.
  it('count a question asked again in its thread once, and an approval as waiting', () => {
    const rows = [asked('q1', 'Which style?'), asked('q2', 'Which style?'), asked('q3', 'Ship it?'), item('n1')]
    assert.deepStrictEqual(ThreadBadges.of(rows), [{ thread: 't1', unread: 3, waiting: 2, readable: 1 }])
  })

  // Council round 5 (codex-ask13): an answered ask left a "1" on its now idle thread.
  it('leave out an ask settled anywhere though its row stays unread, a read row and a row with no thread', () => {
    const rows = [
      { ...item('i1'), resolvedAt: 5 },
      { ...item('i2'), status: 'read' as const },
      { ...item('i3'), thread: null },
    ]
    assert.deepStrictEqual(ThreadBadges.of(rows), [])
  })
})
