// @vitest-environment happy-dom
import { NavigateListRows } from '@notrecode/web-plugin/list-keys'
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { questionBoardOf } from '@notrecode/agent-loop/question-board'
import type { QuestionRow } from '@notrecode/agent-loop/questions'
import { questionsCard } from '@notrecode/agent-loop/ui-metadata'
import { Questions, QuestionsMessage, ReadOpening, ReadThreadsSeen, questionsUrl } from '@notrecode/agent-loop/ui/questions'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { cardTabsChild } from '@notrecode/web-plugin/card-tabs'
import { Effect } from 'effect'
import { ContextColumnMessage, ContextColumnNoDeps } from '../src/web/views/context-column-component.ts'

/** The panel's live read of a scope, as a scene feeds it; `asked` counts the answers given in the panel. */
const boardRead = (thread: string, asked = 0, status = 'open') => Subscription.keyOf('boardRead', [thread, asked, status, 'all', '', ''])

// The key of the page the panel reads first; only a watch of the page reads it, and this test sends none.
const firstPageKey = (threadId: string, group = 'open') => JSON.stringify({ threadId, group, direction: 'all' })

/**
 * "New" means unread in the row's own thread (lead, round 9): each thread's Questions card and the Questions panel across
 * threads draw their dots from one fixture, and the rendered dots must name the same rows, with the same counts.
 */

const row = (over: Partial<QuestionRow> & Pick<QuestionRow, 'id' | 'text' | 'threadId' | 'askedAt'>): QuestionRow => ({
  source: 'question',
  direction: 'asked-me',
  directionText: 'Asked you',
  participant: 'agent:coder',
  anchor: null,
  status: 'open',
  detail: '',
  mark: 'waiting',
  options: [],
  multiSelect: false,
  allowCustom: true,
  answer: null,
  proposal: null,
  links: [],
  link: null,
  answeredAt: null,
  othersAnsweredAt: null,
  updatedAt: over.askedAt,
  expiresAt: null,
  needsPerson: true,
  followUp: false,
  missingWorkLink: false,
  path: null,
  line: null,
  cardDetail: '',
  cardText: '',
  cardValue: '',
  cardWho: '',
  cardWhoName: '',
  cardMark: '',
  cardNewAt: null,
  age: '',
  latestAnswer: false,
  ...over,
})

// Thread t-1 was last read at 100 and t-2 at 300: "Publish on Friday?" (250) is new against t-1's read but not against its
// own thread's, the case a single device-wide baseline got wrong.
const seen = { 't-1': 100, 't-2': 300 } as const
const rows = [
  row({ id: 'q:new00001', text: 'Ship the composer behind a flag?', threadId: 't-1', askedAt: 150 }),
  row({ id: 'q:old00001', text: 'Which mockup?', threadId: 't-1', askedAt: 40 }),
  row({ id: 'q:old00002', text: 'Rename the package?', threadId: 't-1', askedAt: 60 }),
  row({
    id: 'q:ans00001',
    text: 'Keep the old API?',
    threadId: 't-1',
    status: 'answered',
    mark: 'done',
    needsPerson: false,
    askedAt: 50,
    answeredAt: 160,
    updatedAt: 160,
    answer: { kind: 'text', text: 'no', selected: [], custom: 'no', by: 'person:alice', at: 160, messageId: null },
  }),
  row({ id: 'q:rel00001', text: 'Publish on Friday?', threadId: 't-2', askedAt: 250, participant: 'agent:writer' }),
  row({ id: 'q:rel00002', text: 'Tag the release?', threadId: 't-2', askedAt: 350, participant: 'agent:writer' }),
]
const boardOf = (only: ReadonlyArray<QuestionRow>) => questionBoardOf(only, { now: 400, viewer: 'person:alice' })

type Root = Parameters<typeof Locator.all>[0]

/** The labels of the rows a rendered card dots. */
const cardDots = (root: Root): ReadonlyArray<string> =>
  Locator.all(root, Locator.attr('data-part', 'context-row'))
    .filter(node => Locator.all(node, Locator.attr('data-new', 'true')).length > 0)
    .map(node => String(Locator.all(node, Locator.attr('data-tip'))[0]?.attrs?.['data-tip'] ?? ''))

/** The question texts of the rows a rendered panel dots. */
const panelDots = (root: Root): ReadonlyArray<string> =>
  Locator.all(root, Locator.attr('data-question-row'))
    .filter(node => Locator.all(node, Locator.attr('data-question-new', 'true')).length > 0)
    .map(node => rows.find(each => each.id === node.attrs?.['data-question-row'])?.text ?? '')

const renderedCard = (threadId: 't-1' | 't-2') =>
  Effect.gen(function* () {
    const since = seen[threadId]
    const card = ContextCards.view({ now: 0, card: questionsCard, answer: boardOf(rows.filter(each => each.threadId === threadId)), threadId, since })
    assert.isNotNull(card)
    const scene = yield* HtmlScene.make(ContextColumnNoDeps, {
      panel: 'p1',
      part: 'column',
      threadId,
      since,
      open: null,
      folds: { 'agent-loop.questions': { open: true, attention: null } },
      width: 320,
      phone: false,
      answering: false,
      arrangement: { order: [], hidden: [] },
    })

    scene.subscription(Subscription.keyOf('read', [threadId, since, 0]), ContextColumnMessage.Loaded({ threadId, cards: card === null ? [] : [card] }))
    return scene
  })

