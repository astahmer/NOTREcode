// @vitest-environment happy-dom
import '@notrecode/web-plugin/testing-popover-api'
import { Subscription } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { Menu, MenuEvents } from '@effect/ui-kit'
import type { ContextCardView } from '@notrecode/runtime-contracts/context-cards'
import { cardTabsChild } from '@notrecode/web-plugin/card-tabs'
import { Effect } from 'effect'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import {
  ContextCardSection,
  ContextColumnEvents,
  ContextColumnMessage,
  ContextColumnNoDeps,
  CopyFact,
  LoadLateCards,
  rememberedCards,
  RereadCards,
  SheetCloseButton,
  StripButton,
} from '../src/web/views/context-column-component.ts'

/**
 * The thread's context column (owner round 39, t3code's and Claude's right-side cards): it draws the cards
 * `ui.contextCards` answers and decides nothing about them. What needs you comes first with why, the order holds while
 * the panel stays open, a fold and a row's press are page commands, and a phone's strip opens a sheet with every card.
 */

const card = (id: string, patch: Partial<ContextCardView> = {}): ContextCardView => ({
  id,
  plugin: id.split('.')[0] ?? id,
  title: id,
  icon: null,
  needs: null,
  summary: `${id} summary`,
  delta: null,
  deltaTip: null,
  deltaShort: null,
  facts: [],
  rows: [],
  actions: [],
  island: null,
  strip: 'always',
  ...patch,
})

const where = card('host-open.where', {
  title: 'Where',
  strip: 'never',
  facts: [
    { label: 'Machine', value: 'mac-1', tip: null, icon: 'monitor', copy: null, open: null },
    { label: 'Folder', value: 'postplan own workspace', tip: '/srv/postplan-threads/thread-9037b303', icon: 'folder', copy: null, open: null },
  ],
})
const changes = card('workspace.changes', {
  title: 'Changes',
  needs: 'A revision has conflicts: resolve them before landing',
  summary: 'main · 2 to land',
  actions: [
    { id: 'land', title: 'Land', icon: null, command: 'page.workspace.land', input: {}, primary: true, places: true, quiet: false },
    { id: 'review', title: 'Review', icon: null, command: 'page.panel.open', input: {}, primary: false, places: true, quiet: false },
  ],
})
const subagents = card('delegation.subagents', {
  title: 'Subagents',
  summary: '1 running',
  delta: '1 started since you looked',
  deltaTip: null,
  deltaShort: null,
  rows: [
    {
      label: 'Share link docs',
      detail: null,
      value: null,
      state: 'running',
      since: 1_000,
      new: false,
      divider: null,
      avatar: null,
      open: { command: 'page.thread.open', input: { threadId: 'c1' } },
      links: [],
    },
  ],
})

const props = {
  panel: 'p1',
  part: 'column',
  threadId: 't1',
  since: null,
  open: null,
  folds: {},
  width: 320,
  phone: true,
  answering: false,
  arrangement: { order: [], hidden: [] },
} as const

/** The column's live read, after `asks` presses of Retry and answers given in place. */
const cardsRead = (asks = 0) => Subscription.keyOf('read', ['t1', null, asks])

const loaded = (
  cards: ReadonlyArray<ContextCardView>,
  patch: {
    readonly open?: boolean | null
    readonly folded?: ReadonlyArray<string>
    readonly phone?: boolean
    readonly answering?: boolean
    readonly arrangement?: { readonly order: ReadonlyArray<string>; readonly hidden: ReadonlyArray<string> }
  } = {},
) =>
  Effect.gen(function* () {
    const folded = new Set(patch.folded ?? [])
    const folds = Object.fromEntries(cards.map(each => [each.id, { open: !folded.has(each.id), attention: null }]))
    const scene = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, ...patch, folds })

    scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards }))
    return scene
  })

/** The late cards read again, and still without an answer. */
const stillLate = (...cards: ReadonlyArray<ContextCardView>) => ContextColumnMessage.LoadedLate({ threadId: 't1', asked: cards.map(each => each.id), cards })

const cardIds = (scene: { readonly root: Parameters<typeof Locator.all>[0] }) =>
  Locator.all(scene.root, Locator.attr('data-context-card')).map(node => node.attrs?.['data-context-card'])

// Before each case, not after: an earlier file in the same worker may have left the cards of a thread named here.
beforeEach(() => rememberedCards.clear())

