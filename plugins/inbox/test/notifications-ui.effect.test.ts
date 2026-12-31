import { Subscription } from '@effect/ui'
import { NavigateListRows } from '@notrecode/web-plugin/list-keys'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type InboxItem, RepeatedAsks } from '../src/contracts.ts'
import { IslandEvents } from '@notrecode/web-plugin'
import Island, { DecideCall, InboxMessage, NotificationInboxEvents, NotificationInboxNoDeps, panelDrawn, RunAnswer, Write } from '../src/ui/notifications.ts'
import { RepeatedRows } from '../src/ui/inbox-rows.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { notificationsPanel } from '../src/ui-metadata.ts'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'

/** The rows' live read by its key: one view; `asked` counts the reads a person's action asked for. */
const readKey = (view = 'for-you', asked = 0) => Subscription.keyOf('notification-inbox', [view, asked])

/** The panel on screen, as it opens. */
const openPanel = Effect.map(HtmlScene.make(NotificationInboxNoDeps, {}), s => s.expectMount(panelDrawn))

const holding = (className: string) => new RegExp(className.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u')

/**
 * The Notifications panel is the inbox plugin's own view (audit finding 3): the bell opens it as `notification-inbox`,
 * a panel kind this plugin contributes from its `./ui/notifications` island, so the page carries none of it while the
 * inbox is off.
 */

const empty = Locator.attr('id', 'inbox-empty')
const retry = HtmlLocator.role('button', { name: 'Retry' })

describe('the Notifications panel', () => {
  it('is the inbox plugin’s panel kind, drawn by its own island, drawing what waits on the person', () => {
    assert.deepInclude(notificationsPanel, { plugin: 'inbox', id: 'notification-inbox', multiple: false })
    assert.deepStrictEqual(notificationsPanel.source, { _tag: 'Island', module: '@notrecode/inbox/ui/notifications' })
    // The pill draws the number the server counts (`inbox.badge`), never every unread row: the agents' runs keep their tab.
    assert.deepStrictEqual(notificationsPanel.badge, {
      operation: 'inbox.counts',
      field: 'badge',
      watch: 'inbox.changes',
      watchSnapshot: false,
      dangerField: 'needsAction',
    })
    assert.strictEqual(Island.events, NotificationInboxEvents)
  })

  // Writing-plugins rule 7: two panels of the kind (two windows) keep their own read and their own failure.
  it.effect('two panels keep their own state: a failed read in one leaves the other empty', () =>
    Effect.gen(function* () {
      const first = yield* openPanel
      const second = yield* openPanel
      first.subscription(readKey(), InboxMessage.LoadFailed({ message: 'The inbox could not be read.' }))
      second.subscription(readKey(), InboxMessage.Loaded({ items: [] }))
      first.expect(retry).toExist().expect(empty).toBeAbsent()
      second.expect(empty).toExist().expect(retry).toBeAbsent()
      // Another tab and a panel put away are one panel's own too.
      first.click(Locator.attr('data-inbox-view', 'agents')).mounted(panelDrawn, false)
      assert.deepStrictEqual(first.subscriptions, [], 'a panel nobody sees reads nothing')
      assert.deepStrictEqual(second.subscriptions, ['phoneListOrder', readKey()])
      first.mounted(panelDrawn, true)
      assert.deepStrictEqual(first.subscriptions, ['phoneListOrder', readKey('agents')], 'shown again, it reads its own tab')
    }),
  )

  it.effect('a read that fails later keeps the rows on screen under what went wrong, and Retry reads at once', () =>
    Effect.gen(function* () {
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [ask] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.subscription(readKey(), InboxMessage.LoadFailed({ message: 'The inbox could not be read.' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/Couldn’t refresh\. This list may be old\./u)
      s.expect(Locator.attr('data-inbox-item', 'row-1')).toExist()
      s.click(retry)
      assert.include(s.subscriptions, readKey('for-you', 1))
      s.subscription(readKey('for-you', 1), InboxMessage.Loaded({ items: [ask] }))
      s.expect(retry).toBeAbsent().expect(Locator.attr('data-inbox-item', 'row-1')).toExist()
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
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [ask] }))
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
      s.expect(Locator.text('Notifications and questions that wait for you.')).toBeAbsent()
      s.click(Locator.attr('data-choice', 'Concise'))
      s.expectHas(RunAnswer.make({ operation: 'questions.answer', input: { id: 'q-1', selected: ['Concise'] }, notice: '' }))
      s.resolve(RunAnswer, InboxMessage.Decided({ notice: '' }))
      s.subscription(readKey('for-you', 1), InboxMessage.Loaded({ items: [] }))
    }),
  )

  // Council round 12 (codex-ask22): an answered ask keeps its row and says what was decided there, not in a loose line
  // above the list; it no longer counts, and a refused answer gives the row its chips back.
  it.effect('an ask answered here keeps its row with its status in place of its chips, uncounted', () =>
    Effect.gen(function* () {
      const other: InboxItem = { ...ask, id: 'row-9', thread: 'thread-9', title: 'Group the changelog by?' }
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [ask, other] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const row = Locator.attr('data-inbox-item', 'row-1')
      s.click(Locator.inside(row, Locator.attr('data-choice', 'Concise')))
      s.resolve(RunAnswer, InboxMessage.Decided({ notice: '' }))
      s.subscription(readKey('for-you', 1), InboxMessage.Loaded({ items: [other] }))
      s.expect(Locator.inside(row, Locator.attr('data-part', 'settled'))).toHaveText('✓ Answered · Concise')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'choices'))).toBeAbsent()
      s.expect(Locator.inside(row, Locator.attr('data-part', 'unread'))).toHaveAttribute('data-dot', 'read')
      s.expect(Locator.attr('role', 'status')).toHaveText('✓ Answered · Concise')
      s.expect(Locator.attr('data-panel-count')).toHaveAttribute('data-panel-count', '1')
      // The kept row stays where it was: first, above the one still waiting.
      s.expect(Locator.tag('ul')).toHaveText(/^Which style should the docs use\?.*Group the changelog by\?/u)
      s.click(Locator.inside(Locator.attr('data-inbox-item', 'row-9'), Locator.attr('data-answer', 'Skip')))
      s.resolve(RunAnswer, InboxMessage.Refused({ message: 'run-1 is not waiting' }))
      s.subscription(readKey('for-you', 2), InboxMessage.Loaded({ items: [other] }))
      s.expect(Locator.inside(Locator.attr('data-inbox-item', 'row-9'), Locator.attr('data-part', 'settled'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-inbox-item', 'row-9'), Locator.attr('data-choice', 'Concise'))).toExist()
    }),
  )

  // Codex-ask13: a chip keeps its hint under its label and says what a press does; the dot and who asks lead the row.
  it.effect('an ask chip keeps its hint under its label, names its answer to a reader with no tooltip, and the unread dot and avatar lead', () =>
    Effect.gen(function* () {
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [ask] }))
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
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [ask] }))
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
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [reply] }))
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
      const s = yield* openPanel
      s.subscription(
        readKey(),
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
      assert.deepStrictEqual(s.subscriptions, ['phoneListOrder', readKey(), read], 'one read for the people the rows name, never an agent')
      const inRow = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-inbox-item', id), locator)
      s.expect(inRow('mention-1', Locator.attr('data-part', 'photo'))).toBeAbsent()
      s.expect(inRow('mention-1', Locator.attr('data-part', 'kind'))).toExist()

      s.subscription(read, InboxMessage.Faces({ pictures: { [ProfilePictures.keyOf(sam)]: 'data:image/png;base64,AA==' } }))
      s.expect(inRow('mention-1', Locator.attr('data-part', 'photo'))).toHaveAttribute('src', 'data:image/png;base64,AA==')
      s.expect(inRow('mention-1', Locator.attr('data-part', 'unread'))).toExist()
      s.expect(inRow('reply-1', Locator.attr('data-part', 'photo'))).toBeAbsent()
      s.expect(inRow('agent-1', Locator.attr('data-part', 'photo'))).toBeAbsent()
      s.expect(inRow('old-1', Locator.attr('data-part', 'kind'))).toExist()
    }),
  )

  // Codex-ask12/13: the chips are the answer; Skip ends their row as a ghost button, its consequence in its tooltip,
  // and runs on one press, unconfirmed.
  it.effect('an ask with chips ends their row with a ghost Skip, its consequence in its tooltip, answered on one press', () =>
    Effect.gen(function* () {
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [ask] }))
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
      s.subscription(readKey('for-you', 1), InboxMessage.Loaded({ items: [] }))
      s.expect(Locator.inside(row, Locator.attr('data-part', 'settled'))).toHaveText('✓ Skipped')
    }),
  )

  // Council round 12 (codex-ask22): Skip's consequence is its tooltip only, Skip is the card's outlined button, and one dot
  // leads the row: the waiting colour while the ask waits, read or not.
  it.effect("an ask leads with one dot in the waiting colour, and Skip's consequence is its tooltip, not a line", () =>
    Effect.gen(function* () {
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [{ ...ask, status: 'read' }] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const row = Locator.attr('data-inbox-item', 'row-1')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'skip-hint'))).toBeAbsent()
      s.expect(Locator.inside(row, Locator.text('The agent continues without an answer'))).toBeAbsent()
      s.expect(Locator.inside(row, Locator.attr('data-part', 'waiting-badge'))).toBeAbsent()
      const dot = Locator.inside(Locator.inside(row, Locator.attr('data-part', 'lead')), Locator.attr('data-part', 'unread'))
      s.expect(dot).toHaveAttribute('data-dot', 'waiting')
      const settled = yield* openPanel
      settled.subscription(readKey(), InboxMessage.Loaded({ items: [{ ...ask, status: 'read', resolvedAt: 5 }] }))
      settled.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      settled.expect(Locator.attr('data-part', 'unread')).toHaveAttribute('data-dot', 'read')
    }),
  )

  // Council round 11 (codex-ask20): an agent that asked the same question again in one thread is one row, counted.
  it.effect('two open asks of one question in one thread are one row, the newest, with a "2 asks" count beside its question', () =>
    Effect.gen(function* () {
      const again: InboxItem = { ...ask, id: 'row-2', createdAt: 660_000 }
      const elsewhere: InboxItem = { ...ask, id: 'row-3', thread: 'thread-2' }
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [ask, again, elsewhere] }))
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

  /** A failed turn as the live inbox holds it: the same error, run after run, thread after thread. */
  const { reason: _reason, actor: _actor, threadTitle: _threadTitle, choices: _choices, answers: _answers, ...plain } = ask
  const failure = (over: Partial<InboxItem> & Pick<InboxItem, 'id'>): InboxItem => ({
    ...plain,
    kind: 'failed',
    title: 'Turn failed',
    body: "ModelError: no anthropic account is configured; add { id, provider: 'anthropic', apiKey } to accounts. — Run `notre accounts add` to add one.",
    notification: null,
    runId: 'run-a1b2c3d4',
    ...over,
  })

  it.effect('opens on Needs action when that is all that waits, and a tab the person pressed stays', () =>
    Effect.gen(function* () {
      const counts = { unread: 1, forYou: 0, needsAction: 1, agents: 0, badge: 1, badgeTabs: ['for-you', 'needs-action'] as const }
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [], counts }))
      s.expect(Locator.attr('data-inbox-view', 'needs-action')).toHaveAttribute('aria-selected', 'true')
      s.subscription(readKey('needs-action'), InboxMessage.Loaded({ items: [ask], counts }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.click(Locator.attr('data-inbox-view', 'for-you'))
      s.subscription(readKey(), InboxMessage.Loaded({ items: [], counts }))
      s.expect(Locator.attr('data-inbox-view', 'for-you')).toHaveAttribute('aria-selected', 'true')
      s.expect(empty).toHaveText(/No mentions or replies\./u)
    }),
  )

  it.effect('a partial request opens the thread before the person decides', () =>
    Effect.gen(function* () {
      const call: InboxItem = { ...plain, runId: 'run-1', title: 'demo_write', body: 'It writes a file.', waitingOn: 'demo_write', notification: null }
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [call] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.expect(Locator.attr('data-decide', 'approve')).toBeAbsent()
      s.expect(Locator.attr('data-decide', 'reject')).toBeAbsent()
      s.click(Locator.text('Open to decide')).emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-1' } }))
      s.click(Locator.attr('data-inbox-row-focus', '')).emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-1' } }))
    }),
  )

  it.effect('a tool call that declares no answers is approved or rejected in its row, and a refusal gives the buttons back', () =>
    Effect.gen(function* () {
      const call: InboxItem = {
        ...plain,
        runId: 'run-1',
        title: 'demo_write',
        body: 'It writes a file.',
        waitingOn: 'demo_write',
        notification: null,
        decision: { approval: 'wait-1', request: 'digest-1', details: 'demo_write' },
      }
      const row = Locator.attr('data-inbox-item', 'row-1')
      const approve = Locator.inside(row, Locator.attr('data-decide', 'approve'))
      const open = Locator.inside(row, Locator.text('Open to decide'))
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [call] }))
      s.expect(open).toBeAbsent()
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.click(Locator.inside(row, Locator.attr('data-decide', 'reject')))
      s.expectHas(DecideCall.make({ runId: 'run-1', approval: 'wait-1', request: 'digest-1', approve: false }))
      s.resolve(DecideCall, InboxMessage.Refused({ message: 'This request changed. Open the thread to see what waits now.' }))
      s.subscription(readKey('for-you', 1), InboxMessage.Loaded({ items: [call] }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/This request changed/u)
      s.click(approve)
      s.expectHas(DecideCall.make({ runId: 'run-1', approval: 'wait-1', request: 'digest-1', approve: true }))
      s.resolve(DecideCall, InboxMessage.Decided({ notice: '' }))
      s.subscription(readKey('for-you', 2), InboxMessage.Loaded({ items: [] }))
      s.expect(Locator.inside(row, Locator.attr('data-part', 'settled'))).toHaveText('✓ Approved')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'state'))).toHaveText('Answered')
      s.expect(approve).toBeAbsent()
      const next = { ...call, decision: { approval: 'wait-2', request: 'digest-2', details: 'demo_write' } }
      s.subscription(readKey('for-you', 2), InboxMessage.Loaded({ items: [next] }))
      s.click(approve)
      s.expectHas(DecideCall.make({ runId: 'run-1', approval: 'wait-2', request: 'digest-2', approve: true }))
      s.resolve(DecideCall, InboxMessage.Decided({ notice: '' }))
      s.subscription(readKey('for-you', 3), InboxMessage.Loaded({ items: [] }))
    }),
  )

  it.effect('reads the bell’s three tabs with their counts, and a tab press reads that tab', () =>
    Effect.gen(function* () {
      const s = yield* openPanel
      s.subscription(
        readKey(),
        InboxMessage.Loaded({
          items: [ask],
          counts: { unread: 6, forYou: 2, needsAction: 4, agents: 0, badge: 6, badgeTabs: ['for-you', 'needs-action'] },
        }),
      )
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.expect(Locator.attr('data-inbox-view', 'for-you')).toHaveText('For you2')
      s.expect(Locator.attr('data-inbox-view', 'needs-action')).toHaveText('Needs action4')
      s.expect(Locator.attr('data-inbox-view', 'agents')).toHaveText('Agents')
      s.click(Locator.attr('data-inbox-view', 'needs-action'))
      s.subscription(readKey('needs-action'), InboxMessage.Loaded({ items: [] }))
      s.expect(Locator.attr('data-inbox-view', 'needs-action')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.text('Nothing needs you.')).toExist()
    }),
  )

  /** A phone's request another manager answered (M63): closed, rewritten to say who answered, nothing left to decide. */
  const answeredAsk: InboxItem = {
    id: 'row-answered',
    participant: ask.participant,
    thread: 'thread-1',
    runId: null,
    kind: 'needsApproval',
    needsYou: true,
    title: 'Cleo asked to view “Docs style” · depend-dash · approved by sam',
    body: 'Cleo asked from a phone to view “Docs style”, showing depend-dash. sam approved it; the phone reads the thread now.',
    url: null,
    source: null,
    status: 'unread',
    createdAt: 0,
    updatedAt: 5,
    notification: {
      producer: 'invites',
      kind: 'invites.join-request',
      kindVersion: 1,
      eventId: 'ask-1-answered',
      severity: 'blocking',
      subject: { kind: 'invites.join-request', id: 'ask_1', label: 'depend-dash' },
      actions: [],
      groupKey: 'invites',
    },
    seenAt: null,
    archivedAt: null,
    snooze: null,
    expiresAt: 5,
    resolvedAt: 5,
    resolution: 'resolved',
    threadTitle: 'Docs style',
  }

  it.effect('a notice reads its kind’s icon and word, coloured only when it is pressing', () =>
    Effect.gen(function* () {
      const s = yield* openPanel
      const notice = (id: string, over: Partial<InboxItem>, urgency?: 'warning' | 'danger'): InboxItem => ({
        ...plain,
        id,
        kind: 'notification',
        needsYou: false,
        thread: null,
        title: id,
        notification: {
          producer: 'fixture',
          kind: 'fixture.signal',
          kindVersion: 1,
          eventId: id,
          severity: 'info',
          ...(urgency === undefined ? {} : { urgency }),
          subject: { kind: 'account', id },
          actions: [],
          groupKey: 'fixture',
        },
        ...over,
      })
      const look = { icon: 'key', label: 'Sign-in' } as const
      const items = [notice('ended', { look }, 'danger'), notice('soon', { look }, 'warning'), notice('quiet', {})]
      s.subscription(readKey(), InboxMessage.Loaded({ items }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const part = (id: string, name: string) => Locator.inside(Locator.attr('data-inbox-item', id), Locator.attr('data-part', name))
      for (const [id, label, tone, icon] of [
        ['ended', 'Sign-in', 'danger', 'key'],
        ['soon', 'Sign-in', 'warning', 'key'],
        ['quiet', 'Notification', 'neutral', 'bell'],
      ] as const) {
        s.expect(part(id, 'kind')).toHaveAttribute('data-tone', tone)
        s.expect(part(id, 'kind')).toHaveAttribute('aria-label', label)
        s.expect(Locator.inside(Locator.attr('data-inbox-item', id), Locator.attr('data-icon', icon))).toExist()
        s.expect(part(id, 'state')).toHaveText(label)
        s.expect(part(id, 'state')).toHaveAttribute('data-tone', tone)
      }
    }),
  )

  // M68 (D162): the panel says who answered a request, as `notre inbox list --view all` does, for every manager who heard of it.
  it.effect('Needs action lists the requests someone answered under Answered, each saying who, uncounted and with nothing to press', () =>
    Effect.gen(function* () {
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items: [] }))
      s.click(Locator.attr('data-inbox-view', 'needs-action'))
      s.subscription(readKey('needs-action'), InboxMessage.Loaded({ items: [], answered: [answeredAsk] }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.expect(Locator.text('Nothing needs you.')).toExist()
      s.expect(Locator.attr('data-inbox-day', 'Answered')).toHaveText('Answered')
      const row = Locator.attr('data-inbox-item', 'row-answered')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'title'))).toHaveText('Cleo asked to view “Docs style” · depend-dash · approved by sam')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'state'))).toHaveText('Answered')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'unread'))).toHaveAttribute('data-dot', 'read')
      s.expect(Locator.inside(row, Locator.attr('data-decision'))).toBeAbsent()
      s.expect(Locator.attr('data-panel-count')).toHaveAttribute('data-panel-count', '0')
    }),
  )

  it.effect('repeated failures are one row with a count that lists each run, linked to its thread and run', () =>
    Effect.gen(function* () {
      const items = [
        failure({ id: 'f-1', thread: 'thread-1', runId: 'run-11111111', createdAt: 3, updatedAt: 3 }),
        failure({ id: 'f-2', thread: 'thread-2', runId: 'run-22222222', createdAt: 2, updatedAt: 2 }),
        failure({ id: 'f-3', thread: 'thread-1', runId: 'run-33333333', createdAt: 1, updatedAt: 1, status: 'read' }),
        failure({ id: 'f-4', body: 'ExternalAgentFailure: the external agent exited with code 143', createdAt: 0, updatedAt: 0 }),
      ]
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items, titles: { 'thread-1': 'Fix login', 'thread-2': 'Docs' } }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.expect(Locator.attr('data-inbox-item')).toHaveCount(2)
      const row = Locator.attr('data-inbox-item', 'f-1')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'repeats'))).toHaveText('3 runs')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'repeats'))).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'occurrences'))).toBeAbsent()
      s.click(Locator.inside(row, Locator.attr('data-part', 'repeats')))
      s.expect(Locator.inside(row, Locator.attr('data-occurrence'))).toHaveCount(3)
      s.expect(Locator.inside(row, Locator.attr('data-occurrence', 'f-2'))).toHaveText(/^Docs/u)
      s.click(Locator.inside(Locator.attr('data-occurrence', 'f-2'), Locator.attr('data-part', 'run'))).emitted(
        IslandEvents.OpenPanel({ kind: 'runs', params: { runId: 'run-22222222' } }),
      )
      s.click(Locator.inside(row, Locator.attr('data-inbox-read', 'f-1')))
      s.expectExact(Write.make({ write: 'read', ids: ['f-1', 'f-2'] })).resolve(Write, InboxMessage.Written())
      s.expect(Locator.inside(row, Locator.attr('data-inbox-read', 'f-1'))).toBeAbsent()
      s.click(Locator.inside(Locator.attr('data-inbox-item', 'f-4'), Locator.attr('data-inbox-archive', 'f-4')))
      s.expectExact(Write.make({ write: 'archive', ids: ['f-4'] })).resolve(Write, InboxMessage.Written())
      s.expect(Locator.attr('data-inbox-item', 'f-4')).toBeAbsent()
    }),
  )

  it.effect('a long error is clamped until Show more, and the row names its thread and links its run', () =>
    Effect.gen(function* () {
      const long = failure({ id: 'f-9', body: `${'ModelError: no anthropic account is configured. '.repeat(8)}\nSecond line` })
      const s = yield* openPanel
      s.subscription(
        readKey(),
        InboxMessage.Loaded({ items: [long, failure({ id: 'f-10', body: 'Short error.', title: 'Other' })], titles: { 'thread-1': 'Fix login' } }),
      )
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      const row = Locator.attr('data-inbox-item', 'f-9')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'evidence'))).toHaveAttribute('data-clamped', 'true')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'thread'))).toHaveText('Fix login')
      s.click(Locator.inside(row, Locator.attr('data-part', 'expand')))
      s.expect(Locator.inside(row, Locator.attr('data-part', 'evidence'))).toHaveAttribute('data-clamped', 'false')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'expand'))).toHaveText('Show less')
      s.expect(Locator.inside(Locator.attr('data-inbox-item', 'f-10'), Locator.attr('data-part', 'expand'))).toBeAbsent()
      s.expect(Locator.inside(row, Locator.attr('data-part', 'run'))).toHaveText('Open run')
      s.click(Locator.inside(row, Locator.attr('data-part', 'run'))).emitted(IslandEvents.OpenPanel({ kind: 'runs', params: { runId: 'run-a1b2c3d4' } }))
    }),
  )

  it.effect('rows sit under their day, a day heading reads its unread rows, and Mark all read reads only the open tab', () =>
    Effect.gen(function* () {
      const today = WallClock.currentTimeMillis()
      const items = [
        failure({ id: 'f-1', createdAt: today, updatedAt: today }),
        failure({ id: 'f-2', title: 'Old', createdAt: today - 3 * 86_400_000, updatedAt: today - 3 * 86_400_000 }),
        failure({ id: 'f-3', title: 'Older', createdAt: today - 5 * 86_400_000, updatedAt: today - 5 * 86_400_000, status: 'read' }),
      ]
      const s = yield* openPanel
      s.subscription(readKey(), InboxMessage.Loaded({ items }))
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.click(Locator.attr('data-inbox-view', 'agents'))
      s.subscription(
        readKey('agents'),
        InboxMessage.Loaded({ items, counts: { unread: 2, forYou: 0, needsAction: 0, agents: 2, badge: 0, badgeTabs: ['for-you', 'needs-action'] } }),
      )
      s.expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
      s.expect(Locator.attr('data-inbox-day', 'Today')).toExist()
      s.expect(Locator.attr('data-inbox-read-day')).toHaveCount(2)
      s.click(Locator.attr('data-inbox-read-day', 'Today'))
      s.expect(Locator.attr('data-inbox-read-day')).toHaveCount(1)
      s.expectExact(Write.make({ write: 'read', ids: ['f-1'] })).resolve(Write, InboxMessage.Written())
      s.click(Locator.attr('data-inbox-read-all'))
      s.expectExact(Write.make({ write: 'readAll', ids: [], view: 'agents' })).resolve(Write, InboxMessage.Written())
      s.expect(Locator.attr('data-inbox-read-all')).toBeAbsent()
    }),
  )

  it('folds failures on their title and error, ids and numbers aside, never across titles', () => {
    const rows = RepeatedRows.fold([
      failure({ id: 'a', body: 'ExternalAgentFailure: delivery uncertain (intent b9a7ba88-1234) — Check that claude is signed in.' }),
      failure({ id: 'b', body: 'ExternalAgentFailure: delivery uncertain (intent 0c207318-9999) — Check that claude is signed in.' }),
      failure({ id: 'c', title: 'Run failed: agent.external.codex', body: 'ExternalAgentFailure: delivery uncertain (intent 1)' }),
      ask,
      { ...ask, id: 'row-2', createdAt: 9 },
    ])
    assert.deepStrictEqual(
      rows.map(row => [row.item.id, row.members.map(member => member.id)]),
      [
        ['a', ['a', 'b']],
        ['c', ['c']],
        ['row-2', ['row-2', 'row-1']],
      ],
    )
  })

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