describe('the Questions card and the panel across threads dot the same rows', () => {
  it.effect('each row is new against its own thread’s last read, on both rendered surfaces', () =>
    Effect.gen(function* () {
      const panel = yield* HtmlScene.make(Questions, {})
      panel
        .resolve(questionsUrl.reading, { ...questionsUrl.defaults })
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: '', item: '', review: '' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead(''), QuestionsMessage.Loaded({ key: firstPageKey(''), board: boardOf(rows), drawn: boardOf(rows), now: 400 }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .expectHas(ReadThreadsSeen.make({ threads: ['t-1', 't-2'] }))
        .resolve(
          ReadThreadsSeen,
          QuestionsMessage.SawThreads({
            seen: [
              { thread: 't-1', at: seen['t-1'] },
              { thread: 't-2', at: seen['t-2'] },
            ],
          }),
        )
      const first = yield* renderedCard('t-1')
      const second = yield* renderedCard('t-2')
      const dotted = panelDots(panel.root)
      for (const [threadId, card] of [
        ['t-1', first],
        ['t-2', second],
      ] as const) {
        const own = dotted.filter(text => rows.some(each => each.text === text && each.threadId === threadId))
        assert.deepStrictEqual(own.toSorted(), cardDots(card.root).toSorted(), `the panel dots ${threadId}'s rows as its card does`)
        card.expect(Locator.attr('data-part', 'context-card-delta')).toHaveText(`${String(own.length)} new`)
      }
      assert.deepStrictEqual(dotted.toSorted(), ['Ship the composer behind a flag?', 'Tag the release?'])
      // Across threads the header anchors on the earliest last read among the new rows' threads: both are new since it.
      panel.expect(Locator.attr('data-questions-new', 'needs')).toHaveText(/^·2 new since /u)
    }),
  )

  it.effect('the card’s latest answer and the Answered tab both say when it was answered, not when it was asked', () =>
    Effect.gen(function* () {
      const now = Date.UTC(2026, 11, 9, 14, 0)
      const answered = row({
        id: 'q:ans00002',
        text: 'Keep the old API?',
        threadId: 't-1',
        status: 'answered',
        mark: 'done',
        needsPerson: false,
        askedAt: now - 3 * 86_400_000,
        answeredAt: now - 5 * 60_000,
        updatedAt: now - 5 * 60_000,
        answer: { kind: 'text', text: 'no', selected: [], custom: 'no', by: 'person:alice', at: now - 5 * 60_000, messageId: null },
        links: [{ kind: 'commit', value: '373bd54b9e21c7a0' }],
        link: { kind: 'commit', value: '373bd54b9e21c7a0', label: '373bd54b' },
      })
      const waiting = row({ id: 'q:wait0001', text: 'Which mockup?', threadId: 't-1', askedAt: now - 2 * 86_400_000 })
      const board = questionBoardOf([waiting, answered], { now, viewer: 'person:alice' })
      const card = ContextCards.view({ now: 0, card: questionsCard, answer: board, threadId: 't-1', since: null })
      const column = yield* HtmlScene.make(ContextColumnNoDeps, {
        panel: 'p1',
        part: 'column',
        threadId: 't-1',
        since: null,
        open: null,
        folds: { 'agent-loop.questions': { open: true, attention: null } },
        width: 320,
        phone: false,
        answering: false,
        arrangement: { order: [], hidden: [] },
      })
      column.subscription(Subscription.keyOf('read', ['t-1', null, 0]), ContextColumnMessage.Loaded({ threadId: 't-1', cards: card === null ? [] : [card] }))
      // The header says who it waits on; an open row's meta line says who asked and how long ago, the answer who and when.
      column.expect(Locator.attr('data-part', 'context-card-summary')).toHaveText('1 waiting')
      const texts = (part: string) => Locator.all(column.root, Locator.attr('data-part', part)).map(node => Locator.textOf(node))
      assert.lengthOf(texts('context-row-meta'), 1)
      assert.match(texts('context-row-meta')[0] ?? '', /^\S+·2d$/u)
      // The card opens on Unanswered; the latest answer sits under its Answered tab, a flat list with no "Latest answer" rule.
      column.childEmit(cardTabsChild.component, 'context-card-tabs:agent-loop.questions', cardTabsChild.selected('answered'))
      assert.deepStrictEqual(texts('context-row-value'), ['You answered·5m'])
      // The latest answer is three lines (after its screen-reader state): the question, the answer's words, then when · the commit.
      const latest = Locator.all(column.root, Locator.attr('data-state', 'done'))[0]
      assert.isDefined(latest)
      // Council round 7 (codex-ask16): the transcript's record, not an initial tile: the answered glyph, then "You answered".
      assert.strictEqual(Locator.textOf(latest ?? { text: '' }), 'doneKeep the old API?noYou answered·5m·commit 373bd54b')
      assert.lengthOf(Locator.all(latest ?? column.root, Locator.attr('data-part', 'context-row-avatar')), 0)
      assert.lengthOf(Locator.all(latest ?? column.root, Locator.attr('data-part', 'context-row-mark')), 1)
      column.expect(Locator.attr('data-context-action', 'open-questions')).toHaveAttribute('data-quiet', '')
      const panel = yield* HtmlScene.make(Questions, {})
      panel
        .resolve(questionsUrl.reading, { ...questionsUrl.defaults, status: 'answered' })
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item: '', review: '' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead('t-1', 0, 'answered'), QuestionsMessage.Loaded({ key: firstPageKey('t-1', 'answered'), board, drawn: board, now }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: null }] }))
        .expect(Locator.attr('data-question-meta'))
        .toHaveText('coder·answered 5m·You answered')
      // When it was answered sits on the meta line before who answered, its words for a screen reader and in its tip.
      panel.expect(Locator.attr('data-question-age')).toHaveText('answered 5m')
      panel.expect(Locator.attr('data-question-age')).toHaveAttribute('data-tip', 'answered 5m')
    }),
  )
})