describe('the context column', () => {
  // Owner 2026-12-17: closing any other panel rebuilt the dock, mounted the column again empty and read every card again.
  it.effect('mounted again in the same panel, it draws its last read in its order and does not read again at once', () =>
    Effect.gen(function* () {
      yield* loaded([where, subagents])
      const again = yield* HtmlScene.make(ContextColumnNoDeps, props)
      again.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-loading', false)
      assert.deepStrictEqual(cardIds(again), ['host-open.where', 'delegation.subagents'])
      assert.strictEqual(again.pending.length, 0)
      const elsewhere = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, threadId: 't2' })
      elsewhere.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-loading', '')
    }),
  )

  it.effect('while the run card answers a question in place, the Questions card is a quiet counter, out of Needs you', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', {
        title: 'Questions',
        needs: '1 question waits for your answer',
        summary: '0 answered of 1',
        answeredInPlace: '1 waiting',
        rows: [
          {
            label: 'Which style should the docs use?',
            detail: null,
            value: null,
            state: 'open',
            since: null,
            new: false,
            divider: null,
            avatar: null,
            open: null,
            links: [],
          },
        ],
      })
      const asking = yield* loaded([questions], { answering: true })
      asking
        .expect(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('1 waiting')
      asking.expect(Locator.text('Which style should the docs use?')).toBeAbsent()
      // Without a question on the run card the same card says what needs you and lists the question.
      const listed = yield* loaded([questions])
      listed
        .expect(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('1 question waits for your answer')
      listed.expect(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.text('Which style should the docs use?'))).toExist()
    }),
  )

  // Codex-ask12: after a one-click answer the folded Questions card kept "1 waiting" until the 30 s tick.
  it.effect('reads its cards again once the run card stops answering in place, and not on its first frame', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([], { answering: false })
      scene.subscription(Subscription.keyOf('answering', false), ContextColumnMessage.AnsweringChanged({ answering: false }))
      scene.expectNone()
      scene.props(current => ({ ...current, answering: true }))
      scene.subscription(Subscription.keyOf('answering', true), ContextColumnMessage.AnsweringChanged({ answering: true }))
      scene.expectNone()
      scene.props(current => ({ ...current, answering: false }))
      scene.subscription(Subscription.keyOf('answering', false), ContextColumnMessage.AnsweringChanged({ answering: false }))
      assert.include([...scene.subscriptions], cardsRead(1))
    }),
  )

  it.effect('says first what needs you and why, then draws each card with its facts, rows and actions', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([changes, where, subagents])
      // What needs the person is the card's own header line, once: no second banner above the column.
      scene.expect(Locator.attr('data-part', 'context-attention')).toBeAbsent()
      scene.expect(Locator.attr('data-context-card', 'workspace.changes')).toHaveText(/A revision has conflicts: resolve them before landing/u)
      assert.deepStrictEqual(cardIds(scene), ['workspace.changes', 'host-open.where', 'delegation.subagents'])
      scene
        .expect(Locator.inside(Locator.attr('data-context-card', 'workspace.changes'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('A revision has conflicts: resolve them before landing')
      scene.expect(Locator.attr('data-context-card', 'host-open.where')).toHaveText(/Machine.*mac-1/su)
      // A folder reads by its name; its full path is the tooltip, always, not only when the name is cut.
      const folder = Locator.inside(Locator.attr('data-context-card', 'host-open.where'), Locator.attr('data-tip', '/srv/postplan-threads/thread-9037b303'))
      scene.expect(folder).toHaveText('postplan own workspace')
      assert.deepStrictEqual(
        Locator.all(scene.root, folder).map(node => node.attrs?.['data-tip-when']),
        [undefined],
      )
      scene.expect(Locator.attr('data-part', 'context-card-delta')).toHaveText('1 started since you looked')
      // The card's main verb reads as one (GitHub's Merge, Linear's primary button): the rest stay quiet.
      scene.expect(Locator.attr('data-context-action', 'land')).toHaveAttribute('data-primary', '')
      assert.deepStrictEqual(
        Locator.all(scene.root, Locator.attr('data-context-action', 'review')).map(node => node.attrs?.['data-primary']),
        [undefined],
      )
      scene.click(Locator.attr('data-context-action', 'land')).emitted(ContextColumnEvents.Ran({ command: 'workspace.land', input: {} }))
      scene.click(Locator.attr('data-part', 'context-row')).emitted(ContextColumnEvents.Ran({ command: 'thread.open', input: { threadId: 'c1' } }))
    }),
  )

  it.effect('draws a card’s declared tabs, opens on its first tab even when it is empty, and keeps each column’s pick its own', () =>
    Effect.gen(function* () {
      const row = (label: string) => ({ ...subagents.rows[0]!, label, state: null, since: null })
      const questions = card('agent-loop.questions', {
        title: 'Questions',
        rows: [row('Which header?')],
        tabs: [
          { value: 'unanswered', label: 'Unanswered', rows: [] },
          { value: 'answered', label: 'Answered', rows: [row('Which header?')] },
          { value: 'all', label: 'All', rows: [row('Which header?'), row('Ship it?')] },
        ],
      })
      const scene = yield* loaded([questions])
      const other = yield* loaded([questions])
      scene.expect(Locator.attr('data-card-tab', 'unanswered')).toHaveText('Unanswered0')
      scene.expect(Locator.attr('data-card-tab', 'unanswered')).toHaveAttribute('aria-selected', 'true')
      scene.expect(Locator.attr('data-part', 'context-row')).toHaveCount(0)
      scene.childEmit(cardTabsChild.component, 'context-card-tabs:agent-loop.questions', cardTabsChild.selected('all'))
      scene.expect(Locator.attr('data-card-tab', 'all')).toHaveAttribute('aria-selected', 'true')
      scene.expect(Locator.attr('data-part', 'context-row')).toHaveCount(2)
      other.expect(Locator.attr('data-card-tab', 'unanswered')).toHaveAttribute('aria-selected', 'true')
      other.expect(Locator.attr('data-part', 'context-row')).toHaveCount(0)
    }),
  )

  it.effect('says an open card’s count in its header when it draws no rows or facts that would say it', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, { ...subagents, rows: [] }])
      scene
        .expect(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('1 running')
      // A card whose facts say it all keeps its open header to its title.
      scene.expect(Locator.inside(Locator.attr('data-context-card', 'host-open.where'), Locator.attr('data-part', 'context-card-summary'))).toBeAbsent()
    }),
  )

  it.effect('draws a card body a plugin contributes (context.card:<card>) in place of its facts and rows', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: (slot, params) =>
          slot === 'context.card:delegation.subagents' && params.card === 'delegation.subagents' ? [{ id: 'delegation.subagents.body' }] : [],
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const scene = yield* loaded([subagents])
      scene.expect(Locator.attr('data-part', 'context-card-contributed')).toExist()
      scene.expect(Locator.attr('data-slot-item', 'delegation.subagents.body')).toExist()
      scene.expect(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-row'))).toBeAbsent()
    }),
  )

  // Owner 2026-12-17: "Subagents · Could not read now" over the rows its own body still listed.
  it.effect('a card whose re-read ran out of time keeps the view it last answered', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([subagents])
      const timedOut = card('delegation.subagents', { title: 'Subagents', summary: 'Could not read now', unread: true })
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [timedOut] }))
      scene.resolve(LoadLateCards, stillLate(timedOut))
      scene
        .expect(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('1 running')
      scene.expect(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-row'))).toExist()
    }),
  )

  // Owner 2026-12-17: Changes, Where, Workstream and Questions said "Could not read now" while the server was busy.
  it.effect('a card the server had no time for shows no words and is read again soon, quietly', () =>
    Effect.gen(function* () {
      const late = card('workspace.changes', { title: 'Changes', summary: null, unread: true })
      const scene = yield* loaded([late])
      scene.resolve(LoadLateCards, stillLate(late))
      scene.expect(Locator.inside(Locator.attr('data-context-card', 'workspace.changes'), Locator.attr('data-part', 'context-card-summary'))).toBeAbsent()
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [] }))
    }),
  )

  it.effect('a kept card tells how old its previous answer is', () =>
    Effect.gen(function* () {
      const prior = { ...where, readAt: 1000 }
      const scene = yield* loaded([prior])
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [{ ...where, unread: true }] }))
      scene.resolve(LoadLateCards, stillLate({ ...where, unread: true }))
      scene.subscription('tick', ContextColumnMessage.Ticked({ now: 6000 }))
      scene.expect(Locator.attr('data-part', 'context-card-head')).toHaveAttribute('data-tip', 'Updated 5s ago')
    }),
  )

  it.effect('each late card can appear while the other one is still reading', () =>
    Effect.gen(function* () {
      const first = card('branch-map.branches', { unread: true })
      const second = card('workspace.changes', { unread: true })
      const scene = yield* loaded([where, first, second])
      const request = (id: string) => LoadLateCards.make({ threadId: 't1', since: null, cards: [id] })
      scene.expectExact(request(first.id), request(second.id))
      scene.resolve(request(second.id), stillLate(card(second.id, { summary: '2 files' })))
      assert.sameMembers(cardIds(scene), [where.id, second.id])
      scene.resolve(request(first.id), stillLate(card(first.id, { summary: '3 waiting' })))
      assert.sameMembers(cardIds(scene), [where.id, first.id, second.id])
    }),
  )

  // 2026-12-24: twelve cards were ready in 0.2 s and drew after 5.3 s, behind the Branch map's counts.
  it.effect('the cards that answered draw at once, and only the late one is asked for again', () =>
    Effect.gen(function* () {
      const slow = card('branch-map.branches', { title: 'Branches', summary: null, unread: true })
      const scene = yield* loaded([where, slow, subagents])
      assert.deepStrictEqual(cardIds(scene), ['host-open.where', 'delegation.subagents'])
      scene.expectExact(LoadLateCards.make({ threadId: 't1', since: null, cards: [slow.id] }))
      // A change meanwhile is read at once: the late card holds nobody.
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [where, subagents] }))
      const answered = card(slow.id, { title: 'Branches', summary: '3 waiting' })
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [where, slow, subagents] }))
      scene.resolve(LoadLateCards, ContextColumnMessage.LoadedLate({ threadId: 't1', asked: [slow.id], cards: [answered] }))
      assert.sameMembers(cardIds(scene), ['host-open.where', slow.id, 'delegation.subagents'])
    }),
  )

  it.effect('a late answer for a card a newer read already answered is not drawn', () =>
    Effect.gen(function* () {
      const slow = card('branch-map.branches', { title: 'Branches', summary: null, unread: true })
      const scene = yield* loaded([where, slow])
      scene.subscription(
        cardsRead(),
        ContextColumnMessage.Loaded({ threadId: 't1', cards: [where, card(slow.id, { title: 'Branches', summary: '4 waiting' })] }),
      )
      const older = card(slow.id, { title: 'Branches', summary: '3 waiting' })
      scene.resolve(LoadLateCards, ContextColumnMessage.LoadedLate({ threadId: 't1', asked: [slow.id], cards: [older] }))
      scene.expect(Locator.inside(Locator.attr('data-context-card', slow.id), Locator.attr('data-part', 'context-card-summary'))).toHaveText('4 waiting')
    }),
  )

  it.effect('while every card is late the column loads on, and says there is nothing only once they answered so', () =>
    Effect.gen(function* () {
      const slow = card('branch-map.branches', { title: 'Branches', summary: null, unread: true })
      const scene = yield* loaded([slow])
      scene.expect(Locator.attr('data-part', 'context-loading')).toExist()
      scene.expect(Locator.attr('data-part', 'context-empty')).toBeAbsent()
      scene.resolve(LoadLateCards, ContextColumnMessage.LoadedLate({ threadId: 't1', asked: [slow.id], cards: [] }))
      scene.expect(Locator.attr('data-part', 'context-loading')).toBeAbsent()
      scene.expect(Locator.attr('data-part', 'context-empty')).toExist()
    }),
  )

  // Owner 2026-12-19: an empty Workstream card showed, went away on the next read, then came back on a slow one.
  it.effect('a card that ran out of time before it ever answered draws nothing, on every slow read', () =>
    Effect.gen(function* () {
      const slow = card('workstream.work', { title: 'Workstream', summary: null, unread: true })
      const scene = yield* loaded([where, slow])
      scene.resolve(LoadLateCards, stillLate(slow))
      assert.deepStrictEqual(cardIds(scene), ['host-open.where'])
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [where] }))
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [where, slow] }))
      scene.resolve(LoadLateCards, stillLate(slow))
      assert.deepStrictEqual(cardIds(scene), ['host-open.where'])
    }),
  )

  it.effect('a re-mounted column gets back the view a card last answered, not a later read that ran out of time', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([subagents])
      const late = card('delegation.subagents', { title: 'Subagents', summary: null, unread: true })
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [late] }))
      scene.resolve(LoadLateCards, stillLate(late))
      const remembered = [...rememberedCards.values()].flatMap(entry => entry.cards)
      assert.deepStrictEqual(
        remembered.map(kept => [kept.id, kept.summary, kept.unread ?? false]),
        [['delegation.subagents', subagents.summary, subagents.unread ?? false]],
      )
    }),
  )

  it.effect('a card that ran out of time before it ever answered leaves its plugin-drawn body to speak for itself', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'context.card:delegation.subagents' ? [{ id: 'delegation.subagents.body' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const late = card('delegation.subagents', { title: 'Subagents', summary: 'Could not read now', unread: true })
      const scene = yield* loaded([late])
      scene.resolve(LoadLateCards, stillLate(late))
      scene.expect(Locator.attr('data-slot-item', 'delegation.subagents.body')).toExist()
      scene.expect(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-card-summary'))).toBeAbsent()
    }),
  )

  it.effect('keeps the order it opened with: a card that needs you later is marked, not moved', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents])
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [{ ...subagents, needs: 'A subagent asks you' }, where] }))
      assert.deepStrictEqual(cardIds(scene), ['host-open.where', 'delegation.subagents'])
      scene
        .expect(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('A subagent asks you')
    }),
  )

  it.effect("draws the person's order and leaves out the cards they took off, unless one needs them", () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents, changes], {
        arrangement: { order: ['delegation.subagents', 'host-open.where'], hidden: ['host-open.where', 'workspace.changes'] },
      })
      assert.deepStrictEqual(cardIds(scene), ['delegation.subagents', 'workspace.changes'])
    }),
  )

  it.effect('arranges its cards in a list of rows, and writes the order and the hidden ones once, on Done', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents])
      scene.click(Locator.attr('data-part', 'context-arrange'))
      assert.deepStrictEqual(cardIds(scene), [])
      scene.click(Locator.attr('data-context-arrange-up', 'delegation.subagents'))
      scene.click(Locator.inside(Locator.attr('data-context-arrange', 'host-open.where'), Locator.attr('role', 'switch')))
      scene
        .click(Locator.attr('data-part', 'context-arrange-done'))
        .emitted(
          ContextColumnEvents.Ran({ command: 'context.arrange', input: { order: ['delegation.subagents', 'host-open.where'], hidden: ['host-open.where'] } }),
        )
      assert.deepStrictEqual(cardIds(scene), ['host-open.where', 'delegation.subagents'])
      scene.click(Locator.attr('data-part', 'context-arrange'))
      scene
        .click(Locator.attr('data-part', 'context-arrange-reset'))
        .emitted(ContextColumnEvents.Ran({ command: 'context.arrange', input: { order: [], hidden: [] } }))
    }),
  )

  // Owner 2026-12-19 (xktbwztp, image 13): a card stays as the person left it; untouched, only what needs them opens.
  it.effect('opens only the cards that need the person until they fold or open one, and keeps a closed one closed until something new needs them', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', { title: 'Questions', needs: '1 question waits' })
      const fresh = yield* HtmlScene.make(ContextColumnNoDeps, props)
      fresh.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [where, questions] }))
      fresh.expect(Locator.inside(Locator.attr('data-context-card', 'host-open.where'), Locator.attr('data-part', 'context-card-body'))).toBeAbsent()
      fresh.expect(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.attr('data-part', 'context-card-body'))).toExist()
      fresh
        .click(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.attr('data-part', 'context-card-head')))
        .emitted(
          ContextColumnEvents.Ran({ command: 'context.fold', input: { card: 'agent-loop.questions', folded: true, attention: 'needs:1 question waits' } }),
        )
    }),
  )

  // Owner 2026-12-19 (images 16, 17): a drag shows where the row lands, as the AI accounts page does, and lands there.
  it.effect('arranging, dims the row carried, marks the edge it would land on and drops it on that edge', () =>
    Effect.gen(function* () {
      const rowOf = (id: string) => Locator.attr('data-context-arrange', id)
      const drag = { 'application/x-notrecode-context-card': 'host-open.where' }
      const scene = yield* loaded([where, subagents, changes])
      scene.click(Locator.attr('data-part', 'context-arrange'))
      scene
        .fire(rowOf('host-open.where'), 'dragstart')
        .expect(rowOf('host-open.where'))
        .toHaveAttribute('data-dragging', '')
        .fire(rowOf('delegation.subagents'), 'dragover', { x: 10, y: 4, width: 300, height: 32 })
        .expect(rowOf('delegation.subagents'))
        .toHaveAttribute('data-drop-edge', 'before')
        .fire(rowOf('delegation.subagents'), 'dragover', { x: 10, y: 28, width: 300, height: 32 })
        .expect(rowOf('delegation.subagents'))
        .toHaveAttribute('data-drop-edge', 'after')
        .drop(rowOf('delegation.subagents'), { data: drag, y: 4, height: 32 })
        .expect(rowOf('delegation.subagents'))
        .toHaveAttribute('data-drop-edge', false)
        .fire(rowOf('host-open.where'), 'dragend', { dropped: true })
        .expect(rowOf('host-open.where'))
        .toHaveAttribute('data-dragging', false)
      scene
        .drop(rowOf('delegation.subagents'), { data: drag, y: 28, height: 32 })
        .click(Locator.attr('data-part', 'context-arrange-done'))
        .emitted(
          ContextColumnEvents.Ran({
            command: 'context.arrange',
            input: { order: ['delegation.subagents', 'host-open.where', 'workspace.changes'], hidden: [] },
          }),
        )
    }),
  )

  // Owner 2026-12-19 (image 17): a card's head is a handle too, so a card moves without Arrange.
  it.effect('moves a card dragged by its head and dropped on another card, kept as the arrangement', () =>
    Effect.gen(function* () {
      const headOf = (id: string) => Locator.inside(Locator.attr('data-context-card', id), Locator.attr('data-part', 'context-card-head'))
      const scene = yield* loaded([where, subagents, changes], { phone: false })
      scene.expect(Locator.inside(Locator.attr('data-context-card', 'host-open.where'), Locator.attr('data-part', 'context-card-grip'))).toExist()
      // A phone's finger scrolls the column: its heads carry no grip and no drag.
      const phone = yield* loaded([where])
      phone.expect(Locator.attr('data-part', 'context-card-grip')).toBeAbsent()
      scene
        .fire(headOf('workspace.changes'), 'dragstart')
        .expect(Locator.attr('data-context-card', 'workspace.changes'))
        .toHaveAttribute('data-dragging', '')
        .fire(Locator.attr('data-context-card', 'host-open.where'), 'dragover', { x: 10, y: 4, width: 300, height: 120 })
        .expect(Locator.attr('data-context-card', 'host-open.where'))
        .toHaveAttribute('data-drop-edge', 'before')
        .drop(Locator.attr('data-context-card', 'host-open.where'), {
          data: { 'application/x-notrecode-context-card': 'workspace.changes' },
          y: 4,
          height: 120,
        })
        .emitted(
          ContextColumnEvents.Ran({
            command: 'context.arrange',
            input: { order: ['workspace.changes', 'host-open.where', 'delegation.subagents'], hidden: [] },
          }),
        )
    }),
  )

  // Owner 2026-12-19 (image 18): right-clicking a card offers Hide.
  it.effect('hides a card from its head’s right-click menu, kept as the arrangement', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents], { arrangement: { order: [], hidden: ['workspace.changes'] } })
      scene.fire(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-card-head')), 'contextmenu')
      scene.expect(Locator.attr('data-menu-item', 'hide')).toHaveText('Hide')
      scene
        .childEmit(Menu, 'context-card-menu', MenuEvents.Picked({ value: 'hide' }))
        .emitted(ContextColumnEvents.Ran({ command: 'context.arrange', input: { order: [], hidden: ['workspace.changes', 'delegation.subagents'] } }))
    }),
  )

  // Scratch 2026-12-19: with every card hidden, Arrange drew "Nothing to show" and nothing could be shown again.
  it.effect('arranges a column whose every card is hidden, so one can be shown again', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where], { arrangement: { order: [], hidden: ['host-open.where'] } })
      scene.expect(Locator.attr('data-part', 'context-empty')).toExist()
      scene.click(Locator.attr('data-part', 'context-arrange'))
      scene.expect(Locator.attr('data-context-arrange', 'host-open.where')).toHaveAttribute('data-hidden', '')
    }),
  )

  it.effect("folds a card to its one line and the column to its toggle through the page's commands", () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents])
      scene
        .click(Locator.inside(Locator.attr('data-context-card', 'host-open.where'), Locator.attr('data-part', 'context-card-head')))
        .emitted(ContextColumnEvents.Ran({ command: 'context.fold', input: { card: 'host-open.where', folded: true, attention: null } }))
      scene.click(Locator.attr('data-part', 'context-fold')).emitted(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open: false } }))
      const folded = yield* loaded([where], { folded: ['host-open.where'] })
      folded.expect(Locator.attr('data-part', 'context-card-summary')).toHaveText('host-open.where summary')
      folded.expect(Locator.attr('data-part', 'context-card-body')).toBeAbsent()
      const closed = yield* loaded([changes, where], { open: false })
      // The dot on the card's own icon says who needs you, and its name says it in words: no total above the icons.
      closed.expect(Locator.attr('data-part', 'context-badge')).toBeAbsent()
      closed.expect(Locator.attr('data-card', 'workspace.changes')).toHaveAttribute('data-flag', 'needs')
      closed.expect(Locator.attr('data-card', 'workspace.changes')).toHaveAttribute('aria-label', /^\S.*, needs you: /u)
      closed.click(Locator.attr('data-part', 'context-open')).emitted(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open: true } }))
    }),
  )

  it.effect('draws its frame with its cards still loading, so opening a thread never moves the thread beside it', () =>
    Effect.gen(function* () {
      // The first render, before the read answers: the frame is already there, and its cards take their place inside it.
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, props)
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-loading', '')
      scene.expect(Locator.attr('data-part', 'context-loading')).toHaveAttribute('aria-busy', 'true')
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-empty', false)
      scene.expect(Locator.attr('data-context-card')).toBeAbsent()
      scene.subscription(cardsRead(), ContextColumnMessage.Loaded({ threadId: 't1', cards: [where] }))
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-loading', false)
      scene.expect(Locator.attr('data-part', 'context-loading')).toBeAbsent()
      scene.expect(Locator.attr('data-context-card', 'host-open.where')).toExist()
    }),
  )

  it.effect('folds to its toggle on the first render, before any card answers', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, open: false })
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-folded', '')
      scene.expect(Locator.attr('data-part', 'context-open')).toExist()
      scene.expect(Locator.attr('data-part', 'context-loading')).toBeAbsent()
    }),
  )

  // Owner 2026-12-14: folded, the column is a strip with one icon per card; resting on one floats that card, pressing pins
  // the column open on it.
  it.effect('folded, draws one icon per card, floats a card on hover and pins the column open on it when pressed', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents], { open: false })
      scene.expect(Locator.attr('data-card', 'delegation.subagents')).toExist()
      scene.expect(Locator.attr('data-card', 'host-open.where')).toExist()
      scene.expect(Locator.attr('data-part', 'context-peek')).toBeAbsent()
      scene.fire(Locator.attr('data-card', 'delegation.subagents'), 'mouseenter')
      scene.expect(Locator.attr('data-part', 'context-peek')).toBeAbsent()
      scene.subscription(Subscription.keyOf('peek-rest', 'delegation.subagents'), ContextColumnMessage.RestedOnStrip({ card: 'delegation.subagents' }))
      scene.expect(Locator.inside(Locator.attr('data-part', 'context-peek'), Locator.attr('data-context-card', 'delegation.subagents'))).toExist()
      scene
        .click(Locator.attr('data-card', 'delegation.subagents'))
        .emitted(ContextColumnEvents.Ran({ command: 'context.fold', input: { card: 'delegation.subagents', folded: false, attention: null } }))
        .emitted(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open: true } }))
      scene.expect(Locator.attr('data-part', 'context-peek')).toBeAbsent()
    }),
  )

  // Owner 2026-12-19 (image 2): pressing a strip icon opens the column on that card, scrolled to it, not at its top.
  it.effect('opened from a strip icon, scrolls the column to the card pressed once it is drawn', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents], { open: false })
      scene
        .click(Locator.attr('data-card', 'delegation.subagents'))
        .emitted(ContextColumnEvents.Ran({ command: 'context.fold', input: { card: 'delegation.subagents', folded: false, attention: null } }))
        .emitted(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open: true } }))
      scene.props(current => ({ ...current, open: true }))
      scene
        .subscription(Subscription.keyOf('reveal', 'delegation.subagents'), ContextColumnMessage.Revealed({ card: 'delegation.subagents' }))
        .expectExact(HtmlCommand.ScrollIntoView.make({ ref: ContextCardSection('context-p1', 'delegation.subagents'), options: { block: 'nearest' } }))
      scene.resolve(HtmlCommand.ScrollIntoView, { found: true })
    }),
  )

  // Owner 2026-12-17: the thread list's row card stays up while the pointer moves between rows; the strip shares it.
  it.effect('folded, a floating card lingers past its icon and follows the pointer to the next icon at once', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents], { open: false })
      scene.fire(Locator.attr('data-card', 'delegation.subagents'), 'mouseenter')
      scene.subscription(Subscription.keyOf('peek-rest', 'delegation.subagents'), ContextColumnMessage.RestedOnStrip({ card: 'delegation.subagents' }))
      scene.fire(Locator.attr('data-strip-slot', 'delegation.subagents'), 'mouseleave')
      scene.expect(Locator.inside(Locator.attr('data-part', 'context-peek'), Locator.attr('data-context-card', 'delegation.subagents'))).toExist()
      scene.fire(Locator.attr('data-card', 'host-open.where'), 'mouseenter')
      scene.expect(Locator.inside(Locator.attr('data-part', 'context-peek'), Locator.attr('data-context-card', 'host-open.where'))).toExist()
      scene.fire(Locator.attr('data-strip-slot', 'host-open.where'), 'mouseleave')
      scene.subscription(Subscription.keyOf('peek-linger', 'host-open.where'), ContextColumnMessage.ClosedPeek())
      scene.expect(Locator.attr('data-part', 'context-peek')).toBeAbsent()
    }),
  )

  it.effect('open, keeps an edge for its width handle; folded, it has none', () =>
    Effect.gen(function* () {
      const open = yield* loaded([where])
      open.expect(Locator.attr('data-part', 'context-edge')).toExist()
      const folded = yield* loaded([where], { open: false })
      folded.expect(Locator.attr('data-part', 'context-edge')).toBeAbsent()
    }),
  )

  it.effect('keeps its frame, and says so, for a thread no card has anything to say about', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([])
      // Hiding the frame once the read came back empty would move the thread as late as the frame's first paint did.
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-empty', '')
      scene.expect(Locator.attr('data-part', 'context-empty')).toHaveText('Nothing to show for this thread yet.')
      scene.expect(Locator.attr('data-context-card')).toBeAbsent()
    }),
  )
})

