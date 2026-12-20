import { NavigateListRows } from '@notrecode/web-plugin/list-keys'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type InboxItem, RepeatedAsks } from '../src/contracts.ts'
import { IslandEvents } from '@notrecode/web-plugin'
import Island, { InboxMessage, Load, NotificationInboxEvents, NotificationInboxNoDeps, RunAnswer } from '../src/ui/notifications.ts'
import { notificationsPanel } from '../src/ui-metadata.ts'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'

const holding = (className: string) => new RegExp(className.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u')

/**
 * The Notifications panel is the inbox plugin's own view (audit finding 3): the bell opens it as `notification-inbox`,
 * a panel kind this plugin contributes from its `./ui/notifications` island, so the page carries none of it while the
 * inbox is off.
 */

const empty = Locator.attr('id', 'inbox-empty')
const retry = Locator.attr('data-part', 'retry')

describe('the Notifications panel', () => {
  it('is the inbox plugin’s panel kind, drawn by its own island, counting its unread rows', () => {
    assert.deepInclude(notificationsPanel, { plugin: 'inbox', id: 'notification-inbox', multiple: false })
    assert.deepStrictEqual(notificationsPanel.source, { _tag: 'Island', module: '@notrecode/inbox/ui/notifications' })
    assert.deepStrictEqual(notificationsPanel.badge, {
      operation: 'inbox.counts',
      field: 'unread',
      watch: 'inbox.watch',
      dangerField: 'needsAction',
    })
    assert.strictEqual(Island.events, NotificationInboxEvents)
  })

  // Writing-plugins rule 7: two panels of the kind (two windows) keep their own read and their own failure.
  it.effect('two panels keep their own state: a failed read in one leaves the other empty', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      const second = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      first.resolve(Load, InboxMessage.LoadFailed({ message: 'The inbox could not be read.' }))
      second.resolve(Load, InboxMessage.Loaded({ items: [] }))
      first.expect(retry).toExist().expect(empty).toBeAbsent()
      second.expect(empty).toExist().expect(retry).toBeAbsent()
    }),
  )

  /** The one row of a question codex asked in "Docs style", as `inbox.list` hands it over. */
  const ask: InboxItem = {
    id: 'row-1',
    participant: { id: 'alice', kind: 'human', installation: null },
    thread: 'thread-1',
    runId: null,
    kind: 'needsApproval',
    needsYou: true,
    title: 'Which style should the docs use?',
    body: 'Which style should the docs use?\n- Concise: short pages\n- Detailed: every option',
    url: null,
    source: null,
    status: 'unread',
    createdAt: 0,
    updatedAt: 0,
    notification: {
      producer: 'agent-loop',
      kind: 'questions.asked',
      kindVersion: 1,
      eventId: 'q-1',
      severity: 'blocking',
      subject: { kind: 'question', id: 'q-1', thread: 'thread-1' },
      actions: [],
      groupKey: 'questions',
    },
    seenAt: null,
    archivedAt: null,
    snooze: null,
    expiresAt: null,
    resolvedAt: null,
    resolution: null,
    reason: 'codex asked you',
    actor: 'codex',
    threadTitle: 'Docs style',
    choices: [
      { label: 'Concise', command: 'questions.answer', input: { id: 'q-1', selected: ['Concise'] }, primary: false, quiet: false, hint: 'Short pages' },
      { label: 'Detailed', command: 'questions.answer', input: { id: 'q-1', selected: ['Detailed'] }, primary: false, quiet: false },
    ],
    answers: [
      { label: 'Skip', command: 'runs.approve', input: { runId: 'run-1' }, primary: false, quiet: true, hint: 'The agent continues without an answer' },
    ],
  }

  it.effect('an ask reads its question, then where and who asked, and answers in place with one choice, never a dumped body', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      s.resolve(Load, InboxMessage.Loaded({ items: [ask] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const row = Locator.attr('data-inbox-item', 'row-1')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'title'))).toHaveText('Which style should the docs use?')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'thread'))).toHaveText('Docs style')
      // Who asked is a muted fact of the meta line, not a link.
      s.expect(Locator.inside(row, Locator.attr('data-part', 'reason'))).toHaveText('codex asked you')
      s.expect(Locator.inside(row, Locator.tag('a'))).toBeAbsent()
      s.expect(Locator.inside(row, Locator.attr('data-part', 'evidence'))).toBeAbsent()
      s.expect(Locator.text('- Concise: short pages')).toBeAbsent()
      s.expect(Locator.inside(row, Locator.attr('data-part', 'choices'))).toHaveText('ConciseShort pagesDetailedSkip')
      // Codex-ask15: the page is titled once, with no helper line under it (the inbox's own term, the bell's word).
      s.expect(Locator.text('Notices and questions that wait for you.')).toBeAbsent()
      s.click(Locator.attr('data-choice', 'Concise'))
      s.expectHas(RunAnswer.make({ operation: 'questions.answer', input: { id: 'q-1', selected: ['Concise'] }, notice: '' }))
      s.resolve(RunAnswer, InboxMessage.Decided({ notice: '' }))
      s.resolve(Load, InboxMessage.Loaded({ items: [] }))
    }),
  )

  // Council round 12 (codex-ask22): an answered ask keeps its row and says what was decided there, not in a loose line
  // above the list; it no longer counts, and a refused answer gives the row its chips back.
  it.effect('an ask answered here keeps its row with its status in place of its chips, uncounted', () =>
    Effect.gen(function* () {
      const other: InboxItem = { ...ask, id: 'row-9', thread: 'thread-9', title: 'Group the changelog by?' }
      const s = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      s.resolve(Load, InboxMessage.Loaded({ items: [ask, other] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const row = Locator.attr('data-inbox-item', 'row-1')
      s.click(Locator.inside(row, Locator.attr('data-choice', 'Concise')))
      s.resolve(RunAnswer, InboxMessage.Decided({ notice: '' }))
      s.resolve(Load, InboxMessage.Loaded({ items: [other] }))
      s.expect(Locator.inside(row, Locator.attr('data-part', 'settled'))).toHaveText('✓ Answered · Concise')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'choices'))).toBeAbsent()
      s.expect(Locator.inside(row, Locator.attr('data-part', 'unread'))).toHaveAttribute('data-dot', 'read')
      s.expect(Locator.attr('role', 'status')).toHaveText('✓ Answered · Concise')
      s.expect(Locator.attr('data-panel-count')).toHaveAttribute('data-panel-count', '1')
      // The kept row stays where it was: first, above the one still waiting.
      s.expect(Locator.tag('ul')).toHaveText(/^Which style should the docs use\?.*Group the changelog by\?/u)
      s.click(Locator.inside(Locator.attr('data-inbox-item', 'row-9'), Locator.attr('data-answer', 'Skip')))
      s.resolve(RunAnswer, InboxMessage.Refused({ message: 'run-1 is not waiting' }))
      s.resolve(Load, InboxMessage.Loaded({ items: [other] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.expect(Locator.inside(Locator.attr('data-inbox-item', 'row-9'), Locator.attr('data-part', 'settled'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-inbox-item', 'row-9'), Locator.attr('data-choice', 'Concise'))).toExist()
    }),
  )

  // Codex-ask13: a chip keeps its hint under its label and says what a press does; the dot and who asks lead the row.
  it.effect('an ask chip keeps its hint under its label, names its answer to a reader with no tooltip, and the unread dot and avatar lead', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      s.resolve(Load, InboxMessage.Loaded({ items: [ask] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const concise = Locator.attr('data-choice', 'Concise')
      s.expect(Locator.inside(concise, Locator.attr('data-part', 'choice-label'))).toHaveText('Concise')
      s.expect(Locator.inside(concise, Locator.attr('data-part', 'choice-hint'))).toHaveText('Short pages')
      s.expect(Locator.inside(Locator.attr('data-choice', 'Detailed'), Locator.attr('data-part', 'choice-hint'))).toBeAbsent()
      // Council round 9 (codex-ask18): the chip already names its answer, so no bubble repeats it over the next row.
      s.expect(concise).toHaveAttribute('data-tip', false)
      s.expect(concise).toHaveAttribute('aria-label', 'Answer: Concise, Short pages')
      // Council round 7 (codex-ask16): the run card's choices and these chips are one style, the hint in the muted ink.
      s.expect(concise).toHaveAttribute('class', holding(buttonClasses.choice))
      s.expect(Locator.inside(concise, Locator.attr('data-part', 'choice-hint'))).toHaveAttribute('class', buttonClasses.choiceHint)
      const lead = Locator.inside(Locator.attr('data-inbox-item', 'row-1'), Locator.attr('data-part', 'lead'))
      s.expect(Locator.inside(lead, Locator.attr('data-part', 'unread'))).toExist()
      s.expect(Locator.inside(lead, Locator.attr('data-actor', 'codex'))).toHaveAttribute('data-maker', 'codex')
    }),
  )

  it.effect('the title of an ask opens its thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      s.resolve(Load, InboxMessage.Loaded({ items: [ask] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.click(Locator.inside(Locator.attr('data-inbox-item', 'row-1'), Locator.attr('data-part', 'title'))).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-1' } }),
      )
    }),
  )

  it.effect('a reply’s title opens its thread at the discussion here; in a new tab it opens the thread alone', () =>
    Effect.gen(function* () {
      const reply: InboxItem = {
        ...ask,
        id: 'reply-1',
        kind: 'replied',
        title: 'sam replied to your comment',
        body: 'a lock blocks the loop',
        notification: null,
        choices: [],
        answers: [],
        anchor: { kind: 'message', id: 'm1' },
      }
      const s = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      s.resolve(Load, InboxMessage.Loaded({ items: [reply] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const title = Locator.inside(Locator.attr('data-inbox-item', 'reply-1'), Locator.attr('data-part', 'title'))
      const pointer = { button: 0, shift: false, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }
      s.click(title).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-1' } }),
        IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId: 'm1' } }),
      )
      s.fire(title, 'click', { ...pointer, meta: true }).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-1', newTab: true, background: true } }),
      )
    }),
  )

  // Multiplayer M37: a mention or a reply names who wrote it, so its row leads with that person's picture once read,
  // and keeps its dot without one; an agent's mention keeps its look.
  it.effect('a mention or a reply leads with its writer’s picture once read, and its dot without one', () =>
    Effect.gen(function* () {
      const { actor: _actor, reason: _reason, ...plain } = ask
      const row = (id: string, kind: InboxItem['kind'], from: InboxItem['from']): InboxItem => ({
        ...plain,
        id,
        kind,
        title: `${id} for you`,
        body: '',
        notification: null,
        choices: [],
        answers: [],
        ...(from === undefined ? {} : { from }),
      })
      const sam = { id: 'sam', kind: 'human' as const, installation: 'did:key:zSam' }
      const lee = { id: 'lee', kind: 'human' as const, installation: null }
      const s = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      s.resolve(
        Load,
        InboxMessage.Loaded({
          items: [
            row('mention-1', 'mentioned', sam),
            row('reply-1', 'replied', lee),
            row('agent-1', 'mentioned', { id: 'claude', kind: 'agent', installation: null }),
            row('old-1', 'replied', undefined),
          ],
        }),
      )
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const people = [
        { id: 'sam', installation: 'did:key:zSam' },
        { id: 'lee', installation: null },
      ]
      const read = ProfilePictures.watch(people, pictures => InboxMessage.Faces({ pictures })).key
      assert.deepStrictEqual(s.subscriptions, ['notification-inbox:"unread"', read], 'one read for the people the rows name, never an agent')
      const inRow = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-inbox-item', id), locator)
      s.expect(inRow('mention-1', Locator.attr('data-part', 'photo'))).toBeAbsent()
      s.expect(inRow('mention-1', Locator.attr('data-part', 'mark'))).toExist()

      s.subscription(read, InboxMessage.Faces({ pictures: { [ProfilePictures.keyOf(sam)]: 'data:image/png;base64,AA==' } }))
      s.expect(inRow('mention-1', Locator.attr('data-part', 'photo'))).toHaveAttribute('src', 'data:image/png;base64,AA==')
      s.expect(inRow('mention-1', Locator.attr('data-part', 'unread'))).toExist()
      s.expect(inRow('reply-1', Locator.attr('data-part', 'photo'))).toBeAbsent()
      s.expect(inRow('agent-1', Locator.attr('data-part', 'photo'))).toBeAbsent()
      s.expect(inRow('old-1', Locator.attr('data-part', 'mark'))).toExist()
    }),
  )

  // Codex-ask12/13: the chips are the answer; Skip ends their row as a ghost button, its consequence in its tooltip,
  // and runs on one press, unconfirmed.
  it.effect('an ask with chips ends their row with a ghost Skip, its consequence in its tooltip, answered on one press', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      s.resolve(Load, InboxMessage.Loaded({ items: [ask] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const row = Locator.attr('data-inbox-item', 'row-1')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'answers'))).toBeAbsent()
      const skip = Locator.inside(Locator.inside(row, Locator.attr('data-part', 'choices')), Locator.attr('data-answer', 'Skip'))
      s.expect(skip).toHaveAttribute('data-answer-style', 'ghost')
      // At least 32 px on a desktop, as the card's Skip.
      s.expect(skip).toHaveAttribute('class', holding(buttonClasses.ghost))
      s.expect(Locator.attr('data-answer', 'Skip')).toHaveAttribute('data-tip', 'The agent continues without an answer')
      s.click(Locator.attr('data-answer', 'Skip'))
      s.expectHas(RunAnswer.make({ operation: 'runs.approve', input: { runId: 'run-1' }, notice: '' }))
      s.resolve(RunAnswer, InboxMessage.Decided({ notice: '' }))
      s.resolve(Load, InboxMessage.Loaded({ items: [] }))
      s.expect(Locator.inside(row, Locator.attr('data-part', 'settled'))).toHaveText('✓ Skipped')
    }),
  )

  // Council round 12 (codex-ask22): Skip's consequence is its tooltip only, Skip is the card's outlined button, and one dot
  // leads the row: the waiting colour while the ask waits, read or not.
  it.effect("an ask leads with one dot in the waiting colour, and Skip's consequence is its tooltip, not a line", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      s.resolve(Load, InboxMessage.Loaded({ items: [{ ...ask, status: 'read' }] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const row = Locator.attr('data-inbox-item', 'row-1')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'skip-hint'))).toBeAbsent()
      s.expect(Locator.inside(row, Locator.text('The agent continues without an answer'))).toBeAbsent()
      s.expect(Locator.inside(row, Locator.attr('data-part', 'waiting-badge'))).toBeAbsent()
      const dot = Locator.inside(Locator.inside(row, Locator.attr('data-part', 'lead')), Locator.attr('data-part', 'unread'))
      s.expect(dot).toHaveAttribute('data-dot', 'waiting')
      const settled = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      settled.resolve(Load, InboxMessage.Loaded({ items: [{ ...ask, status: 'read', resolvedAt: 5 }] }))
      settled.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      settled.expect(Locator.attr('data-part', 'unread')).toHaveAttribute('data-dot', 'read')
    }),
  )

  // Council round 11 (codex-ask20): an agent that asked the same question again in one thread is one row, counted.
  it.effect('two open asks of one question in one thread are one row, the newest, with a "2 asks" count beside its question', () =>
    Effect.gen(function* () {
      const again: InboxItem = { ...ask, id: 'row-2', createdAt: 660_000 }
      const elsewhere: InboxItem = { ...ask, id: 'row-3', thread: 'thread-2' }
      const s = yield* HtmlScene.make(NotificationInboxNoDeps, {})
      s.resolve(Load, InboxMessage.Loaded({ items: [ask, again, elsewhere] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.expect(Locator.attr('data-inbox-item', 'row-1')).toBeAbsent()
      const repeats = Locator.inside(Locator.attr('data-inbox-item', 'row-2'), Locator.attr('data-part', 'repeats'))
      s.expect(repeats).toHaveText('2 asks')
      s.expect(repeats).toHaveAttribute('data-tip', /^Asked 2 times, first .+ ago$/u)
      s.expect(Locator.inside(Locator.attr('data-inbox-item', 'row-2'), Locator.attr('data-part', 'meta'))).toHaveText(/^Docs style·codex asked you·[^·]+$/u)
      s.expect(Locator.inside(Locator.attr('data-inbox-item', 'row-2'), Locator.attr('data-part', 'repeats'))).toHaveAttribute('aria-label', 'Asked 2 times')
      s.expect(Locator.inside(Locator.attr('data-inbox-item', 'row-3'), Locator.attr('data-part', 'repeats'))).toBeAbsent()
    }),
  )

  it('collapses only open asks that share a thread and a question', () => {
    const notice: InboxItem = { ...ask, id: 'n-1', thread: null }
    const rows = RepeatedAsks.fold([
      ask,
      { ...ask, id: 'row-2', createdAt: 9 },
      { ...ask, id: 'row-3', title: 'Another question?' },
      notice,
      { ...notice, id: 'n-2' },
    ])
    assert.deepStrictEqual(
      rows.map(row => [row.item.id, row.repeats, row.firstAt]),
      [
        ['row-2', 2, 0],
        ['row-3', 1, 0],
        ['n-1', 1, 0],
        ['n-2', 1, 0],
      ],
    )
  })
})
