import { Subscription } from '@effect/ui'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Effect } from 'effect'
import type { InboxItem } from '../src/contracts.ts'
import { BellMessage, Configure, InboxBellNoDeps, Write } from '../src/ui/bell.ts'
import { notificationsLauncher } from '../src/ui-metadata.ts'

/**
 * The rail foot's bell as an inbox popover (owner round 11; Linear's and Notion's inbox): the pill counts the unread
 * For you and Needs action rows, never the agents' runs, a press lists For you, Needs action or Agents (multiplayer
 * M10) grouped by day, a row opens its thread and reads it, its hover actions read or archive it, and "Open in a tab"
 * opens the Notifications panel. The wide list is the kit's Menu, a child a scene does not run: `childEmit` stands in for
 * its open and its pick; `plugins/inbox/test/inbox-popover.system.test.ts` presses it.
 */

/** The moment the list was read: noon on a fixed day, so Today and Yesterday never straddle a test's midnight. */
const now = new Date(2026, 11, 3, 12, 0).getTime()

const item = (over: Partial<InboxItem> & Pick<InboxItem, 'id'>): InboxItem => ({
  participant: { id: 'local', kind: 'human', installation: null },
  thread: 't1',
  runId: null,
  kind: 'finished',
  needsYou: false,
  title: 'Run finished',
  body: 'All checks passed',
  url: null,
  source: null,
  status: 'unread',
  createdAt: now,
  updatedAt: now,
  notification: null,
  seenAt: null,
  archivedAt: null,
  snooze: null,
  expiresAt: null,
  resolvedAt: null,
  resolution: null,
  ...over,
})

const rows = [
  { item: item({ id: 'n1', kind: 'needsApproval', needsYou: true, title: 'Approve fs.write' }), threadTitle: 'Fix the login page' },
  { item: item({ id: 'n2', status: 'read', updatedAt: now - 86_400_000 - 60_000, createdAt: now - 86_400_000 - 60_000 }), threadTitle: 'Release notes' },
]

/** The live reads by their key: the counts, and the open list of one filter; `asked` counts the reads a person's action asked for. */
const countsKey = (asked = 0) => Subscription.keyOf('inbox-counts', asked)
const listKey = (filter: string, asked = 0) => Subscription.keyOf('inbox-list', [filter, asked])

const opened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'open-notifications' })

const mounted = (compact: boolean) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(InboxBellNoDeps, {})

    return s
      .resolve(Configure, BellMessage.Configured({ compact }))
      .subscription(countsKey(), BellMessage.Counted({ unread: 5, forYou: 2, needsAction: 1, agents: 2, badge: 3, badgeTabs: ['for-you', 'needs-action'] }))
  })