it.effect('draws the work a row names under it, so a commit id reads as a link and is one', () =>
  Effect.gen(function* () {
    const answered = card('agent-loop.questions', {
      title: 'Questions',
      needs: '2 questions wait',
      rows: [
        {
          label: 'Keep the old API?',
          detail: 'Asked you · → no',
          value: null,
          state: null,
          since: null,
          new: false,
          divider: null,
          avatar: null,
          open: { command: 'page.panel.open', input: { kind: 'questions.questions', params: { thread: 't1', item: 'q:1' } } },
          links: [{ label: 'commit 940b0ff3', command: 'page.panel.open', input: { kind: 'vcs-history', params: { threadId: 't1', revision: '940b0ff3' } } }],
        },
        {
          label: 'Ship on Friday?',
          detail: 'Needs you',
          value: null,
          state: null,
          since: null,
          new: false,
          divider: null,
          avatar: null,
          open: null,
          links: [],
        },
      ],
    })
    const scene = yield* loaded([answered])
    scene
      .expect(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.attr('data-part', 'context-card-summary')))
      .toHaveText('2 questions wait')
    scene.expect(Locator.attr('data-part', 'context-row-link')).toHaveText('commit 940b0ff3')
    scene
      .click(Locator.attr('data-part', 'context-row-link'))
      .emitted(ContextColumnEvents.Ran({ command: 'panel.open', input: { kind: 'vcs-history', params: { threadId: 't1', revision: '940b0ff3' } } }))
  }),
)

