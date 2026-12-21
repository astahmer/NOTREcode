import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { PanelBadges } from '../src/ui.ts'
import { UiContribution } from '../src/ui-contribution.ts'

/** A panel kind's count pill (`PanelKind.badge`): its declaration decodes, and the page reads the count it names. */

const notifications = {
  _tag: 'PanelKind',
  plugin: 'inbox',
  id: 'notification-inbox',
  title: 'Notifications',
  badge: { operation: 'inbox.counts', field: 'unread', watch: 'inbox.watch', tone: 'accent' },
  source: { _tag: 'Island', module: '@notrecode/inbox/ui/inbox' },
} as const

const decode = Schema.decodeUnknownExit(UiContribution)

describe('PanelBadge', () => {
  it('is part of a panel kind any client decodes; a field that is not a dotted path, an empty query or an unknown tone is refused', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(notifications), notifications)
    assert.strictEqual(decode({ ...notifications, badge: { operation: 'reviews.list', input: { status: 'pending' } } })._tag, 'Success')
    assert.strictEqual(decode({ ...notifications, badge: { ...notifications.badge, field: 'unread..count' } })._tag, 'Failure')
    assert.strictEqual(decode({ ...notifications, badge: { ...notifications.badge, operation: '' } })._tag, 'Failure')
    assert.strictEqual(decode({ ...notifications, badge: { ...notifications.badge, tone: 'warning' } })._tag, 'Failure')
  })

  it('counts the whole number the field names, a list by its rows, and nothing for anything else', () => {
    assert.strictEqual(PanelBadges.countOf({ unread: 3, needsYou: 1 }, 'unread'), 3)
    assert.strictEqual(PanelBadges.countOf({ requests: [{ id: 'a' }, { id: 'b' }], lastExpired: null }, 'requests'), 2)
    assert.strictEqual(PanelBadges.countOf([{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }], undefined), 3, 'no field: the answer itself')
    assert.strictEqual(PanelBadges.countOf({ queue: { waiting: 4 } }, 'queue.waiting'), 4, 'a dotted path')
    assert.strictEqual(PanelBadges.countOf(5, undefined), 5)
    assert.strictEqual(PanelBadges.countOf({ unread: 3 }, 'missing'), 0, 'a missing field counts none')
    assert.strictEqual(PanelBadges.countOf({ unread: 'many' }, 'unread'), 0, 'a word is not a count')
    assert.strictEqual(PanelBadges.countOf({ unread: -2 }, 'unread'), 0)
    assert.strictEqual(PanelBadges.countOf({ unread: 1.5 }, 'unread'), 0)
    assert.strictEqual(PanelBadges.countOf([1, 2], 'length'), 0, 'a list has no fields to walk into')
  })

  // Owner 2026-12-17: the Update rail item counted only revisions to fetch, never the ones a restart would run.
  it('draws its own count in its tone, and only at 0 the otherwise count in the otherwise tone', () => {
    const update = { operation: 'installation.updates', field: 'behind', otherwise: { field: 'restart', tone: 'success' } } as const
    assert.deepStrictEqual(PanelBadges.pillOf({ behind: 2, restart: 3 }, update), { count: 2, tone: 'accent' })
    assert.deepStrictEqual(PanelBadges.pillOf({ behind: 0, restart: 3 }, update), { count: 3, tone: 'success' })
    assert.deepStrictEqual(PanelBadges.pillOf({ behind: 0, restart: 0 }, update), { count: 0, tone: 'success' })
    assert.deepStrictEqual(PanelBadges.pillOf({ behind: 0, restart: 3 }, { operation: 'installation.updates', field: 'behind' }), { count: 0, tone: 'accent' })
    assert.strictEqual(decode({ ...notifications, badge: { ...notifications.badge, otherwise: { field: 'restart', tone: 'success' } } })._tag, 'Success')
    assert.strictEqual(decode({ ...notifications, badge: { ...notifications.badge, otherwise: { field: 'restart' } } })._tag, 'Failure')
  })
})
