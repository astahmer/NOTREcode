import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Subscription } from '@effect/ui'
import type { AttentionItem } from '../src/contracts.ts'
import { Configure, MarkRead, RowBadgeMessage, RowBadgeNoDeps } from '../src/ui/row-badge.ts'
import { rowBadge } from '../src/ui-metadata.ts'

/**
 * The thread row's unread count (read aloud, no pill), owned by the inbox (audit finding 9): the thread list draws `thread.row.badges` and
 * knows nothing of the inbox. The behaviours the list had, one assertion each:
 *
 * 1. the pill counts the reader's unread rows about the row's thread, live, and says how many are unread;
 * 2. a thread open in a panel wears no pill;
 * 3. the thread the person picked in the list reads its rows, and every row that arrives while it stays picked;
 * 4. a row read anywhere else arrives as a removal and leaves the count.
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

/** The row's `inbox.watch`, keyed by its thread. */
const inbox = Subscription.keyOf('inbox', 't1')

const configured = (over: { readonly inPanel?: boolean; readonly selected?: boolean } = {}) =>
  RowBadgeMessage.Configured({ params: { threadId: 't1', inPanel: over.inPanel ?? false, selected: over.selected ?? false } })

const snapshot = (...ids: ReadonlyArray<string>) => RowBadgeMessage.Received({ event: { _tag: 'Snapshot', items: ids.map(item), cursor: 1 } })

describe('the inbox row badge', () => {
  it('is a thread.row.badges item the page loads from the inbox package', () => {
    assert.deepStrictEqual(rowBadge, {
      _tag: 'SlotItem',
      plugin: 'inbox',
      slot: 'thread.row.badges',
      id: 'inbox.row-badge',
      title: 'Unread notices',
      source: { _tag: 'Island', module: '@notrecode/inbox/ui/row-badge' },
    })
  })

  it.effect('counts the unread rows about its thread, and drops one read elsewhere', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowBadgeNoDeps, {})
      s.expectHas(Configure.make()).resolve(Configure, configured())
      s.expect(pill).toBeAbsent()
      s.subscription(inbox, snapshot('i1', 'i2'))
      // The count alone: `2 notified` left a 224 px sidebar row two letters of its title (dogfood 2026-12-04 #2).
      s.expect(pill).toHaveText('2')
      s.expect(pill).toHaveAttribute('aria-label', '2 unread')
      s.subscription(inbox, RowBadgeMessage.Received({ event: { _tag: 'Removed', id: 'i1', cursor: 2 } }))
      s.expect(pill).toHaveText('1')
      // An unpicked thread reads nothing itself.
      s.expectNone()
    }),
  )

  // Council round 11 (codex-ask21): a question asked again in the thread counts once, as the Notifications page folds it.
  it.effect('counts a question asked again in its thread once', () =>
    Effect.gen(function* () {
      const asked = (id: string, title: string) => ({
        ...item(id),
        kind: 'needsApproval' as const,
        title,
        notification: {
          producer: 'agent-loop',
          kind: 'questions.asked',
          kindVersion: 1,
          eventId: id,
          severity: 'blocking' as const,
          subject: { kind: 'question', id, thread: 't1' },
          actions: [],
          groupKey: 'questions',
        },
      })
      const s = yield* HtmlScene.make(RowBadgeNoDeps, {})
      s.expectHas(Configure.make()).resolve(Configure, configured())
      s.subscription(
        inbox,
        RowBadgeMessage.Received({
          event: { _tag: 'Snapshot', items: [asked('q1', 'Which style?'), asked('q2', 'Which style?'), asked('q3', 'Ship it?'), item('n1')], cursor: 1 },
        }),
      )
      s.expect(pill).toHaveText('3')
    }),
  )

  // Council round 5 (codex-ask13): an answered ask left a "1" on its now idle thread.
  it.effect('an ask settled anywhere leaves the count though its row stays unread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowBadgeNoDeps, {})
      s.resolve(Configure, configured())
      s.subscription(inbox, snapshot('i1'))
      s.expect(pill).toHaveText('1')
      s.subscription(inbox, RowBadgeMessage.Received({ event: { _tag: 'Upserted', item: { ...item('i1'), resolvedAt: 5 }, cursor: 2 } }))
      s.expect(pill).toBeAbsent()
      s.subscription(inbox, RowBadgeMessage.Received({ event: { _tag: 'Snapshot', items: [{ ...item('i2'), resolvedAt: 5 }], cursor: 3 } }))
      s.expect(pill).toBeAbsent()
    }),
  )

  it.effect('a thread open in a panel wears no pill', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowBadgeNoDeps, {})
      s.resolve(Configure, configured({ inPanel: true }))
      s.subscription(inbox, snapshot('i1'))
      s.expect(pill).toBeAbsent()
    }),
  )

  // Council round 12 (codex-ask22): the selected row lost its count on the phone while its question still waited.
  it.effect('an ask that waits keeps its count on the picked, open row and is not read by picking it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowBadgeNoDeps, {})
      s.resolve(Configure, configured({ inPanel: true, selected: true }))
      const ask = { ...item('a1'), kind: 'needsApproval' as const, needsYou: true }
      s.subscription(inbox, RowBadgeMessage.Received({ event: { _tag: 'Snapshot', items: [ask, item('i1')], cursor: 1 } }))
        .expectExact(MarkRead.make({ ids: ['i1'] }))
        .resolve(MarkRead, RowBadgeMessage.MarkedRead())
      s.expect(pill).toHaveText('1')
      s.subscription(inbox, RowBadgeMessage.Received({ event: { _tag: 'Upserted', item: { ...ask, resolvedAt: 5 }, cursor: 2 } })).expectNone()
      s.expect(pill).toBeAbsent()
    }),
  )

  it.effect('the picked thread reads the rows it holds, then each one that arrives', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowBadgeNoDeps, {})
      s.resolve(Configure, configured({ selected: true }))
      s.subscription(inbox, snapshot('i1', 'i2'))
        .expectExact(MarkRead.make({ ids: ['i1', 'i2'] }))
        .resolve(MarkRead, RowBadgeMessage.MarkedRead())
      // The read arrives as removals; a new row is read as it arrives, and only it.
      s.subscription(inbox, RowBadgeMessage.Received({ event: { _tag: 'Removed', id: 'i1', cursor: 2 } })).expectNone()
      s.subscription(inbox, RowBadgeMessage.Received({ event: { _tag: 'Upserted', item: item('i3'), cursor: 3 } }))
        .expectExact(MarkRead.make({ ids: ['i3'] }))
        .resolve(MarkRead, RowBadgeMessage.MarkedRead())
    }),
  )
})