it.effect("draws a row's own actions beside it, running the page command on that row's trigger", () =>
  Effect.gen(function* () {
    const automations = card('triggers.automations', {
      title: 'Automations',
      summary: '1 automation',
      rows: [
        {
          label: 'Check the deploy',
          detail: 'in 30m',
          value: null,
          state: null,
          since: null,
          new: false,
          divider: null,
          avatar: null,
          open: null,
          links: [],
          actions: [
            { id: 'run', title: 'Run now', icon: null, command: 'page.triggers.run', input: { triggerId: 'w1' }, primary: false, places: true, quiet: false },
            {
              id: 'cancel',
              title: 'Cancel',
              icon: null,
              command: 'page.triggers.cancel',
              input: { triggerId: 'w1' },
              primary: false,
              places: true,
              quiet: false,
            },
          ],
        },
      ],
    })
    const scene = yield* loaded([automations])
    scene.expect(Locator.attr('data-context-card', 'triggers.automations')).toHaveText(/Check the deploy.*in 30m/su)
    scene.expect(Locator.attr('data-context-row-action', 'run')).toHaveText('Run now')
    scene.expect(Locator.attr('data-context-row-action', 'cancel')).toHaveText('Cancel')
    scene.click(Locator.attr('data-context-row-action', 'run')).emitted(ContextColumnEvents.Ran({ command: 'triggers.run', input: { triggerId: 'w1' } }))
    scene.click(Locator.attr('data-context-row-action', 'cancel')).emitted(ContextColumnEvents.Ran({ command: 'triggers.cancel', input: { triggerId: 'w1' } }))
  }),
)