describe('the inbox bell', () => {
  it('is the rail foot island the page loads from the inbox package', () => {
    assert.deepStrictEqual(notificationsLauncher.source, { _tag: 'Island', module: '@notrecode/inbox/ui/bell' })
    assert.strictEqual(notificationsLauncher.slot, 'shell.rail-foot')
  })

  it.effect('wears what waits on the person, in danger while something needs the person', () =>
    Effect.gen(function* () {
      const s = yield* mounted(true)
      // The server's number (`badge`: For you 2 + Needs action 1), not the 5 unread rows: the two finished turns wait in
      // Agents and keep their own count there.
      s.expect(Locator.attr('data-badge', 'open-notifications')).toHaveText('3')
      s.expect(Locator.attr('data-badge', 'open-notifications')).toHaveAttribute('data-tone', 'danger')
      s.expect(Locator.attr('id', 'open-notifications')).toHaveAttribute('aria-label', 'Notifications, 3 waiting')
      const quiet = (yield* HtmlScene.make(InboxBellNoDeps, {}))
        .resolve(Configure, BellMessage.Configured({ compact: true }))
        .subscription(countsKey(), BellMessage.Counted({ unread: 0, forYou: 0, needsAction: 0, agents: 0, badge: 0, badgeTabs: ['for-you', 'needs-action'] }))
      quiet.expect(Locator.attr('data-badge', 'open-notifications')).toBeAbsent()
      quiet.expect(Locator.attr('id', 'open-notifications')).toHaveAttribute('aria-label', 'Notifications')
    }),
  )

  // Owner 2026-12-22: "i still see the badge counts being affected by agents notifs (idc) (tho we can make it
  // configurable but for me personally i dont want this to count)". The Agents tab keeps its own count; the pill does not.
  it.effect('draws no pill for unread agents’ runs, which keep their tab count, and counts them again when the server says everything', () =>
    Effect.gen(function* () {
      const agentsOnly = (yield* HtmlScene.make(InboxBellNoDeps, {}))
        .resolve(Configure, BellMessage.Configured({ compact: true }))
        .subscription(countsKey(), BellMessage.Counted({ unread: 4, forYou: 0, needsAction: 0, agents: 4, badge: 0, badgeTabs: ['for-you', 'needs-action'] }))
      agentsOnly.expect(Locator.attr('data-badge', 'open-notifications')).toBeAbsent()
      agentsOnly.expect(Locator.attr('id', 'open-notifications')).toHaveAttribute('aria-label', 'Notifications')
      agentsOnly.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows, now }))
      agentsOnly.expect(Locator.attr('data-inbox-filter', 'agents')).toHaveText('Agents4')

      const everything = (yield* HtmlScene.make(InboxBellNoDeps, {}))
        .resolve(Configure, BellMessage.Configured({ compact: true }))
        .subscription(
          countsKey(),
          BellMessage.Counted({ unread: 4, forYou: 0, needsAction: 0, agents: 4, badge: 4, badgeTabs: ['for-you', 'needs-action', 'agents'] }),
        )
      everything.expect(Locator.attr('data-badge', 'open-notifications')).toHaveText('4')
      everything.expect(Locator.attr('data-badge', 'open-notifications')).toHaveAttribute('data-tone', 'accent')
      everything.expect(Locator.attr('id', 'open-notifications')).toHaveAttribute('aria-label', 'Notifications, 4 waiting')
    }),
  )

  it.effect('lists For you by day with an unread dot, reads or archives a row, and switches to Needs action and Agents with their counts', () =>
    Effect.gen(function* () {
      const s = yield* mounted(true)
      s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows, now }))
      s.expect(Locator.attr('data-inbox-day', 'Today')).toExist()
      s.expect(Locator.attr('data-inbox-day', 'Yesterday')).toExist()
      s.expect(Locator.attr('data-inbox-row', 'n1')).toHaveText(/Approve fs\.writeFix the login page/u)
      s.expect(Locator.attr('aria-label', 'Unread')).toHaveCount(1)
      s.click(Locator.attr('data-inbox-read', 'n1')).resolve(Write, BellMessage.Done())
      s.click(Locator.attr('data-inbox-archive', 'n2')).resolve(Write, BellMessage.Done())
      s.expect(Locator.attr('data-inbox-row', 'n2')).toBeAbsent()
      s.expect(Locator.attr('data-inbox-filter', 'for-you')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-inbox-filter', 'for-you')).toHaveText('For you2')
      s.expect(Locator.attr('data-inbox-filter', 'needs-action')).toHaveText('Needs action')
      s.expect(Locator.attr('data-inbox-filter', 'agents')).toHaveText('Agents2')
      s.click(Locator.attr('data-inbox-filter', 'needs-action')).subscription(listKey('needs-action'), BellMessage.Listed({ rows: rows.slice(0, 1), now }))
      s.expect(Locator.attr('data-inbox-filter', 'needs-action')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-inbox-row', 'n1')).toExist()
      s.click(Locator.attr('data-inbox-filter', 'agents')).subscription(listKey('agents'), BellMessage.Listed({ rows: [], now }))
      s.expect(Locator.text('No finished turns.')).toExist()
      s.click(Locator.attr('data-inbox-read-all')).resolve(Write, BellMessage.Done())
    }),
  )

  it.effect(
    'Mark read and Mark all read flip the rows and the badge before the write answers, and a failed write counts again and says so (owner 2026-12-19)',
    () =>
      Effect.gen(function* () {
        const s = yield* mounted(true)
        s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows, now }))
        s.click(Locator.attr('data-inbox-read', 'n1'))
        s.expect(Locator.attr('aria-label', 'Unread')).toHaveCount(0)
        // The approval waited in Needs action, one of the tabs the badge counts: 3 waiting drops to 2.
        s.expect(Locator.attr('data-badge', 'open-notifications')).toHaveText('2')
        s.expect(Locator.attr('data-inbox-filter', 'needs-action')).toHaveText('Needs action')
        s.resolve(Write, BellMessage.Unwritten({ message: 'The inbox is locked. Try again, or open the Notifications panel.' })).subscription(
          countsKey(1),
          BellMessage.Counted({ unread: 5, forYou: 2, needsAction: 1, agents: 2, badge: 3, badgeTabs: ['for-you', 'needs-action'] }),
        )
        s.expect(Locator.attr('data-badge', 'open-notifications')).toHaveText('3')
        s.expect(Locator.attr('role', 'alert')).toHaveText(/The inbox is locked\./u)
        // The open list is read again too, and the refusal stays above the rows that were not written.
        s.subscription(listKey('for-you', 1), BellMessage.Listed({ rows, now }))
        s.expect(Locator.attr('aria-label', 'Unread')).toHaveCount(1)
        s.expect(Locator.attr('role', 'alert')).toHaveText(/The inbox is locked\./u)
        s.click(Locator.attr('data-inbox-filter', 'needs-action')).subscription(listKey('needs-action', 1), BellMessage.Listed({ rows: rows.slice(0, 1), now }))
        s.expect(Locator.attr('aria-label', 'Unread')).toHaveCount(1)
        s.click(Locator.attr('data-inbox-read-all'))
        s.expect(Locator.attr('aria-label', 'Unread')).toHaveCount(0)
        s.expect(Locator.attr('data-badge', 'open-notifications')).toBeAbsent()
        s.resolve(Write, BellMessage.Done())
      }),
  )

  it.effect('a day heading reads that day’s unread rows, and only a day with some wears it (owner 2026-12-17)', () =>
    Effect.gen(function* () {
      const s = yield* mounted(true)
      const today = [
        ...rows.slice(0, 1),
        { item: item({ id: 'n3', title: 'Run failed', kind: 'failed', updatedAt: now - 60_000, createdAt: now - 60_000 }), threadTitle: null },
        { item: item({ id: 'n4', status: 'read', updatedAt: now - 120_000, createdAt: now - 120_000 }), threadTitle: null },
      ]
      s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows: [...today, ...rows.slice(1)], now }))
      s.expect(Locator.attr('data-inbox-read-day', 'Yesterday')).toBeAbsent()
      s.expect(Locator.attr('data-inbox-read-day', 'Today')).toHaveAttribute('aria-label', 'Mark Today read')
      s.click(Locator.attr('data-inbox-read-day', 'Today'))
      s.expectExact(Write.make({ write: 'read', ids: ['n1', 'n3'] })).resolve(Write, BellMessage.Done())
    }),
  )

  it.effect('a row that waits on the person says why under its thread, in one sentence; the others do not', () =>
    Effect.gen(function* () {
      const s = yield* mounted(true)
      const body = 'This project has other settings than this server, so this turn was not started here. Run it from the project folder: `notre runs resume r1`'
      const held = { item: item({ id: 'h1', kind: 'needsApproval', needsYou: true, title: 'Turn waits for you', body }), threadTitle: 'Checkout' }
      s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows: [held, ...rows.slice(1)], now }))
      const why = (id: string) => Locator.inside(Locator.attr('data-inbox-row', id), Locator.attr('data-part', 'why'))
      s.expect(why('h1')).toHaveText('This project has other settings than this server, so this turn was not started here.')
      s.expect(why('n2')).toBeAbsent()
    }),
  )

  it.effect('a row opens its thread and reads it; Open in a tab opens the Notifications panel', () =>
    Effect.gen(function* () {
      const s = yield* mounted(true)
      s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows, now }))
      s.childEmit(Menu, 'inbox-menu', MenuEvents.Picked({ value: 'n1' }))
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }))
        .resolve(Write, BellMessage.Done())
      s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows, now }))
      s.childEmit(Menu, 'inbox-menu', MenuEvents.Picked({ value: 'open-tab' })).emitted(IslandEvents.OpenPanel({ kind: 'notification-inbox', params: {} }))
    }),
  )

  it.effect('a notice of no thread that names a Settings section opens that section', () =>
    Effect.gen(function* () {
      const s = yield* mounted(true)
      const input = { section: 'plugin:ai-accounts.accounts' }
      const answers = [{ label: 'Open Settings', command: 'page.settings.section', input, primary: true, quiet: false }]
      const notices = [{ item: item({ id: 's1', kind: 'notification', thread: null, title: 'Claude Home is signed out', answers }), threadTitle: null }]
      s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows: notices, now }))
      s.childEmit(Menu, 'inbox-menu', MenuEvents.Picked({ value: 's1' }))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input }))
        .resolve(Write, BellMessage.Done())
    }),
  )

  it.effect('a notice shows its kind’s icon and word, a colour only when it is pressing, its age, and its one step as a button', () =>
    Effect.gen(function* () {
      const input = { section: 'plugin:ai-accounts.accounts' }
      const answers = [{ label: 'Sign in…', command: 'page.settings.section', input, primary: true, quiet: false }]
      const look = { icon: 'key', label: 'Sign-in' } as const
      const notice = (urgency?: 'warning' | 'danger'): InboxItem['notification'] => ({
        producer: 'fixture',
        kind: 'fixture.signal',
        kindVersion: 1,
        eventId: 'e1',
        severity: 'info',
        ...(urgency === undefined ? {} : { urgency }),
        subject: { kind: 'account', id: 'a1' },
        actions: [],
        groupKey: 'fixture',
      })
      const of = (over: Partial<InboxItem> & Pick<InboxItem, 'id'>) => ({ item: item({ kind: 'notification', thread: null, ...over }), threadTitle: null })
      const notices = [
        of({ id: 'ended', look, answers, notification: notice('danger'), title: 'Claude Work is signed out', updatedAt: now - 5 * 60_000 }),
        of({ id: 'soon', look, answers, notification: notice('warning'), title: 'Sign in to Claude Home again' }),
        of({ id: 'plain', body: '', notification: notice(), title: 'High tide' }),
      ]
      const inRow = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-inbox-row', id), locator)
      const mark = (id: string) => inRow(id, Locator.attr('data-part', 'kind'))
      for (const compact of [true, false]) {
        const s = yield* mounted(compact)
        if (compact) s.childEmit(Menu, 'inbox-menu', opened)
        else s.click(Locator.attr('id', 'open-notifications'))
        s.subscription(listKey('for-you'), BellMessage.Listed({ rows: notices, now }))
        s.expect(mark('ended')).toHaveAttribute('aria-label', 'Sign-in')
        s.expect(mark('ended')).toHaveAttribute('data-tone', 'danger')
        s.expect(inRow('ended', Locator.attr('data-icon', 'key'))).toExist()
        s.expect(Locator.attr('data-inbox-row', 'ended')).toHaveText(/5m/u)
        s.expect(mark('soon')).toHaveAttribute('data-tone', 'warning')
        // Nobody declared a look for this one: a bell, a plain word, no colour and no button.
        s.expect(mark('plain')).toHaveAttribute('data-tone', 'neutral')
        s.expect(inRow('plain', Locator.attr('data-icon', 'bell'))).toExist()
        s.expect(Locator.attr('data-inbox-row', 'plain')).toHaveText(/Notification/u)
        s.expect(Locator.attr('data-inbox-step', 'plain')).toBeAbsent()
        // The button is the row's step itself, and stands beside the row's press.
        s.expect(inRow('soon', Locator.attr('data-inbox-step', 'soon'))).toBeAbsent()
        s.expect(Locator.attr('data-inbox-step', 'soon')).toHaveText('Sign in…')
        s.click(Locator.attr('data-inbox-step', 'soon'))
          .emitted(IslandEvents.RunCommand({ command: 'settings.section', input }))
          .resolve(Write, BellMessage.Done())
      }
    }),
  )

  it.effect('a reply’s row opens its thread at the discussion: the message or tool call it hangs on comes into view', () =>
    Effect.gen(function* () {
      const s = yield* mounted(true)
      const replies = [
        {
          item: item({ id: 'r1', kind: 'replied', needsYou: false, title: 'sam replied to your comment', anchor: { kind: 'message', id: 'm1' } }),
          threadTitle: 'Review',
        },
        {
          item: item({ id: 'r2', kind: 'replied', needsYou: false, title: 'sam replied to your comment', anchor: { kind: 'toolCall', id: 'call-1' } }),
          threadTitle: 'Review',
        },
      ]
      s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows: replies, now }))
      s.expect(Locator.inside(Locator.attr('data-inbox-row', 'r1'), Locator.attr('aria-label', 'Replied'))).toHaveText('↩')
      s.childEmit(Menu, 'inbox-menu', MenuEvents.Picked({ value: 'r1' }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
          IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId: 'm1' } }),
        )
        .resolve(Write, BellMessage.Done())
      s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows: replies, now }))
      s.childEmit(Menu, 'inbox-menu', MenuEvents.Picked({ value: 'r2' }))
        .emitted(
          IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }),
          IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: 'call-1' } }),
        )
        .resolve(Write, BellMessage.Done())
    }),
  )

  // Multiplayer M41: the bell's rows lead with the writer's picture as the Notifications panel's do (M37), read only
  // while the list is open, so a closed bell reads no profile; an agent and a row without its writer keep their mark.
  it.effect('a mention or a reply leads with its writer’s picture once read, while the list is open, on the rail and the phone', () =>
    Effect.gen(function* () {
      const sam = { id: 'sam', kind: 'human' as const, installation: 'did:key:zSam' }
      const lee = { id: 'lee', kind: 'human' as const, installation: null }
      const written = [
        { item: item({ id: 'm1', kind: 'mentioned', needsYou: false, title: 'sam mentioned you', from: sam }), threadTitle: 'Review' },
        { item: item({ id: 'r1', kind: 'replied', needsYou: false, title: 'lee replied to your comment', from: lee }), threadTitle: 'Review' },
        {
          item: item({
            id: 'a1',
            kind: 'mentioned',
            needsYou: false,
            title: 'claude mentioned you',
            from: { id: 'claude', kind: 'agent', installation: null },
          }),
          threadTitle: 'Review',
        },
        { item: item({ id: 'o1', kind: 'replied', needsYou: false, title: 'someone replied' }), threadTitle: 'Review' },
      ]
      const people = [
        { id: 'sam', installation: 'did:key:zSam' },
        { id: 'lee', installation: null },
      ]
      const read = ProfilePictures.watch(people, pictures => BellMessage.Faces({ pictures })).key
      const picture = 'data:image/png;base64,AA=='
      const inRow = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-inbox-row', id), locator)
      for (const compact of [true, false]) {
        const s = yield* mounted(compact)
        assert.notInclude(s.subscriptions, read, 'a closed bell reads no profile')
        if (compact) s.childEmit(Menu, 'inbox-menu', opened)
        else s.click(Locator.attr('id', 'open-notifications'))
        s.subscription(listKey('for-you'), BellMessage.Listed({ rows: written, now }))
        assert.include(s.subscriptions, read, 'one read for the people the rows name, never an agent')
        s.expect(inRow('m1', Locator.attr('data-part', 'photo'))).toBeAbsent()
        s.expect(inRow('m1', Locator.attr('data-part', 'kind'))).toExist()
        s.subscription(read, BellMessage.Faces({ pictures: { [ProfilePictures.keyOf(sam)]: picture } }))
        s.expect(inRow('m1', Locator.attr('data-part', 'photo'))).toHaveAttribute('src', picture)
        s.expect(inRow('m1', Locator.attr('data-part', 'kind'))).toBeAbsent()
        s.expect(inRow('r1', Locator.attr('data-part', 'photo'))).toBeAbsent()
        s.expect(inRow('a1', Locator.attr('data-part', 'kind'))).toExist()
        s.expect(inRow('o1', Locator.attr('data-part', 'kind'))).toExist()
      }
    }),
  )

  it.effect('a failed read says so and how to retry; an empty inbox says it is caught up', () =>
    Effect.gen(function* () {
      const s = yield* mounted(true)
      const alert = Locator.attr('role', 'alert')
      const retry = HtmlLocator.role('button', { name: 'Retry' })
      s.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Failed({ message: 'the inbox is locked' }))
      s.expect(alert).toHaveText(/^Couldn’t read your notifications\.\s*The inbox is locked\./u)
      s.expect(alert).toHaveAttribute('data-tone', 'danger')
      s.click(retry).subscription(listKey('for-you', 1), BellMessage.Listed({ rows, now }))
      s.expect(alert).toBeAbsent()
      // A read that fails later keeps the rows of the one before it, under what went wrong.
      s.subscription(listKey('for-you', 1), BellMessage.Failed({ message: 'the inbox is locked' }))
      s.expect(alert).toHaveText(/Couldn’t refresh\. This list may be old\./u)
      s.expect(alert).toHaveAttribute('data-tone', 'warning')
      s.expect(Locator.attr('data-inbox-row', 'n1')).toExist()
      const empty = yield* mounted(true)
      empty.childEmit(Menu, 'inbox-menu', opened).subscription(listKey('for-you'), BellMessage.Listed({ rows: [], now }))
      empty.expect(Locator.text('You’re all caught up.')).toExist()
    }),
  )

  it.effect('the phone menu row opens the inbox as a sheet, and Escape closes it', () =>
    Effect.gen(function* () {
      const s = yield* mounted(false)
      s.click(Locator.attr('id', 'open-notifications')).subscription(listKey('for-you'), BellMessage.Listed({ rows, now }))
      s.expect(Locator.attr('data-inbox-popover')).toHaveAttribute('role', 'dialog')
      s.click(Locator.attr('data-inbox-row', 'n2')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }))
      s.expect(Locator.attr('data-inbox-popover')).toBeAbsent()
      s.click(Locator.attr('id', 'open-notifications')).subscription(listKey('for-you'), BellMessage.Listed({ rows, now }))
      s.fireDocument('keydown', { key: 'Escape' })
      s.expect(Locator.attr('data-inbox-popover')).toBeAbsent()
    }),
  )
})