it.effect('a row action that says it works keeps the column open and takes no second press, until a read no longer offers it', () =>
  Effect.gen(function* () {
    const stop = (id: string) => ({
      id: 'stop',
      title: 'Stop',
      icon: 'stop',
      busy: 'Stopping…',
      command: 'page.delegation.stopbackgroundcommand',
      input: { threadId: 't1', id },
      primary: false,
      places: true,
      quiet: false,
    })
    const row = { detail: null, value: null, state: null, since: null, new: false, divider: null, avatar: null, open: null, links: [] }
    const jobs = (...running: ReadonlyArray<string>) =>
      card('delegation.background-jobs', {
        title: 'Background commands',
        rows: ['dev', 'tail'].map(id => ({ ...row, label: id, actions: running.includes(id) ? [stop(id)] : [] })),
      })
    const scene = yield* loaded([jobs('dev', 'tail')])
    const working = Locator.attr('data-busy', '')
    const pressed = ContextColumnEvents.Ran({ command: 'delegation.stopbackgroundcommand', input: { threadId: 't1', id: 'dev' } })
    scene.expect(working).toBeAbsent()
    scene.expect(Locator.attr('aria-label', 'Stop dev')).toHaveAttribute('data-tip', 'Stop')
    scene.click(Locator.attr('aria-label', 'Stop dev')).emitted(pressed)
    scene.expect(working).toHaveCount(1)
    scene.expect(working).toHaveText('Stopping…')
    scene.expect(Locator.attr('aria-label', 'Stop tail')).toHaveCount(1)
    // A second passes: only that card is read again, and one read at a time.
    const read = RereadCards.make({ threadId: 't1', since: null, cards: ['delegation.background-jobs'] })
    scene.subscription(Subscription.keyOf('working'), ContextColumnMessage.WaitedOnAction())
    scene.expectHas(read)
    scene.resolve(RereadCards, stillLate(jobs('dev', 'tail')))
    scene.expect(working).toHaveCount(1)
    scene.subscription(Subscription.keyOf('working'), ContextColumnMessage.WaitedOnAction())
    scene.resolve(RereadCards, stillLate(jobs('tail')))
    scene.expect(working).toBeAbsent()
    scene.expect(Locator.attr('data-context-row-action', 'stop')).toHaveCount(1)
    assert.notInclude([...scene.subscriptions], Subscription.keyOf('working'))
  }),
)

it.effect('a row action whose command did not work is offered again after its last read', () =>
  Effect.gen(function* () {
    const row = { detail: null, value: null, state: null, since: null, new: false, divider: null, avatar: null, open: null, links: [] }
    const action = { id: 'stop', title: 'Stop', icon: null, busy: 'Stopping…', command: 'page.x.stop', input: {}, primary: false, places: true, quiet: false }
    const jobs = card('x.jobs', { rows: [{ ...row, label: 'dev', actions: [action] }] })
    const scene = yield* loaded([jobs])
    scene.click(Locator.attr('data-context-row-action', 'stop')).emitted(ContextColumnEvents.Ran({ command: 'x.stop', input: {} }))
    for (let second = 0; second < 10; second += 1) {
      scene.subscription(Subscription.keyOf('working'), ContextColumnMessage.WaitedOnAction())
      scene.resolve(RereadCards, stillLate(jobs))
    }
    scene.expect(Locator.attr('data-busy', '')).toHaveCount(1)
    scene.subscription(Subscription.keyOf('working'), ContextColumnMessage.WaitedOnAction())
    scene.expect(Locator.attr('data-busy', '')).toBeAbsent()
    scene.expect(Locator.attr('data-context-row-action', 'stop')).toHaveText('Stop')
  }),
)

// Owner 2026-12-17: a long prompt wrapped beside "Run now" and "Cancel"; an action with an icon is that icon, named by its tip.
it.effect('draws a row action that has an icon as the icon alone, its title its name and tip', () =>
  Effect.gen(function* () {
    const action = { primary: false, places: true, quiet: false } as const
    const automations = card('triggers.automations', {
      title: 'Automations',
      rows: [
        {
          label: 'Check whether the land queue drained and post the failing test names',
          detail: 'in 43m',
          value: null,
          state: null,
          since: null,
          new: false,
          divider: null,
          avatar: null,
          open: null,
          links: [],
          actions: [
            { ...action, id: 'run', title: 'Run now', icon: 'play', command: 'page.triggers.run', input: { triggerId: 'w1' } },
            { ...action, id: 'cancel', title: 'Cancel', icon: 'close', command: 'page.triggers.cancel', input: { triggerId: 'w1' } },
          ],
        },
      ],
    })
    const scene = yield* loaded([automations])
    scene.expect(Locator.attr('data-context-row-action', 'run')).toHaveText('')
    scene.expect(Locator.attr('data-context-row-action', 'run')).toHaveAttribute('aria-label', 'Run now')
    scene.expect(Locator.attr('data-context-row-action', 'cancel')).toHaveAttribute('data-tip', 'Cancel')
    scene.click(Locator.attr('data-context-row-action', 'cancel')).emitted(ContextColumnEvents.Ran({ command: 'triggers.cancel', input: { triggerId: 'w1' } }))

    // Owner 2026-12-17: at some widths the actions jumped left of the words. They are the row grid's last cell, after the
    // line that holds the words, whatever its width.
    scene.expect(Locator.inside(Locator.attr('data-part', 'context-row-actions'), Locator.attr('data-context-row-action', 'run'))).toExist()

    // Pressing the words reads the whole prompt; pressing again folds it back.
    const words = Locator.attr('data-part', 'context-row-words')
    scene.expect(words).toHaveAttribute('aria-expanded', 'false')
    scene.click(words)
    scene.expect(words).toHaveAttribute('aria-expanded', 'true')
    scene.click(words)
    scene.expect(words).toHaveAttribute('aria-expanded', 'false')
  }),
)

// Owner 2026-12-17: "Open in editor" sat alone under the Where card's rows; it is the folder's own verb.
it.effect('draws an action that names a fact on that fact’s row, and leaves the footer out when nothing else is in it', () =>
  Effect.gen(function* () {
    const where = card('host-open.where', {
      title: 'Where',
      facts: [{ label: 'Folder', value: 'ctx own workspace', icon: 'folder', tip: '/w/ctx', copy: '/w/ctx', open: null }],
      actions: [
        {
          id: 'open',
          title: 'Open in editor',
          icon: null,
          command: 'page.hostopen.open',
          input: {},
          primary: false,
          places: true,
          quiet: false,
          beside: 'Folder',
        },
      ],
    })
    const scene = yield* loaded([where])
    scene
      .expect(Locator.inside(Locator.attr('data-context-fact', 'Folder'), Locator.attr('data-context-action', 'open')))
      .toHaveAttribute('aria-label', 'Open in editor')
    scene.expect(Locator.attr('data-context-action')).toHaveCount(1)
    scene.click(Locator.attr('data-context-action', 'open')).emitted(ContextColumnEvents.Ran({ command: 'hostopen.open', input: {} }))
  }),
)

it.effect('a row with an avatar has one leading marker and says who and when under its words, as the panel does', () =>
  Effect.gen(function* () {
    const row = { detail: null, since: null, new: false, divider: null, open: null, links: [] }
    const questions = card('agent-loop.questions', {
      title: 'Questions',
      rows: [{ ...row, label: 'Ship the composer behind a flag?', value: 'coder · 40m', state: null, avatar: { id: 'agent:coder', name: 'coder' } }],
    })
    const column = yield* loaded([questions])
    column.expect(Locator.attr('data-part', 'context-row-meta')).toHaveCount(1)
    column.expect(Locator.attr('data-part', 'context-row-avatar')).toHaveCount(1)
    // The avatar is the row's marker: no state glyph beside it, and no right-hand value column.
    column.expect(Locator.attr('data-part', 'context-row-mark')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-value')).toBeAbsent()
  }),
)

// Council round 8 (codex-ask17): the latest answer nested its answer under a rule and centred an orphan check beside it.
// Council round 9 (codex-ask18): one phrase for the record, in the transcript's order: "✓ You answered · Concise · now".
it.effect('a settled row with its answer reads as the transcript decision row: the asker mark, the question, then the check and the answer', () =>
  Effect.gen(function* () {
    const row = { since: null, new: false, divider: 'Latest answer', open: null, links: [] }
    const questions = card('agent-loop.questions', {
      title: 'Questions',
      rows: [
        {
          ...row,
          label: 'codex asked: Keep the old API?',
          detail: 'No',
          value: 'You answered · now',
          state: 'done',
          avatar: { id: 'agent:codex', name: 'codex' },
        },
      ],
    })
    const column = yield* loaded([questions])
    // Council round 10 (codex-ask20): "✓ You answered · now" on one line, the answer whole on its own line below.
    column.expect(Locator.attr('data-part', 'context-row-decision')).toHaveText('You answered·now')
    column.expect(Locator.attr('data-part', 'context-row-answer')).toHaveText('No')
    // Whole, never cut: no tip holds the rest of it.
    column.expect(Locator.attr('data-tip', 'No')).toBeAbsent()
    column.expect(Locator.inside(Locator.attr('data-part', 'context-row-decision'), Locator.attr('data-part', 'context-row-mark'))).toExist()
    column.expect(Locator.attr('data-part', 'context-row-asker')).toHaveAttribute('data-mark', 'codex')
    // One check, on the who line; no identity tile and no meta line or value column of its own.
    column.expect(Locator.attr('data-part', 'context-row-mark')).toHaveCount(1)
    column.expect(Locator.attr('data-part', 'context-row-avatar')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-meta')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-value')).toBeAbsent()
  }),
)

// A finished background job has no avatar: its check sits inline before the title, not as a Questions decision row.
it.effect('a passed row with a detail and no avatar keeps one row: glyph inline, title, muted detail, right-hand value', () =>
  Effect.gen(function* () {
    const row = { since: null, new: false, divider: null, open: null, links: [] }
    const jobs = card('delegation.background-jobs', {
      title: 'Background commands',
      rows: [
        {
          ...row,
          label: 'Wake when any executor run finishes',
          detail: 'until s=$(notre runs list …',
          value: 'exit 0 · 4m 10s',
          state: 'passed',
          avatar: null,
        },
      ],
    })
    const column = yield* loaded([jobs])
    column.expect(Locator.attr('data-part', 'context-row-decision')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-answer')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-mark')).toHaveCount(1)
    column.expect(Locator.attr('data-part', 'context-row-value')).toHaveText('exit 0 · 4m 10s')
  }),
)

// Owner c90bce37: the Branch map's counts as one line of chips, the count before its state, each opening the map.
it.effect('draws a card whose rows read as stats as one line of chips, each its mark, count and label, pressed to open', () =>
  Effect.gen(function* () {
    const openMap = { command: 'page.panel.open', input: { kind: 'branch-map', params: { threadId: 't1' } } }
    const row = { detail: null, since: null, new: false, divider: null, avatar: null, links: [], open: openMap }
    const branchMap = card('branch-map.branch-map', {
      title: 'Branch map',
      rowsAs: 'stats',
      rows: [
        { ...row, label: 'Waiting on you', value: '2', state: 'waiting' },
        { ...row, label: 'Parked', value: '151', state: 'idle' },
      ],
    })
    const column = yield* loaded([branchMap])
    column.expect(Locator.attr('data-part', 'context-row')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-stat')).toHaveCount(2)
    column.expect(Locator.attr('data-part', 'context-stat-mark')).toHaveCount(2)
    const waiting = Locator.attr('data-context-stat', 'Waiting on you')
    column.expect(Locator.inside(waiting, Locator.attr('data-part', 'context-stat-value'))).toHaveText('2')
    column.expect(Locator.inside(waiting, Locator.attr('data-part', 'context-stat-label'))).toHaveText('Waiting on you')
    column.click(waiting).emitted(ContextColumnEvents.Ran({ command: 'panel.open', input: openMap.input }))
  }),
)

describe("a phone's context strip", () => {
  it.effect('names a late card in place of Thread context and keeps its answer on a slow refresh', () =>
    Effect.gen(function* () {
      const late = card('late.check', { title: 'Late check', summary: null, unread: true })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip' })
      const text = Locator.attr('data-part', 'context-strip-text')
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [where, late] }))
      strip.expect(text).toHaveText('Late check: still reading')
      strip.expect(Locator.attr('data-part', 'context-strip-mark')).toHaveAttribute('data-mark', 'idle')
      const answered = card(late.id, { title: late.title, summary: 'All clear' })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [where, answered] }))
      strip.expect(text).toHaveText('All clear')
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [where, late] }))
      strip.expect(text).toHaveText('All clear')
    }),
  )

  it.effect('keeps requests and summaries ahead of late cards and respects hidden cards', () =>
    Effect.gen(function* () {
      const late = card('late.check', { title: 'Late check', summary: null, unread: true })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip' })
      const text = Locator.attr('data-part', 'context-strip-text')
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [late, changes, subagents] }))
      strip.expect(text).toHaveText('A revision has conflicts: resolve them before landing · Subagents · 1 running')
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [late, subagents] }))
      strip.expect(text).toHaveText('Subagents · 1 running')
      strip.props(current => ({ ...current, arrangement: { order: [], hidden: [late.id] } }))
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [late, where] }))
      strip.expect(text).toHaveText('Thread context')
    }),
  )

  // Council round 5 (codex-ask13): "1 answered of 1" wore the hollow pending ring.
  // Codex-ask14: the check comes from the card's declared `settled`, never from a "✓" at the end of its words.
  it.effect('reads Questions · answered with the answered check once every question is answered', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', { title: 'Questions', summary: 'answered', settled: 'answered' })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [questions] }))
      strip.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Questions · answered')
      strip.expect(Locator.attr('data-part', 'context-strip-mark')).toHaveAttribute('data-mark', 'done')
    }),
  )

  // Council round 8 (codex-ask17): on a phone "1 waiting" sat right under the card that asks, repeating it.
  it.effect('leaves out the card the run card answers in place while it asks', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', { title: 'Questions', needs: '1 question waits for your answer', answeredInPlace: '1 waiting' })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true, answering: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [questions] }))
      strip.expect(Locator.attr('data-part', 'context-strip')).toHaveAttribute('data-empty', '')
      strip.expect(Locator.text('1 waiting')).toBeAbsent()
    }),
  )

  // The picture of 2026-12-25: "Questions · 3 waiting · Not looked up yet" read as the questions not looked up.
  it.effect('leaves out a card nobody has looked at yet', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', { title: 'Questions', needs: '3 waiting' })
      const cleanUp = card('leftovers.thread', { title: 'Clean-up', summary: 'Not looked up yet', unknown: true })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [questions, cleanUp] }))
      strip.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Questions · 3 waiting')
    }),
  )

  it.effect('keeps the pending ring for a line that only ends in a check mark', () =>
    Effect.gen(function* () {
      const plan = card('plan.steps', { title: 'Plan', summary: 'step 2 ✓' })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [plan] }))
      strip.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('step 2 ✓')
      strip.expect(Locator.attr('data-part', 'context-strip-mark')).toHaveAttribute('data-mark', 'idle')
    }),
  )

  it.effect('leads a settled folded card with the answered check, and an unsettled one with none', () =>
    Effect.gen(function* () {
      const folded = ['agent-loop.questions']
      const settled = yield* loaded([card('agent-loop.questions', { title: 'Questions', summary: 'answered', settled: 'answered' })], { folded })
      settled.expect(Locator.attr('data-part', 'context-card-summary')).toHaveText('answered')
      settled.expect(Locator.attr('data-part', 'context-card-settled')).toHaveCount(1)
      const open = yield* loaded([card('agent-loop.questions', { title: 'Questions', summary: '1 answered of 2' })], { folded })
      open.expect(Locator.attr('data-part', 'context-card-settled')).toBeAbsent()
    }),
  )

  it.effect('names the card of a need that starts with a count, and leaves a need that names its subject as it is', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', { title: 'Questions', needs: '3 waiting' })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [questions] }))
      strip.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Questions · 3 waiting')
    }),
  )

  it.effect('says what is new as a short count with its short anchor beside it, the whole anchor in the header tip and a quiet line', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', {
        title: 'Questions',
        needs: '3 waiting',
        delta: '1 new',
        deltaTip: 'since today 18:06, your last visit',
        deltaShort: 'since 18:06',
      })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [questions] }))
      strip.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('3 waiting · 1 new')
      // The short anchor shows on the line, apart from the count, so the line cuts it before the count.
      strip.expect(Locator.attr('data-part', 'context-strip-anchor')).toHaveText('since 18:06')
      // Its accessible name and its tip carry the whole anchor its "new" counts from.
      const named = 'Thread context: Questions · 3 waiting · 1 new, since today 18:06, your last visit'
      strip.expect(Locator.attr('data-context-strip')).toHaveAttribute('aria-label', named)
      strip.expect(Locator.attr('data-context-strip')).toHaveAttribute('data-tip', 'Questions · 3 waiting · 1 new, since today 18:06, your last visit')
      const column = yield* loaded([questions])
      column.expect(Locator.attr('data-part', 'context-card-delta')).toHaveAttribute('data-tip', 'since today 18:06, your last visit')
      column.expect(Locator.attr('data-part', 'context-card-anchor')).toHaveText('since today 18:06, your last visit')
    }),
  )

  it.effect('leaves to the bar what a narrow pane’s header already shows, and keeps it on a phone whose ⋯ folds it', () =>
    Effect.gen(function* () {
      const landing = { ...changes, needs: null, summary: '2 to land', strip: 'phone' as const }
      const narrow = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: false })
      narrow.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [landing, subagents] }))
      // A count alone names no subject: the line adds its card's name.
      narrow.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Subagents · 1 running')
      const phone = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      phone.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [landing, subagents] }))
      phone.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Changes · 2 to land · Subagents · 1 running')
      // With nothing else to say, the line says what it opens; its tip names the cards.
      const quiet = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: false })
      quiet.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [landing, where] }))
      quiet.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Thread context')
      quiet.expect(Locator.attr('data-context-strip')).toHaveAttribute('data-tip', 'Changes · Where')
      // A card that says nothing, only a way elsewhere (Subagents since round 6), is not named: the stack says it.
      const linkOnly = { ...subagents, summary: null, delta: null, rows: [], strip: 'never' as const }
      const phoneQuiet = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      phoneQuiet.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [where, linkOnly] }))
      phoneQuiet.expect(Locator.attr('data-context-strip')).toHaveAttribute('data-tip', 'Where')
    }),
  )

  it.effect('says what needs you, then the next card that belongs in it, and opens a sheet with every card that Escape closes', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip' })
      scene.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [changes, where, subagents] }))
      // Where the thread runs stays out of the line (`strip: false`); the sheet still shows it.
      scene.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('A revision has conflicts: resolve them before landing · Subagents · 1 running')
      // The sheet takes the focus as it opens and gives it back to the strip as it closes.
      scene
        .click(Locator.inside(Locator.attr('data-part', 'context-strip'), Locator.tag('button')))
        .expectExact(HtmlCommand.Focus.make({ ref: SheetCloseButton }))
      scene.resolve(HtmlCommand.Focus, { found: true })
      scene.expect(Locator.attr('data-part', 'context-sheet-layer')).toHaveAttribute('popover', 'manual')
      assert.strictEqual(HtmlLocator.popoverState(Locator.all(scene.root, Locator.attr('data-part', 'context-sheet-layer'))[0]), 'open')
      scene.expect(Locator.attr('data-part', 'context-sheet')).toExist()
      scene.expect(Locator.attr('data-part', 'context-sheet-title')).toHaveText('Context')
      assert.deepStrictEqual(cardIds(scene), ['workspace.changes', 'host-open.where', 'delegation.subagents'])
      // The first card's actions are pinned in the sheet's footer, drawn once, so the first stop never cuts them.
      scene.expect(Locator.inside(Locator.attr('data-part', 'context-sheet-footer'), Locator.attr('data-context-action', 'land'))).toExist()
      scene.expect(Locator.attr('data-context-action', 'land')).toHaveCount(1)
      scene.keydown(Locator.attr('data-part', 'context-sheet'), 'Escape').expectExact(HtmlCommand.Focus.make({ ref: StripButton }))
      scene.resolve(HtmlCommand.Focus, { found: true })
      scene.expect(Locator.attr('data-part', 'context-sheet')).toBeAbsent()
    }),
  )

  it.effect('only paints the settled check when the leading strip line itself is settled', () =>
    Effect.gen(function* () {
      const answered = card('agent-loop.questions', { title: 'Questions', summary: 'answered', settled: 'answered' })
      const running = card('delegation.subagents', { title: 'Subagents', summary: '1 running' })
      const trailing = yield* HtmlScene.make(ContextColumnNoDeps, {
        ...props,
        part: 'strip',
        arrangement: { order: ['delegation.subagents', 'agent-loop.questions'], hidden: [] },
      })
      trailing.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [running, answered] }))
      trailing.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Subagents · 1 running · Questions · answered')
      trailing.expect(Locator.attr('data-part', 'context-strip-mark')).toHaveAttribute('data-mark', 'idle')

      const leading = yield* HtmlScene.make(ContextColumnNoDeps, {
        ...props,
        part: 'strip',
        arrangement: { order: ['agent-loop.questions', 'delegation.subagents'], hidden: [] },
      })
      leading.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [answered, running] }))
      leading.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Questions · answered · Subagents · 1 running')
      leading.expect(Locator.attr('data-part', 'context-strip-mark')).toHaveAttribute('data-mark', 'done')
    }),
  )

  it.effect('pins the first card that has something to press, below cards that have nothing, with each value in its tone', () =>
    Effect.gen(function* () {
      const row = { state: null, since: null, new: false, divider: null, avatar: null, open: null, links: [] }
      const cleanup = card('leftovers.cleanup', {
        title: 'Clean-up',
        summary: '1 kept · 1 delete',
        rows: [
          { ...row, label: 'Branch x', value: 'Keep', detail: 'No commit recorded, so it may hold newer work', tone: 'warning', wrap: true, lead: true },
          { ...row, label: 'Scratch', value: 'Delete', detail: 'scratch files', tone: 'danger', wrap: true, lead: true },
        ],
        actions: [{ id: 'review', title: 'Review clean-up', icon: null, command: 'page.panel.open', input: {}, primary: true, places: true, quiet: false }],
      })
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip' })
      scene.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [where, cleanup] }))
      scene.click(Locator.inside(Locator.attr('data-part', 'context-strip'), Locator.tag('button')))
      scene.resolve(HtmlCommand.Focus, { found: true })
      scene.expect(Locator.inside(Locator.attr('data-part', 'context-sheet-footer'), Locator.attr('data-context-action', 'review'))).toExist()
      scene.expect(Locator.attr('data-context-action', 'review')).toHaveCount(1)
      // Two rows fit the first stop; a longer plan opens tall, so no row it would act on starts under the fold.
      scene.expect(Locator.attr('data-tall', 'true')).toBeAbsent()
      const long = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip' })
      const longer = { ...cleanup, rows: [...cleanup.rows, { ...row, label: 'Wake', value: 'Turn off', detail: null, wrap: true, lead: true }] }
      long.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [where, longer] }))
      long.click(Locator.inside(Locator.attr('data-part', 'context-strip'), Locator.tag('button')))
      long.resolve(HtmlCommand.Focus, { found: true })
      long.expect(Locator.attr('data-part', 'context-sheet')).toHaveAttribute('data-tall', 'true')
      const column = yield* loaded([cleanup])
      column.expect(Locator.attr('data-tone', 'danger')).toHaveText('Delete')
      column.expect(Locator.attr('data-tone', 'warning')).toHaveText('Keep')
      // A leading value comes before the words it is about, once.
      column.expect(Locator.attr('data-part', 'context-row-value')).toHaveCount(2)
      column.expect(Locator.attr('data-context-card', 'leftovers.cleanup')).toHaveText(/KeepBranch x.*DeleteScratch/u)
    }),
  )

  it.effect("a sheet with one card adds no title of its own: the card's header names it, once", () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip' })
      scene.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [changes] }))
      scene
        .click(Locator.inside(Locator.attr('data-part', 'context-strip'), Locator.tag('button')))
        .expectExact(HtmlCommand.Focus.make({ ref: SheetCloseButton }))
      scene.resolve(HtmlCommand.Focus, { found: true })
      scene.expect(Locator.attr('data-part', 'context-sheet-title')).toBeAbsent()
      scene.expect(Locator.attr('data-part', 'context-sheet-close')).toExist()
      scene.expect(Locator.inside(Locator.attr('data-part', 'context-sheet'), Locator.text('Changes', { exact: true }))).toHaveCount(1)
    }),
  )

  // r54 (Linear's issue properties, GitHub's PR sidebar, VS Code's Open to the Side): a name with its path on hover and in
  // the copy, a count that opens its view, and a panel action whose chevron offers every place the dock has.
  it.effect('draws label and value rows: the path on hover and in the copy, a count that opens its view', () =>
    Effect.gen(function* () {
      const folder = card('host-open.where', {
        title: 'Where',
        facts: [
          {
            label: 'Folder',
            value: 'notrecode own workspace',
            icon: 'folder',
            tip: '/w/notrecode-threads/thread-1',
            copy: '/w/notrecode-threads/thread-1',
            open: null,
          },
          {
            label: 'Files',
            value: '3',
            icon: 'file',
            tip: null,
            copy: null,
            open: { command: 'page.panel.open', input: { kind: 'review', params: { threadId: 't1' } } },
          },
        ],
      })
      const scene = yield* loaded([folder])
      scene.expect(Locator.attr('data-context-fact', 'Folder')).toHaveText(/Folder.*notrecode own workspace/su)
      scene.expect(Locator.attr('data-context-fact-value', 'Folder')).toHaveAttribute('data-tip', '/w/notrecode-threads/thread-1')
      scene.click(Locator.attr('data-context-copy', 'Folder')).expectExact(CopyFact.make({ label: 'Folder', text: '/w/notrecode-threads/thread-1' }))
      scene.resolve(CopyFact, ContextColumnMessage.Copied({ label: 'Folder', copied: true }))
      scene
        .click(Locator.attr('data-context-fact-value', 'Files'))
        .emitted(ContextColumnEvents.Ran({ command: 'panel.open', input: { kind: 'review', params: { threadId: 't1' } } }))
    }),
  )

  it.effect('a panel action that declares no places is one plain button, with no caret beside it', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', {
        title: 'Questions',
        actions: [
          {
            id: 'open-questions',
            title: 'Open in Questions',
            icon: 'chat',
            command: 'page.panel.open',
            input: { kind: 'questions.questions', params: { thread: 't1' } },
            primary: false,
            places: false,
            quiet: true,
          },
        ],
      })
      const scene = yield* loaded([questions])
      // A way into a fuller view is a quiet text button, never a box beside the rows.
      scene.expect(Locator.attr('data-context-action', 'open-questions')).toHaveAttribute('data-quiet', '')
      scene.expect(Locator.attr('data-context-place')).toBeAbsent()
    }),
  )

  // Owner 2026-12-19: Review in the Changes card's title row was an empty box before its chevron: it named an icon the page
  // had no mask for, and a head verb hid its words behind that icon.
  it.effect('a head verb whose icon the page cannot draw keeps its words', () =>
    Effect.gen(function* () {
      const review = card('workspace.changes', {
        title: 'Changes',
        actions: [
          {
            id: 'review',
            title: 'Review',
            icon: 'no-such-icon',
            command: 'page.panel.open',
            input: { kind: 'review' },
            primary: false,
            places: true,
            quiet: false,
            head: true,
          },
          {
            id: 'graph',
            title: 'VCS graph',
            icon: 'branch',
            command: 'page.panel.open',
            input: { kind: 'vcs-history' },
            primary: false,
            places: true,
            quiet: false,
            head: true,
          },
        ],
      })
      const scene = yield* loaded([review], { phone: false })
      // Its words are its label, not a hidden name behind a tip on an empty box.
      scene.expect(Locator.attr('data-context-action', 'review')).toHaveText('Review')
      assert.deepStrictEqual(
        Locator.all(scene.root, Locator.attr('data-context-action', 'review')).map(node => node.attrs?.['data-tip']),
        [undefined],
      )
      scene.expect(Locator.attr('data-context-action', 'graph')).toHaveAttribute('data-tip', 'VCS graph')
    }),
  )

  it.effect('a panel action opens where its view goes by default, and its chevron offers every place the dock has', () =>
    Effect.gen(function* () {
      const graph = card('workspace.changes', {
        title: 'Changes',
        actions: [
          {
            id: 'graph',
            title: 'VCS graph',
            icon: 'branch',
            command: 'page.panel.open',
            input: { kind: 'vcs-history', params: { threadId: 't1' } },
            primary: false,
            places: true,
            quiet: false,
          },
        ],
      })
      const scene = yield* loaded([graph])
      scene
        .click(Locator.attr('data-context-action', 'graph'))
        .emitted(ContextColumnEvents.Ran({ command: 'panel.open', input: { kind: 'vcs-history', params: { threadId: 't1' } } }))
      scene.expect(Locator.attr('data-context-place-item')).toBeAbsent()
      // The places are the kit's menu (a top-layer popover no card clips), anchored to the chevron it opened from.
      const menu = 'place:context-p1-workspace-changes-place-graph'
      scene.click(Locator.attr('data-context-place', 'graph')).expect(Locator.attr('data-context-place-item')).toHaveCount(5)
      scene.expect(Locator.attr('data-context-place', 'graph')).toHaveAttribute('aria-controls', 'context-p1-workspace-changes-place-graph-menu')
      // This scene is a phone: its sheet has no room below the last card, so the places open above the chevron.
      scene.expect(Locator.attr('data-context-place-menu')).toHaveAttribute('data-context-place-menu', 'above')
      // A wide pane keeps the popover under the chevron, so it never covers the facts its card just showed.
      const wide = yield* loaded([graph], { phone: false })
      wide.click(Locator.attr('data-context-place', 'graph'))
      wide.expect(Locator.attr('data-context-place-menu')).toHaveAttribute('data-context-place-menu', 'below')
      scene
        .childEmit(Menu, menu, MenuEvents.Picked({ value: 'bottom' }))
        .emitted(ContextColumnEvents.Ran({ command: 'panel.open', input: { kind: 'vcs-history', params: { threadId: 't1' }, to: 'bottom' } }))
      scene.expect(Locator.attr('data-context-place-item')).toBeAbsent()
      // Escape or a press outside asks the menu to close; the chevron's own press toggles it instead.
      scene.click(Locator.attr('data-context-place', 'graph'))
      scene.childEmit(Menu, menu, MenuEvents.RequestedClose({ reason: 'escape-key' }))
      scene.expect(Locator.attr('data-context-place-item')).toBeAbsent()
      // The last row resets this device's place for the kind: the next open lands where the view declares again.
      scene.click(Locator.attr('data-context-place', 'graph'))
      scene.expect(Locator.attr('data-context-place-reset')).toHaveCount(1)
      scene
        .childEmit(Menu, menu, MenuEvents.Picked({ value: 'reset' }))
        .emitted(ContextColumnEvents.Ran({ command: 'panel.place.reset', input: { kind: 'vcs-history' } }))
      scene.expect(Locator.attr('data-context-place-item')).toBeAbsent()
    }),
  )
})

describe('the context column never waits forever', () => {
  it.effect('a read that fails or runs out of time shows why with Retry, never a skeleton for good', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, props)
      scene.subscription(cardsRead(), ContextColumnMessage.LoadFailed({ message: 'the server did not answer within 15s' }))
      scene.expect(Locator.attr('data-part', 'context-loading')).toBeAbsent()
      scene.expect(Locator.attr('data-part', 'context-failed')).toHaveText(/did not answer within 15s/u)
      scene.click(Locator.attr('data-part', 'context-retry'))
      scene.expect(Locator.attr('data-part', 'context-loading')).toExist()
      scene.subscription(cardsRead(1), ContextColumnMessage.Loaded({ threadId: 't1', cards: [where] }))
      scene.expect(Locator.attr('data-part', 'context-failed')).toBeAbsent()
      // A later read that fails keeps the cards already drawn.
      scene.subscription(cardsRead(1), ContextColumnMessage.LoadFailed({ message: 'Disconnected' }))
      scene.expect(Locator.attr('data-context-card', 'host-open.where')).toExist()
      scene.expect(Locator.attr('data-part', 'context-failed')).toBeAbsent()
    }),
  )
})
