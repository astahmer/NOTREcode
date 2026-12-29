import { fileInput, StoredPicture } from '@notrecode/threads/web/answer-files'
import { Component, Subscription } from '@effect/ui'
import { NavigateListRows } from '@notrecode/web-plugin/list-keys'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { RadioGroup, RadioGroupEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { PluginComposer } from '@notrecode/web-plugin/composer'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect, Schema } from 'effect'
import { ContextCard, ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { questionsBoard } from '../src/question-contracts.ts'
import { AnswerOverlay } from '../src/ui/answer-overlay.ts'
import { QuestionNames, questionBoardOf } from '../src/question-board.ts'
import type { QuestionBoard, QuestionRow } from '../src/question-contracts.ts'
import { questionsCard, questionsPanel } from '../src/ui-metadata.ts'
import {
  AnswerQuestion,
  Questions,
  QuestionsMessage,
  ReadOpening,
  ReadThreadsSeen,
  RememberQuestionFolds,
  UseReplyCommand,
  questionsUrl,
  QuestionsReachEnd,
  ReadPage,
  ReloadPages,
  SettleSearch,
} from '../src/ui/questions.ts'
import { VisualReview, VisualReviewEvents } from '../src/ui/visual-review.ts'

/**
 * The panel's live first-page read of a scope, as a scene feeds it: the thread, `asked` (the answers given in the panel),
 * then the tab, the direction and the settled search the page was asked for.
 */
const boardRead = (thread: string, asked = 0, status: 'open' | 'answered' | 'history' = 'open', direction = 'all', search = '', project = '') =>
  Subscription.keyOf('boardRead', [thread, asked, status, direction, search, project])

/**
 * The Questions panel (`plugins/agent-loop/README.md`): one list of "Asked you" and "You asked",
 * grouped Open / Answered / History, an open row answering in place through `questions.answer`, a proposed reply
 * confirmed with one press, and every filter in the panel's own URL state — so two panels keep their own view (rule 7).
 */

const row = (over: Partial<QuestionRow> & Pick<QuestionRow, 'id' | 'text' | 'status' | 'detail'>): QuestionRow => ({
  source: 'question',
  direction: 'asked-me',
  directionText: 'Asked you',
  participant: 'agent:coder',
  threadId: 't-1',
  anchor: null,
  mark: 'idle',
  options: [],
  multiSelect: false,
  allowCustom: true,
  answer: null,
  proposal: null,
  links: [],
  link: null,
  askedAt: 1,
  answeredAt: null,
  othersAnsweredAt: null,
  updatedAt: 1,
  expiresAt: null,
  needsPerson: false,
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

const rows: ReadonlyArray<QuestionRow> = [
  row({
    id: 'q:bbbbbbbb',
    text: 'Ship on **Friday**?',
    status: 'open',
    detail: 'Open · reply ready: yes',
    mark: 'waiting',
    needsPerson: true,
    options: [
      { label: 'yes', description: null },
      { label: 'no', description: null },
    ],
    proposal: { messageId: 'm-42', selected: ['yes'], custom: null, by: 'agent:coder', at: 4 },
    askedAt: 4,
    updatedAt: 9,
    age: 'now',
  }),
  row({
    id: 'q:aaaaaaaa',
    text: 'Keep the old API?',
    status: 'answered',
    detail: '→ no',
    mark: 'done',
    answer: { kind: 'choice', text: 'no', selected: ['no'], custom: null, by: 'alice', at: 20, messageId: null },
    answeredAt: 20,
    updatedAt: 20,
    age: 'now',
    followUp: true,
    links: [{ kind: 'commit', value: '940b0ff3' }],
    link: { kind: 'commit', value: '940b0ff3', label: '940b0ff3' },
  }),
  row({
    id: 'a:ak000001',
    source: 'ask',
    direction: 'me-asked',
    directionText: 'You asked',
    participant: null,
    text: 'Show the Questions card on a phone',
    status: 'built',
    detail: 'Built · #2 to land',
    mark: 'waiting',
    needsPerson: false,
    followUp: true,
    missingWorkLink: true,
    path: 'plans/work/asks.md',
    line: 9,
  }),
  row({
    id: 'q:cccccccc',
    text: 'Rename the package?',
    status: 'withdrawn',
    detail: 'Withdrawn',
    mark: 'idle',
    threadId: null,
  }),
]

const board: QuestionBoard = {
  viewer: 'person:alice',
  rows,
  listed: rows,
  card: [rows[0]!, rows[1]!],
  unanswered: [rows[0]!],
  answered: [rows[1]!],
  counts: { total: 4, needsYou: 2, waiting: 2, listed: 4, open: 2, answered: 1, history: 1, landed: 0, withdrawn: 1, missingWorkLink: 1 },
  settled: '',
  groups: { open: 1, answered: 2, history: 1, needs: 1 },
  next: null,
  opened: null,
  othersAnswered: [],
}

/** The board `questions.board` reads once Ship on Friday is answered: the row no longer needs anyone. */
const answeredBoard: QuestionBoard = {
  ...board,
  rows: rows.map((each): QuestionRow => (each.id === 'q:bbbbbbbb' ? { ...each, status: 'answered', needsPerson: false, mark: 'done' } : each)),
}

const empty: QuestionBoard = {
  viewer: 'person:alice',
  rows: [],
  groups: { open: 0, answered: 0, history: 0, needs: 0 },
  next: null,
  opened: null,
  othersAnswered: [],
  card: [],
  listed: [],
  unanswered: [],
  answered: [],
  counts: { total: 0, needsYou: 0, waiting: 0, listed: 0, open: 0, answered: 0, history: 0, landed: 0, withdrawn: 0, missingWorkLink: 0 },
  settled: '',
}

/** The panel across threads, with the viewer's last read of `t-1` (`null`: never read, nothing is new). */
const opened = (url: Partial<typeof questionsUrl.defaults> = {}, boardValue: QuestionBoard = board, seenAt: number | null = null) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Questions, {})
    const scope = { ...questionsUrl.defaults, ...url }

    s.resolve(questionsUrl.reading, scope)
      .resolve(ReadOpening, QuestionsMessage.Opened({ thread: '', item: '', review: '' }))
      .resolve(questionsUrl.writing, undefined)
      .subscription(boardRead('', 0, scope.status, scope.direction, scope.q), loadedPage({ board: boardValue }))
    if (boardValue.rows.length > 0) s.expectMount(NavigateListRows({ row: '[data-question-row]' }))
    if (boardValue.rows.some(each => each.threadId !== null)) s.resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: seenAt }] }))
    return s
  })

describe('QuestionNames', () => {
  it('names an MCP client by its bare name, as it names an agent or a person', () => {
    assert.deepStrictEqual(
      ['mcp:claude-code', 'agent:coder', 'person:ana', 'person:me'].map(participant => QuestionNames.of(participant, 'person:me')),
      ['claude-code', 'coder', 'ana', 'You'],
    )
  })
})

describe('the card and the panel agree on what is new', () => {
  // One fixture, both surfaces: three open questions (one asked after the viewer's last read at 100, two before) and an
  // answer given after it. The card (ContextCards.view with since 100) and the panel pinned to the thread (threads.seen
  // at 100) must dot exactly the same rows, and the panel keeps the old ones under its "Earlier" rule.
  const seen = 100
  const fixture = questionBoardOf(
    [
      row({ id: 'q:new00001', text: 'Ship the composer behind a flag?', status: 'open', detail: '', needsPerson: true, askedAt: 150, updatedAt: 150 }),
      row({ id: 'q:old00001', text: 'Which mockup?', status: 'open', detail: '', needsPerson: true, askedAt: 40, updatedAt: 40 }),
      row({ id: 'q:old00002', text: 'Rename the package?', status: 'open', detail: '', needsPerson: true, askedAt: 60, updatedAt: 60 }),
      row({
        id: 'q:ans00001',
        text: 'Keep the old API?',
        status: 'answered',
        detail: '→ no',
        askedAt: 50,
        answeredAt: 160,
        updatedAt: 160,
        answer: { kind: 'text', text: 'no', selected: [], custom: 'no', by: 'person:alice', at: 160, messageId: null },
      }),
    ],
    { now: 200, viewer: 'person:alice' },
  )

  it.effect('an answered row shows the pictures its answer came with and names its files', () =>
    Effect.gen(function* () {
      const uri = `artifact:sha256:${'a'.repeat(64)}`
      const attachments = [
        { _tag: 'AttachmentRef' as const, name: 'shot.png', mediaType: 'image/png', uri },
        { _tag: 'AttachmentRef' as const, name: 'run.log', mediaType: 'text/plain', uri },
      ]
      const board = questionBoardOf(
        fixture.rows.map(each => (each.id === 'q:ans00001' && each.answer !== null ? { ...each, answer: { ...each.answer, attachments } } : each)),
        { now: 200, viewer: 'person:alice' },
      )
      const s = yield* HtmlScene.make(Questions, {})
      s.resolve(questionsUrl.reading, { ...questionsUrl.defaults, status: 'answered' })
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item: 'q:ans00001', review: '' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead('t-1', 0, 'answered'), loadedPage({ board }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .expectMount(StoredPicture({ uri, threadId: board.rows.find(each => each.id === 'q:ans00001')?.threadId ?? '' }))
        .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: seen }] }))
      s.expect(Locator.inside(Locator.attr('data-answer-pictures'), Locator.attr('alt', 'shot.png'))).toExist()
      s.expect(Locator.attr('data-question-quote')).toHaveText(/run\.log/u)
    }),
  )

  it.effect('dots the same rows on the card and in the panel, and the panel puts only the old ones under Earlier', () =>
    Effect.gen(function* () {
      const card = ContextCards.view({ now: 0, card: questionsCard, answer: fixture, threadId: 't-1', since: seen })
      const cardNew = (card?.rows ?? []).filter(each => each.new).map(each => each.label)
      assert.deepStrictEqual(cardNew, ['Ship the composer behind a flag?'], 'the answer under "Latest answer" shows its check, not a dot')
      // The card counts exactly the dots it draws: the panel's open "1 new"; the answer is told apart by its check.
      // A short count on the header's one line ("Questions · 3 waiting · 1 new"); its anchor is the tip and a quiet line.
      assert.strictEqual(card?.delta, '1 new')
      assert.match(card?.deltaTip ?? '', /^since .+, your last visit$/u)
      assert.strictEqual(card?.needs, '3 waiting')
      const pinned = (status: 'open' | 'answered', item = '') =>
        Effect.gen(function* () {
          const scene = yield* HtmlScene.make(Questions, {})

          return scene
            .resolve(questionsUrl.reading, { ...questionsUrl.defaults, status })
            .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item, review: '' }))
            .resolve(questionsUrl.writing, undefined)
            .subscription(boardRead('t-1', 0, status), loadedPage({ board: fixture }))
            .expectMount(NavigateListRows({ row: '[data-question-row]' }))
            .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: seen }] }))
        })
      const s = yield* pinned('open')
      s.expectMount(fileInput({})).expectMount(PluginComposer.Completion({}))
      // The open tab draws the card's open rows; the answered one is checked on its own tab below.
      for (const each of fixture.card.filter(row => row.status === 'open'))
        s.expect(
          Locator.inside(Locator.attr('data-question-row', each.id), Locator.attr('data-question-new', cardNew.includes(each.text) ? 'true' : 'false')),
        ).toExist()
      // The open tab: one new row counted in the group's header, the two old ones after the one "Earlier" rule.
      s.expect(Locator.attr('data-questions-new', 'needs')).toHaveText(/^·1 new since /u)
      // "Needs you 3" counts every row under it; "Earlier · 2" is a quiet divider inside it holding the two old rows, with
      // no glyph of its own, so it never reads as a second group.
      s.expect(Locator.attr('data-questions-group-head', 'needs')).toHaveText(/^Needs you3/u)
      s.expect(Locator.attr('data-questions-divider', 'needs-earlier')).toHaveText('Earlier · 2')
      s.expect(Locator.inside(Locator.attr('data-questions-subgroup', 'needs-earlier'), Locator.attr('data-question-row'))).toHaveCount(2)
      s.expect(Locator.inside(Locator.attr('data-questions-divider', 'needs-earlier'), Locator.attr('data-questions-mark'))).toHaveCount(0)
      // The list ends on a count line, not empty space: this tab's rows, then what the other tabs hold.
      s.expect(Locator.attr('data-questions-tally')).toHaveText(/^3 open·\d+ answered/u)
      s.expect(Locator.attr('data-question-new', 'true')).toHaveCount(1)
      // The meta line reads who · where · when · state: an open row under "Needs you" ends on how long it has waited.
      s.expect(Locator.inside(Locator.attr('data-question-row', 'q:old00001'), Locator.attr('data-question-age'))).toHaveAttribute('data-tip', /^waiting \S+$/u)
      s.expect(Locator.inside(Locator.attr('data-question-row', 'q:old00001'), Locator.attr('data-question-meta'))).toHaveText(/^coder·waiting \S+$/u)
      // The viewer gave this answer: it is never new to them, on the Answered tab as under the card's "Latest answer".
      const answered = yield* pinned('answered', 'q:ans00001')
      answered.expect(Locator.inside(Locator.attr('data-question-row', 'q:ans00001'), Locator.attr('data-question-new', 'false'))).toExist()
      answered.expect(Locator.attr('data-questions-new', 'answered')).toBeAbsent()
      // Its header carries the card's check for done, never a filled dot (a dot only means new).
      answered.expect(Locator.inside(Locator.attr('data-questions-group'), Locator.attr('data-questions-mark', 'check'))).toExist()
      // The reader answered it: "You answered", never their own participant name, said once in the open row: under the
      // quote, not again on the meta line.
      answered.expect(Locator.attr('data-question-answered-by')).toHaveText(/^You answered·/u)
      answered.expect(Locator.inside(Locator.attr('data-question-row', 'q:ans00001'), Locator.attr('data-question-state'))).toBeAbsent()
      // "Needs you" wears the neutral ring: the new dot is the header's only colour.
      s.expect(Locator.inside(Locator.attr('data-questions-group-head', 'needs'), Locator.attr('data-questions-mark', 'ring'))).toExist()
    }),
  )

  it('reads a question on the card without its fenced preview', () => {
    const board = questionBoardOf(
      [
        row({
          id: 'q:fence001',
          text: 'Which header layout?\n\n```html preview Header\n<div style="padding:8px">Short header mock</div>\n```\n\nPick **one**.',
          status: 'open',
          detail: '',
          needsPerson: true,
        }),
      ],
      { now: 200, viewer: 'person:alice' },
    )
    const card = ContextCards.view({ now: 0, card: questionsCard, answer: board, threadId: 't-1', since: 0 })
    assert.deepStrictEqual(
      (card?.rows ?? []).map(each => each.label),
      ['Which header layout? Pick **one**.'],
    )
  })
})

/** The scope key of a first-page read: the thread, the tab, the direction and the settled search. */
/** The key of a page of the Open tab the panel reads (the input `questions.board` takes), the page after a cursor when given. */
const pageKey = (input: { readonly after?: string; readonly limit?: number } = {}) =>
  AnswerOverlay.keyOf(questionsBoard, { group: 'open', direction: 'all', ...input })

// The key the panel writes for its filters, as `[thread, status, direction, search]` JSON: pinned here as the fixture it is.
const scopeKey = (status: 'open' | 'answered' | 'history' = 'open', direction = 'all', search = '') => JSON.stringify(['', status, direction, search, ''])

// A page as the panel is sent it: its key is the input the tab reads, and what it draws first is the board read itself.
const loadedPage = (fields: Omit<Parameters<typeof QuestionsMessage.Loaded>[0], 'key' | 'drawn'>) =>
  QuestionsMessage.Loaded({ key: pageKey(), drawn: fields.board, ...fields })
// A page after the last row, read after the cursor it names.
const addedPage = (fields: Omit<Parameters<typeof QuestionsMessage.PageAdded>[0], 'key' | 'drawn'>) =>
  QuestionsMessage.PageAdded({ key: pageKey({ after: fields.after }), drawn: fields.board, ...fields })

/** The Answered tab's page: the two rows the server keeps there. */
const answeredTab: QuestionBoard = { ...board, rows: [rows[1]!, rows[2]!] }

/** A visual review no loaded page holds: the window opens it from its own read of the row. */
const offPageReview = (id: string) =>
  row({
    id,
    text: 'Is the new header good?',
    status: 'open',
    detail: '',
    needsPerson: true,
    review: { changes: [{ title: 'Header', note: '', after: 'after', before: 'before', replaced: null, mark: null }] },
  })

describe('the Questions list corrections of part 3', () => {
  const first = { ...board, rows: [rows[0]!], next: 'cursor-1' }
  const late = { ...rows[0]!, id: 'q:eeeeeeee', text: 'Late?' }
  const next = { ...rows[0]!, id: 'q:dddddddd', text: 'Second?' }
  const readAfter = (after: string) => ({
    threadId: '',
    group: 'open' as const,
    direction: 'all' as const,
    search: '',
    project: '',
    after,
    filter: scopeKey('open'),
  })

  // A1: Back, Forward or a link that changes the search shows the search the URL names, in the list and in the read.
  it.effect('a URL that changes the search reads that search, and the list follows it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.subscription('questionsUrl', QuestionsMessage.ReadUrl({ ...questionsUrl.defaults, q: 'abc' }))
      s.subscription(boardRead('', 0, 'open', 'all', 'abc'), loadedPage({ board: { ...board, rows: [rows[0]!] }, filter: scopeKey('open', 'all', 'abc') }))
      // The list is keyed by its tab and search, so the new search mounts it again.
      s.expectMount(NavigateListRows({ row: '[data-question-row]' }))
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toExist()
    }),
  )

  // A2: the end reads once per cursor: a re-read with the same row count and another next page still reads on, and a late
  // page for the old cursor is dropped.
  it.effect('the end reads on after a re-read with the same row count and another cursor, and a late page for the old one is dropped', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, first)
      s.mounted(QuestionsReachEnd, undefined).expectExact(ReadPage.make(readAfter('cursor-1')))
      s.expectMount(QuestionsReachEnd)
      s.keepPending(ReadPage.make(readAfter('cursor-1')))
      s.subscription(boardRead(''), loadedPage({ board: { ...board, rows: [rows[0]!], next: 'cursor-7' } }))
        .mounted(QuestionsReachEnd, undefined)
        .expectHas(ReadPage.make(readAfter('cursor-7')))
        .resolve(
          ReadPage.make(readAfter('cursor-1')),
          addedPage({ board: { ...board, rows: [late], next: null }, after: 'cursor-1', filter: scopeKey('open') }),
        )
      s.expect(Locator.attr('data-question-row', 'q:eeeeeeee')).toBeAbsent()
      s.resolve(ReadPage.make(readAfter('cursor-7')), addedPage({ board: { ...board, rows: [next], next: null }, after: 'cursor-7', filter: scopeKey('open') }))
      s.expect(Locator.attr('data-question-row', 'q:dddddddd')).toExist()
    }),
  )

  // A3: an opened row the URL no longer names is neither listed nor read again.
  it.effect('a review row the URL closes leaves the list at once', () =>
    Effect.gen(function* () {
      const id = 'q:rev00003'
      const s = yield* opened({ review: id })
      s.subscription(Subscription.keyOf('openedRead', ['', id, 0]), QuestionsMessage.RowRead({ id, row: offPageReview(id) }))
      s.expect(Locator.attr('data-question-row', id)).toExist()
      s.subscription('questionsUrl', QuestionsMessage.ReadUrl({ ...questionsUrl.defaults, review: '' }))
      s.expect(Locator.attr('data-question-row', id)).toBeAbsent()
    }),
  )

  // A4: two panels are two instances: one changes its tab, search and page, the other keeps its own tab, search and rows.
  it.effect('two panels keep their own tab, search and rows', () =>
    Effect.gen(function* () {
      const changed = yield* opened({}, first)
      const kept = yield* opened({}, board)
      changed
        .mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readAfter('cursor-1')))
        .resolve(ReadPage, addedPage({ board: { ...board, rows: [late], next: null }, after: 'cursor-1', filter: scopeKey('open') }))
        .click(Locator.attr('data-questions-status', 'answered'))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead('', 0, 'answered'), loadedPage({ board: { ...board, rows: [rows[1]!] }, filter: scopeKey('answered') }))
      changed.expectMount(NavigateListRows({ row: '[data-question-row]' }))
      changed.expect(Locator.attr('data-question-row', 'q:aaaaaaaa')).toExist()
      changed.expect(Locator.attr('data-question-row', 'q:eeeeeeee')).toBeAbsent()
      kept.expect(Locator.attr('data-questions-status', 'open')).toHaveAttribute('aria-pressed', 'true')
      kept.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toExist()
      kept.expect(Locator.attr('data-question-row', 'q:aaaaaaaa')).toBeAbsent()
    }),
  )
})

describe('the Questions list reads its pages (part 2, step A)', () => {
  // Points 1 and 5: every tab and the closing line count what the server counts over the filters, not the rows a page holds.
  it.effect('counts every tab from the server, though the first page holds two rows', () =>
    Effect.gen(function* () {
      const counted: QuestionBoard = { ...board, groups: { open: 5, answered: 3, history: 1, needs: 4 }, next: 'cursor-1' }
      const s = yield* opened({}, counted)
      // The page has a next one: its end sentinel runs, and this test does not reach the end.
      s.expectMount(QuestionsReachEnd)
      s.expect(Locator.attr('data-questions-group-head', 'needs')).toHaveText(/^Needs you4/u)
      s.expect(Locator.attr('data-questions-tally-term', 'open')).toHaveText('5 open')
      s.expect(Locator.attr('data-questions-tally-term', 'answered')).toHaveText('3 answered')
      s.expect(Locator.attr('data-questions-tally-term', 'history')).toHaveText('1 in History')
    }),
  )

  // Point 5: a pressed answer the overlay shows leaves its tab at once: one count moves, the row is gone from the tab.
  it.effect('a pressed answer the overlay shows moves one count from its tab to Answered and out of Needs you', () =>
    Effect.gen(function* () {
      // The server counted two open, both needing the person; the loaded page holds both, so the Open tab keeps a row.
      const second = { ...rows[0]!, id: 'q:dddddddd', text: 'Second?' }
      const s = yield* opened({}, { ...board, rows: [...rows, second], groups: { open: 2, answered: 1, history: 1, needs: 2 } })
      s.subscription(
        Subscription.keyOf('boardWatch', [pageKey()]),
        QuestionsMessage.Watched({ key: pageKey(), board: { ...answeredBoard, rows: [...answeredBoard.rows, second] } }),
      )
      s.expect(Locator.attr('data-questions-tally-term', 'open')).toHaveText('1 open')
      s.expect(Locator.attr('data-questions-tally-term', 'answered')).toHaveText('2 answered')
      s.expect(Locator.attr('data-questions-group-head', 'needs')).toHaveText(/^Needs you1/u)
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toBeAbsent()
    }),
  )

  // Point 2: a new tab reads its first page; the rows stay until it arrives, and a page for another filter is dropped.
  it.effect('a new tab reads its first page, and a late page for another filter is dropped', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-questions-status', 'answered')).resolve(questionsUrl.writing, undefined)
      // The rows stay under their heads until the new tab's first page arrives: the open row, not the answered one.
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toExist()
      // A page of the open tab that arrives while the answered tab's read is on its way: the list keeps the open count.
      s.subscription(
        boardRead('', 0, 'answered'),
        loadedPage({ board: { ...board, groups: { open: 9, answered: 0, history: 0, needs: 0 } }, filter: scopeKey('open') }),
      )
      s.expect(Locator.attr('data-questions-tally-term', 'open')).toHaveText('1 open')
      s.subscription(boardRead('', 0, 'answered'), loadedPage({ board: answeredTab, filter: scopeKey('answered') }))
      s.expectMount(NavigateListRows({ row: '[data-question-row]' }))
      s.expect(Locator.attr('data-question-row', 'q:aaaaaaaa')).toExist()
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toBeAbsent()
    }),
  )

  // Point 2: typing reads once, when the search settles 200 ms after the last key (`SettleSearch`, resolved by the test).
  it.effect('typing a search reads one page, once the search settles', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const search = Locator.attr('aria-label', 'Search questions')
      s.type(search, 'abc').resolve(questionsUrl.writing, undefined)
      // The read of 'abc' is the one that follows the settle: nothing reads the search before it.
      s.resolve(SettleSearch, QuestionsMessage.SearchSettled({ value: 'abc' }))
      s.subscription(boardRead('', 0, 'open', 'all', 'abc'), loadedPage({ board: { ...board, rows: [rows[0]!] }, filter: scopeKey('open', 'all', 'abc') }))
      s.expectMount(NavigateListRows({ row: '[data-question-row]' }))
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toExist()
      s.expect(Locator.attr('data-question-row', 'a:ak000001')).toBeAbsent()
    }),
  )

  // Point 6: a review no loaded page holds is read on its own and opens over the window.
  it.effect('a visual review that no loaded page holds is read on its own and opens over the window', () =>
    Effect.gen(function* () {
      const id = 'q:rev00001'
      const s = yield* opened({ review: id })
      s.subscription(Subscription.keyOf('openedRead', ['', id, 0]), QuestionsMessage.RowRead({ id, row: offPageReview(id) }))
      s.childEmit(VisualReview, `visual-review:${id}`, VisualReviewEvents.Closed())
        .emitted(IslandEvents.PanelMoved({ params: { review: '' } }))
        .resolve(questionsUrl.writing, undefined)
    }),
  )

  // Point 7: "1 answered since" counts the answers others gave on the first page, not the loaded rows.
  it.effect('"1 answered since" counts the answers others gave on the first page', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, { ...board, othersAnswered: [{ threadId: 't-1', at: 150 }] }, 100)
      s.expect(Locator.attr('data-questions-new', 'needs')).toHaveText(/^·1 answered/u)
    }),
  )

  // Point 8: "Nothing asked yet" only when every tab counts zero and no filter is set.
  it.effect('says Nothing asked yet only when every tab counts zero and no filter is set', () =>
    Effect.gen(function* () {
      const waiting = yield* opened({}, { ...empty, groups: { open: 2, answered: 0, history: 0, needs: 0 } })
      waiting.expect(Locator.attr('data-questions-empty')).toHaveText(/^No open questions/u)
      const none = yield* opened({}, empty)
      none.expect(Locator.attr('data-questions-empty')).toHaveText(/^Nothing asked yet/u)
    }),
  )
})

describe('Questions panel', () => {
  it.effect('is a panel kind any number of times, drawn by its own island, and the thread card opens it on a row', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(questionsPanel.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/questions' })
      assert.strictEqual(questionsPanel.multiple, true)
      assert.deepStrictEqual(questionsPanel.params, ['thread', 'item', 'review'])
      assert.deepStrictEqual(questionsCard.query, {
        operation: 'questions.board',
        input: { threadId: '{threadId}' },
        watch: 'questions.watch',
        watchSnapshot: false,
      })
      assert.deepStrictEqual(questionsCard.rows?.list, 'card')
      assert.deepStrictEqual(questionsCard.rows?.open?.input, {
        kind: 'questions.questions',
        params: { thread: '{threadId}', item: '{id}' },
      })
      assert.strictEqual(questionsCard.rank, 340, 'before the Work card at 350')
    }),
  )

  // Owner 2026-12-19: "See all questions" was its own row under the tabs; it is the header's icon verb, as Changes' VCS graph.
  it.effect('the thread card opens every question from an icon in its header, not a row under its tabs', () =>
    Effect.sync(() => {
      const view = ContextCards.view({ now: 0, card: questionsCard, answer: board, threadId: 't-1' })
      assert.deepStrictEqual(
        view?.actions.map(action => [action.id, action.title, action.icon, action.head, action.places]),
        [['open-questions', 'See all questions', 'list', true, false]],
      )
    }),
  )

  // Codex-ask14: the card declares it is done as data (`settled`), so the strip and the fold never read a "✓" in its words.
  it.effect('the thread card reads answered and declares itself settled once every question is answered, not before', () =>
    Effect.sync(() => {
      const done = ContextCards.view({ now: 0, card: questionsCard, answer: { ...board, settled: 'answered' }, threadId: 't-1' })
      assert.strictEqual(done?.summary, 'answered')
      assert.strictEqual(done?.settled, 'answered')
      const waiting = ContextCards.view({ now: 0, card: questionsCard, answer: board, threadId: 't-1' })
      assert.strictEqual(waiting?.summary, '1 answered of 4')
      assert.strictEqual(waiting?.settled, undefined)
      assert.isTrue(Schema.is(ContextCard)(questionsCard), 'the declaration decodes')
    }),
  )

  it.effect('the thread card flips between Unanswered, Answered and All, each from the board, without the Latest answer rule', () =>
    Effect.sync(() => {
      const fixture = questionBoardOf(rows, { now: 1_000, viewer: 'person:alice' })
      const view = ContextCards.view({ now: 0, card: questionsCard, answer: fixture, threadId: 't-1' })
      assert.deepStrictEqual(
        view?.tabs?.map(tab => [tab.value, tab.rows.length]),
        [
          ['unanswered', fixture.unanswered.length],
          ['answered', 1],
          ['all', rows.length],
        ],
      )
      assert.isTrue(fixture.unanswered.length > 0)
      assert.isTrue(view?.tabs?.every(tab => tab.rows.every(row => row.divider === null)))
    }),
  )

  it.effect('two panels keep their own filters: each writes under its own panel id', () =>
    Effect.sync(() => {
      assert.strictEqual(questionsUrl.nameOf({ instance: 'p1', name: 'status' }), 'p.questions.p1.status')
      assert.strictEqual(questionsUrl.nameOf({ instance: 'p2', name: 'status' }), 'p.questions.p2.status')
      assert.notStrictEqual(questionsUrl.nameOf({ instance: 'p1', name: 'status' }), questionsUrl.nameOf({ instance: 'p2', name: 'status' }))
      assert.deepStrictEqual(questionsUrl.decode({ instance: 'p1', search: '?p.questions.p1.status=answered' }).status, 'answered')
      assert.deepStrictEqual(questionsUrl.decode({ instance: 'p2', search: '?p.questions.p1.status=answered' }).status, 'open')
    }),
  )

  it.effect("scene: a folded row reads the question's words, never its preview fence markup", () =>
    Effect.gen(function* () {
      const fenced = rows.map(each =>
        each.id === 'q:bbbbbbbb' ? { ...each, text: 'Ship on **Friday**?\n\n```html preview Plan\n<p>Release plan mock</p>\n```' } : each,
      )
      const s = yield* opened({}, { ...board, rows: fenced })
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toHaveText(/^(?!.*(?:```|<p>|Release plan mock)).*Friday/su)
    }),
  )

  it.effect('scene: the three tabs carry their counts, and a tab holds one list, not a second set of sections', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-questions-status', 'open'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-questions-status', 'open'))
        .toHaveText('Open (1)')
        .expect(Locator.attr('data-questions-status', 'answered'))
        .toHaveAttribute('aria-pressed', 'false')
        .expect(Locator.attr('data-questions-status', 'answered'))
        .toHaveText('Answered (2)')
        .expect(Locator.attr('data-questions-status', 'history'))
        .toHaveText('History (1)')
        // "Needs you" is said once, in the group's header, never again on each row under it.
        .expect(Locator.attr('data-questions-group', 'needs'))
        .toHaveText(/^Needs you1/u)
        // The row leads with its state mark only: the asker is named in the meta line, never in an avatar column (2026-12-18).
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        // An open row ends its meta line on how long it has waited, a date on every row, never a blank column.
        .toHaveText(/(?:waiting|·)?\S*$/u)
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:bbbbbbbb'), Locator.attr('data-question-age')))
        .toHaveText(/\S/u)
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:bbbbbbbb'), Locator.attr('data-question-avatar')))
        .toBeAbsent()
        // Agent text is markdown: the question renders it with the chat's renderer, never the raw stars (2026-12-18).
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:bbbbbbbb'), Locator.tag('strong')))
        .toHaveText('Friday')
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toHaveText(/^(?!.*\*\*).*Friday/su)
        .expect(Locator.attr('data-question-meta'))
        .toHaveText(/^coder(?:(?!coder).)*$/u)
        // The tabs are the one control: nothing folds inside a tab, and no second header repeats the tab.
        .expect(Locator.attr('data-questions-fold', 'answered'))
        .toBeAbsent()
        .expect(Locator.attr('data-questions-section', 'open'))
        .toBeAbsent()
      s.expectMount(NavigateListRows({ row: '[data-question-row]' }))
      s.click(Locator.attr('data-questions-status', 'answered'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, status: 'answered' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead('', 0, 'answered'), loadedPage({ board: answeredTab }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        // A folded answered row still says what was decided, its meta who answered and the age column since: who · when · state.
        .expect(Locator.attr('data-question-row', 'q:aaaaaaaa'))
        .toHaveText(/^Keep the old API\?nocoder.*alice answered$/u)
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:aaaaaaaa'), Locator.attr('data-question-preview')))
        .toHaveText('no')
        .expect(Locator.attr('data-question-row', 'a:ak000001'))
        .toHaveText(/Show the Questions card on a phone.*You.*Built/u)
        // A History row ends its meta line on how it settled, in the quiet past's lowercase word.
        .click(Locator.attr('data-questions-status', 'history'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, status: 'history' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead('', 0, 'history'), loadedPage({ board: { ...board, rows: [rows[3]!] } }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:cccccccc'), Locator.attr('data-question-state')))
        .toHaveText('withdrawn')
        .expect(Locator.attr('data-questions-tally'))
        .toHaveText(/^\d+ open·\d+ answered·1 in History$/u)
        // The tally keeps the tabs' order on every tab, and another tab's words switch to it.
        .click(Locator.attr('data-questions-tally-term', 'open'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, status: 'open' }))
        .resolve(questionsUrl.writing, undefined)
    }),
  )

  it.effect('scene: a row whose backend kept no time still shows one, saying so, never an empty column', () =>
    Effect.gen(function* () {
      const undated = { ...board, rows: board.rows.map(each => (each.id === 'a:ak000001' ? { ...each, askedAt: null, updatedAt: null } : each)) }
      const s = yield* opened({}, undated)
      s.click(Locator.attr('data-questions-status', 'answered'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, status: 'answered' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead('', 0, 'answered'), loadedPage({ board: { ...undated, rows: [undated.rows[1]!, undated.rows[2]!] } }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .expect(Locator.attr('data-question-row', 'a:ak000001'))
        .toHaveText(/Show the Questions card on a phone.*no date/u)
    }),
  )

  it.effect('scene: coming back, the first header also counts what someone else answered since your last read', () =>
    Effect.gen(function* () {
      const answeredByAlice = { ...board, othersAnswered: [{ threadId: 't-1', at: 8 }] }
      const s = yield* opened({}, answeredByAlice, 5)
      s.expect(Locator.attr('data-questions-new', 'needs')).toHaveText(/^·1 new · 1 answered since /u)
      // Read after that answer, it is no longer news: the header says only what is new.
      const later = yield* opened({}, answeredByAlice, 8)
      later.expect(Locator.attr('data-questions-new', 'needs')).toHaveText(/^·1 new since /u)
    }),
  )

  it.effect("scene: across threads a row read before its thread's last read is old, one after it new, and the header counts", () =>
    Effect.gen(function* () {
      const s = yield* opened({}, board, 5)
      // Each row has its own thread's baseline, so across threads the header names no single moment.
      // Across threads the header anchors on the earliest last read among the new rows' threads.
      s.expect(Locator.attr('data-questions-new', 'needs'))
        .toHaveText(/^·1 new since /u)
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:bbbbbbbb'), Locator.attr('data-question-new', 'true')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-question-row', 'a:ak000001'), Locator.attr('data-question-new', 'true')))
        .toBeAbsent()
      // A thread never read marks nothing: the count and the dots both stay away.
      const first = yield* opened()
      first.expect(Locator.attr('data-questions-divider')).toBeAbsent()
      first.expect(Locator.attr('data-question-new', 'true')).toBeAbsent()
    }),
  )

  it.effect("scene: a panel pinned to a thread counts new from the viewer's last read of it, the card's own baseline", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Questions, {})
      s.resolve(questionsUrl.reading, { ...questionsUrl.defaults })
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item: '', review: '' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead('t-1'), loadedPage({ board }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: 5 }] }))
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:bbbbbbbb'), Locator.attr('data-question-new', 'true')))
        .toExist()
    }),
  )

  it.effect('scene: "See all questions" re-scopes a panel to its thread: its rows, its dots and its baseline, no "where"', () =>
    Effect.gen(function* () {
      const now = new Date(2026, 11, 9, 14, 0).getTime()
      const readAt = new Date(2026, 11, 9, 12, 44).getTime()
      const across = questionBoardOf(
        [
          row({ id: 'q:here0001', text: 'Ship the composer?', status: 'open', detail: '', needsPerson: true, askedAt: now - 60_000, updatedAt: now - 60_000 }),
          row({ id: 'q:here0002', text: 'Which mockup?', status: 'open', detail: '', needsPerson: true, askedAt: readAt - 60_000, updatedAt: readAt - 60_000 }),
          row({ id: 'q:else0001', text: 'Publish on Friday?', status: 'open', detail: '', needsPerson: true, threadId: 't-2', askedAt: now, updatedAt: now }),
        ],
        { now, viewer: 'person:alice' },
      )
      const threads = [
        { id: 't-1', title: 'Questions check' },
        { id: 't-2', title: 'Release notes' },
      ]
      const s = yield* HtmlScene.make(Questions, {})
      // The panel's URL still names another thread (it was across threads, then on t-2): the card's thread wins.
      s.resolve(questionsUrl.reading, { ...questionsUrl.defaults, thread: 't-2' })
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item: '', review: '' }))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, thread: 't-1' }))
        .resolve(questionsUrl.writing, undefined)
        // An older read across threads may still answer: the pinned panel shows only its own thread's rows.
        .subscription(boardRead('t-1'), loadedPage({ board: across, threads, now }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        // The tab names its thread, as the header's chip does.
        .emitted(IslandEvents.TitleChanged({ title: 'Questions check' }))
        .resolve(
          ReadThreadsSeen,
          QuestionsMessage.SawThreads({
            seen: [
              { thread: 't-1', at: readAt },
              { thread: 't-2', at: null },
            ],
          }),
        )
        .expect(Locator.attr('data-question-row', 'q:else0001'))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:here0001'), Locator.attr('data-question-new', 'true')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:here0002'), Locator.attr('data-question-new', 'false')))
        .toExist()
        .expect(Locator.attr('data-questions-new', 'needs'))
        .toHaveText(/^·1 new since today \d/u)
        // The scope is said once, in the header's chip; no row repeats its thread.
        .expect(Locator.attr('data-questions-scope', 't-1'))
        .toHaveText('Questions check')
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:here0001'), Locator.attr('data-question-meta')))
        .toHaveText('coder·waiting 1m')
        .expect(Locator.inside(Locator.attr('data-question-row', 'q:here0001'), Locator.attr('data-question-age')))
        .toHaveText('waiting 1m')
    }),
  )

  // Owner 2026-12-18: the Answered tab was one undated heap; it reads as a log grouped by the day each answer was given.
  it.effect('scene: the Answered tab groups answers by day: Today, Yesterday, Previous 7 days, then the date', () =>
    Effect.gen(function* () {
      const now = new Date(2026, 11, 18, 16, 0).getTime()
      const answeredOn = (id: string, at: number) =>
        row({
          id,
          text: `Question ${id}`,
          status: 'answered',
          detail: '',
          mark: 'done',
          answer: { kind: 'text', text: 'yes', selected: [], custom: 'yes', by: 'alice', at, messageId: null },
          askedAt: at - 60_000,
          answeredAt: at,
          updatedAt: at,
        })
      const days = questionBoardOf(
        [
          answeredOn('q:week0001', new Date(2026, 11, 15, 9, 0).getTime()),
          answeredOn('q:today001', new Date(2026, 11, 18, 9, 0).getTime()),
          answeredOn('q:old00001', new Date(2026, 11, 8, 9, 0).getTime()),
          answeredOn('q:yday0001', new Date(2026, 11, 17, 22, 0).getTime()),
        ],
        { now, viewer: 'person:alice' },
      )
      const s = yield* HtmlScene.make(Questions, {})
      s.resolve(questionsUrl.reading, { ...questionsUrl.defaults, status: 'answered' })
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: '', item: '', review: '' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead('', 0, 'answered'), loadedPage({ board: days, now }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: null }] }))
      const heads = [
        { title: 'Today', id: 'q:today001' },
        { title: 'Yesterday', id: 'q:yday0001' },
        { title: 'Previous 7 days', id: 'q:week0001' },
        // The date reads in the machine's own locale (`Dec 8`, `8 déc.`), so the head is the one the product writes for it.
        { title: TextKit.dayGroup({ at: new Date(2026, 11, 8, 9, 0).getTime(), now }), id: 'q:old00001' },
      ]
      s.expect(Locator.attr('data-questions-group-head')).toHaveCount(heads.length)
      for (const { title, id } of heads)
        s.expect(Locator.attr('data-questions-group-head', `answered:${title}`))
          .toHaveText(new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}1$`, 'u'))
          .expect(Locator.inside(Locator.attr('data-questions-group', `answered:${title}`), Locator.attr('data-question-row', id)))
          .toExist()
    }),
  )

  it.effect('scene: the direction dropdown keeps only what you asked, on the tab already shown', () =>
    Effect.gen(function* () {
      const s = yield* opened({ status: 'answered' })
      s.childEmit(SelectField, 'direction', SelectFieldEvents.Changed({ value: 'me-asked' }))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, status: 'answered', direction: 'me-asked' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(
          boardRead('', 0, 'answered', 'me-asked'),
          loadedPage({ board: { ...board, rows: rows.filter(row => row.id === 'a:ak000001') }, filter: scopeKey('answered', 'me-asked') }),
        )
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .expect(Locator.attr('data-question-row', 'a:ak000001'))
        .toHaveText(/Show the Questions card on a phone.*You.*Built/u)
        .expect(Locator.attr('data-question-row', 'q:aaaaaaaa'))
        .toBeAbsent()
    }),
  )

  it.effect("scene: opened on a thread with no row (a waiting run's Answer), the question that waits on you opens expanded", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Questions, {})
      s.resolve(questionsUrl.reading, { ...questionsUrl.defaults })
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item: '', review: '' }))
        .resolve(questionsUrl.writing, undefined)
        .subscription(boardRead('t-1'), loadedPage({ board }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: null }] }))
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toHaveAttribute('aria-expanded', 'true')
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('data-question-answer', 'q:bbbbbbbb'))
        .toHaveText(/yes/u)
    }),
  )

  it.effect('scene: an open row answers in place through questions.answer, then the list reads again', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toHaveAttribute('data-question-group', 'open')
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, item: 'q:bbbbbbbb' }))
        .resolve(questionsUrl.writing, undefined)
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
        // An Answer with nothing chosen stays disabled and the old helper sentence is gone: the rows explain the choice.
        .expect(Locator.attr('data-question-submit', 'q:bbbbbbbb'))
        .toHaveAttribute('disabled', '')
        .expect(Locator.text('Choose an option or type an answer'))
        .toBeAbsent()
        .expect(Locator.attr('data-question-choice', 'no'))
        .toHaveAttribute('aria-checked', 'false')
        .childEmit(RadioGroup, 'choices:q:bbbbbbbb', RadioGroupEvents.Picked({ value: 'no' }))
        .expect(Locator.attr('data-question-choice', 'no'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('data-question-submit', 'q:bbbbbbbb'))
        .toHaveAttribute('disabled', false)
        .click(Locator.attr('data-question-submit', 'q:bbbbbbbb'))
        .expectHas(AnswerQuestion.make({ id: 'q:bbbbbbbb', selected: ['no'], custom: '', threadId: 't-1', callId: null }))
        .resolve(AnswerQuestion, QuestionsMessage.Answered({ id: 'q:bbbbbbbb' }))
        .subscription(boardRead('', 1), loadedPage({ board: answeredBoard }))
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toBeAbsent()
    }),
  )

  // The kit radio emits nothing for the value already picked, so a picked answer could not be taken back (2026-12-18).
  it.effect('scene: clicking the picked choice again clears it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, item: 'q:bbbbbbbb' }))
        .resolve(questionsUrl.writing, undefined)
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
        .childEmit(RadioGroup, 'choices:q:bbbbbbbb', RadioGroupEvents.Picked({ value: 'no' }))
        .expect(Locator.attr('data-question-choice', 'no'))
        .toHaveAttribute('aria-checked', 'true')
        .click(Locator.attr('data-question-choice', 'no'))
        .expect(Locator.attr('data-question-choice', 'no'))
        .toHaveAttribute('aria-checked', 'false')
        .expect(Locator.attr('data-question-submit', 'q:bbbbbbbb'))
        .toHaveAttribute('disabled', '')
    }),
  )

  it.effect('scene: a group header folds its rows and this device remembers it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-questions-fold', 'needs'))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toExist()
        .click(Locator.attr('data-questions-fold', 'needs'))
        .expectHas(RememberQuestionFolds.make({ folded: ['needs'] }))
        .resolve(RememberQuestionFolds, Component.noop)
        .expect(Locator.attr('data-questions-fold', 'needs'))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toBeAbsent()
        .expect(Locator.attr('data-questions-group-head', 'needs'))
        .toHaveText(/^Needs you/u)
        .click(Locator.attr('data-questions-fold', 'needs'))
        .expectHas(RememberQuestionFolds.make({ folded: [] }))
        .resolve(RememberQuestionFolds, Component.noop)
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toExist()
    }),
  )

  it.effect('scene: an answer the server refuses puts the row back with why', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, item: 'q:bbbbbbbb' }))
        .resolve(questionsUrl.writing, undefined)
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
        .click(Locator.attr('data-question-skip', 'q:bbbbbbbb'))
        .resolve(AnswerQuestion, QuestionsMessage.AnswerFailed({ id: 'q:bbbbbbbb', message: 'the question was withdrawn' }))
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toHaveAttribute('data-question-group', 'open')
        .expect(Locator.text('the question was withdrawn'))
        .toExist()
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
    }),
  )

  it.effect('scene: a proposed reply sits above the box and is confirmed in one press', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, item: 'q:bbbbbbbb' }))
        .resolve(questionsUrl.writing, undefined)
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('data-question-use-reply', 'm-42'))
        .toHaveText('Use this reply')
        .click(Locator.attr('data-question-use-reply', 'm-42'))
        .expectHas(UseReplyCommand.make({ id: 'q:bbbbbbbb', messageId: 'm-42', threadId: 't-1', callId: null, selected: ['yes'], custom: '' }))
        .resolve(UseReplyCommand, QuestionsMessage.Answered({ id: 'q:bbbbbbbb' }))
        .subscription(boardRead('', 1), loadedPage({ board: answeredBoard }))
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: one right-aligned Answer and Skip line, and no second way into the thread', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, item: 'q:bbbbbbbb' }))
        .resolve(questionsUrl.writing, undefined)
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('data-question-submit', 'q:bbbbbbbb'))
        .toHaveText('Answer')
        .expect(Locator.attr('data-question-skip', 'q:bbbbbbbb'))
        .toHaveText('Skip')
        .expect(Locator.attr('data-question-answer', 'q:bbbbbbbb'))
        .toExist()
    }),
  )

  it.effect('scene: the answered row links its commit, and the tab writes the panel URL', () =>
    Effect.gen(function* () {
      const s = yield* opened({ status: 'answered' })
      s.click(Locator.attr('data-question-row', 'q:aaaaaaaa'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, status: 'answered', item: 'q:aaaaaaaa' }))
        .resolve(questionsUrl.writing, undefined)
        .expect(Locator.attr('data-question-link', '940b0ff3'))
        .toHaveText('commit 940b0ff3')
        .click(Locator.attr('data-question-link', '940b0ff3'))
        .emitted(IslandEvents.OpenPanel({ kind: 'vcs-history', params: { threadId: 't-1', revision: '940b0ff3' } }))
      s.type(Locator.attr('aria-label', 'Search questions'), 'ship')
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, status: 'answered', q: 'ship' }))
        .resolve(questionsUrl.writing, undefined)
        .resolve(SettleSearch, QuestionsMessage.SearchSettled({ value: 'ship' }))
    }),
  )

  it.effect('scene: an ask id finds its row, written bare or with the caret a plan line anchors it with', () =>
    Effect.gen(function* () {
      const s = yield* opened({ status: 'answered' })
      s.type(Locator.attr('aria-label', 'Search questions'), '^ak000001').resolve(questionsUrl.writing, undefined)
      s.resolve(SettleSearch, QuestionsMessage.SearchSettled({ value: '^ak000001' }))
      s.subscription(
        boardRead('', 0, 'answered', 'all', '^ak000001'),
        loadedPage({ board: { ...board, rows: rows.filter(row => row.id === 'a:ak000001') }, filter: scopeKey('answered', 'all', '^ak000001') }),
      )
      s.expectMount(NavigateListRows({ row: '[data-question-row]' }))
      s.expect(Locator.attr('data-question-row')).toHaveCount(1)
      s.expect(Locator.attr('data-question-row', 'a:ak000001')).toExist()
    }),
  )

  it.effect('scene: a filter that leaves nothing says so and offers Clear filters', () =>
    Effect.gen(function* () {
      const s = yield* opened({ direction: 'me-asked' }, empty)
      s.expect(Locator.attr('data-questions-empty')).toHaveText(/No question matches these filters/u)
    }),
  )
})

// Owner 2026-12-24: "i need to see it … showing before after": the row says how far a review is and opens it.
describe('the Questions panel counts its tabs from the server', () => {
  // Ask 8f99xdm8 (`.tmp/questions-list/2026-12-28/plan.md`, Tests 3): the page holds 2 rows of 130 open ones; the tabs say all of them.
  const counted: QuestionBoard = {
    ...board,
    groups: { open: 130, answered: 60, history: 12, needs: 130 },
    next: 'cursor-1',
    opened: null,
    othersAnswered: [],
  }

  it.effect('scene: the tabs show the numbers the server counted over every row, not the rows the page sent', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, counted)
      s.expectMount(QuestionsReachEnd)
      s.expect(Locator.attr('data-questions-status', 'open'))
        .toHaveText('Open (130)')
        .expect(Locator.attr('data-questions-status', 'answered'))
        .toHaveText('Answered (60)')
        .expect(Locator.attr('data-questions-status', 'history'))
        .toHaveText('History (12)')
    }),
  )
})

describe('the Questions list reads the page after its last row (part 2, step B)', () => {
  const next = { ...rows[0]!, id: 'q:dddddddd', text: 'Second?' }
  const firstPage = { ...board, rows: [rows[0]!], next: 'cursor-1' }
  const readNext = { threadId: '', group: 'open' as const, direction: 'all' as const, search: '', project: '', after: 'cursor-1', filter: scopeKey('open') }

  // Point 3: reaching the end reads the page after the last `next` once; its rows append, and no sentinel is left at the end.
  it.effect('reaching the end reads the next page once, and appends its rows', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.expect(Locator.attr('data-questions-end')).toExist()
      s.mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readNext))
        .resolve(ReadPage, addedPage({ board: { ...board, rows: [next], next: null }, after: 'cursor-1', filter: scopeKey('open') }))
      s.expect(Locator.attr('data-question-row', 'q:dddddddd')).toExist()
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toHaveCount(1)
      s.expect(Locator.attr('data-questions-end')).toBeAbsent()
    }),
  )

  // Point 3: a page that fails says so at the end of the list, with Try again; the rows loaded stay.
  it.effect('a page that fails says so and offers Try again, and the rows stay', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readNext))
        .resolve(ReadPage, QuestionsMessage.PageFailed({ message: 'Could not read the next questions.', after: 'cursor-1', filter: scopeKey('open') }))
      s.expect(Locator.attr('data-questions-page-error')).toHaveText('Could not read the next questions.')
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toExist()
      s.click(Locator.attr('data-questions-retry'))
        .expectExact(ReadPage.make(readNext))
        .expectMount(QuestionsReachEnd)
        .resolve(ReadPage, addedPage({ board: { ...board, rows: [next], next: null }, after: 'cursor-1', filter: scopeKey('open') }))
      s.expect(Locator.attr('data-questions-page-error')).toBeAbsent()
      s.expect(Locator.attr('data-question-row', 'q:dddddddd')).toExist()
    }),
  )

  // Point 4: a live change re-reads the rows loaded so far from the start; the loaded rows stay until that read lands.
  it.effect('a live change re-reads the rows loaded so far, and keeps them until the re-read lands', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readNext))
        .resolve(ReadPage, addedPage({ board: { ...board, rows: [next], next: null }, after: 'cursor-1', filter: scopeKey('open') }))
      s.subscription(boardRead('', 0, 'open'), loadedPage({ board: { ...firstPage, groups: { ...firstPage.groups, open: 3 } }, filter: scopeKey('open') }))
      s.expect(Locator.attr('data-question-row', 'q:dddddddd')).toExist()
      s.expectExact(ReloadPages.make({ threadId: '', group: 'open', direction: 'all', search: '', project: '', count: 2, filter: scopeKey('open') })).resolve(
        ReloadPages,
        QuestionsMessage.PagesReloaded({
          pages: [
            {
              key: pageKey({ limit: 200 }),
              board: { ...firstPage, groups: { ...firstPage.groups, open: 3 } },
              drawn: { ...firstPage, groups: { ...firstPage.groups, open: 3 } },
            },
            {
              key: pageKey({ limit: 200, after: firstPage.next ?? '' }),
              board: { ...board, rows: [next], next: null },
              drawn: { ...board, rows: [next], next: null },
            },
          ],
          filter: scopeKey('open'),
        }),
      )
      s.expect(Locator.attr('data-questions-tally-term', 'open')).toHaveText('3 open')
    }),
  )

  // A second live change after a re-read that came back as one page: the loaded rows are read again, not replaced by the
  // first page of the second change. Two live changes in a row are what an answer makes.
  it.effect('a second live change after a re-read of one page reads the loaded rows again and keeps them', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readNext))
        .resolve(ReadPage, addedPage({ board: { ...board, rows: [next], next: null }, after: 'cursor-1', filter: scopeKey('open') }))
      s.subscription(boardRead('', 0, 'open'), loadedPage({ board: { ...firstPage, groups: { ...firstPage.groups, open: 3 } }, filter: scopeKey('open') }))
      s.expectExact(ReloadPages.make({ threadId: '', group: 'open', direction: 'all', search: '', project: '', count: 2, filter: scopeKey('open') })).resolve(
        ReloadPages,
        QuestionsMessage.PagesReloaded({
          pages: [
            {
              key: pageKey({ limit: 200 }),
              board: { ...board, rows: [rows[0]!, next], next: null, groups: { ...board.groups, open: 2 } },
              drawn: { ...board, rows: [rows[0]!, next], next: null, groups: { ...board.groups, open: 2 } },
            },
          ],
          filter: scopeKey('open'),
        }),
      )
      s.expect(Locator.attr('data-question-row', 'q:dddddddd')).toExist()
      s.subscription(boardRead('', 0, 'open'), loadedPage({ board: { ...firstPage, groups: { ...firstPage.groups, open: 3 } }, filter: scopeKey('open') }))
      s.expectHas(ReloadPages.make({ threadId: '', group: 'open', direction: 'all', search: '', project: '', count: 2, filter: scopeKey('open') })).resolve(
        ReloadPages.make({ threadId: '', group: 'open', direction: 'all', search: '', project: '', count: 2, filter: scopeKey('open') }),
        QuestionsMessage.PagesReloaded({
          pages: [
            {
              key: pageKey({ limit: 200 }),
              board: { ...board, rows: [rows[0]!, next], next: null, groups: { ...board.groups, open: 2 } },
              drawn: { ...board, rows: [rows[0]!, next], next: null, groups: { ...board.groups, open: 2 } },
            },
          ],
          filter: scopeKey('open'),
        }),
      )
      s.expect(Locator.attr('data-question-row', 'q:dddddddd')).toExist()
    }),
  )
})

describe('the Questions list corrections of part 2b', () => {
  const next = { ...rows[0]!, id: 'q:dddddddd', text: 'Second?' }
  const firstPage = { ...board, rows: [rows[0]!], next: 'cursor-1', groups: { open: 2, answered: 0, history: 0, needs: 1 } }
  const readNext = { threadId: '', group: 'open' as const, direction: 'all' as const, search: '', project: '', after: 'cursor-1', filter: scopeKey('open') }
  const settled = (row: QuestionRow): QuestionRow => ({ ...row, status: 'answered', needsPerson: false, mark: 'done' })

  // Number 1: a pressed answer on a loaded page reaches the list through that page's own watch, not a read nobody makes.
  it.effect('a pressed answer on the first page settles its row through the page watch, and moves the count', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.expectMount(QuestionsReachEnd)
      s.subscription(
        Subscription.keyOf('boardWatch', [pageKey()]),
        QuestionsMessage.Watched({ key: pageKey(), board: { ...firstPage, rows: [settled(rows[0]!)] } }),
      )
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toBeAbsent()
      s.expect(Locator.attr('data-questions-tally-term', 'open')).toHaveText('1 open')
      s.expect(Locator.attr('data-questions-tally-term', 'answered')).toHaveText('1 answered')
    }),
  )

  // Number 2: the same on page 2, through the watch of page 2's own input (the cursor after the first page).
  it.effect('a pressed answer on the second page settles its row through that page watch, and moves the count by one', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readNext))
        .resolve(ReadPage, addedPage({ board: { ...board, rows: [next], next: null, groups: firstPage.groups }, after: 'cursor-1', filter: scopeKey('open') }))
      s.subscription(
        Subscription.keyOf('boardWatch', [pageKey({ after: 'cursor-1' })]),
        QuestionsMessage.Watched({ key: pageKey({ after: 'cursor-1' }), board: { ...board, rows: [settled(next)], next: null, groups: firstPage.groups } }),
      )
      s.expect(Locator.attr('data-question-row', 'q:dddddddd')).toBeAbsent()
      s.expect(Locator.attr('data-questions-tally-term', 'open')).toHaveText('1 open')
      s.expect(Locator.attr('data-questions-tally-term', 'answered')).toHaveText('1 answered')
    }),
  )

  // Number 3: after two loaded pages, a new tab keeps only its own rows: its page replaces the loaded ones, no re-read of Open.
  it.effect('a new tab after two loaded pages shows only the rows of its own page', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readNext))
        .resolve(ReadPage, addedPage({ board: { ...board, rows: [next], next: null }, after: 'cursor-1', filter: scopeKey('open') }))
      s.click(Locator.attr('data-questions-status', 'answered')).resolve(questionsUrl.writing, undefined)
      const answeredRow = { ...rows[0]!, id: 'q:aaaa0001', status: 'answered' as const, needsPerson: false, mark: 'done' as const }
      s.subscription(boardRead('', 0, 'answered'), loadedPage({ board: { ...board, rows: [answeredRow], next: null }, filter: scopeKey('answered') }))
      s.expectMount(NavigateListRows({ row: '[data-question-row]' }))
      s.expect(Locator.attr('data-question-row', 'q:aaaa0001')).toExist()
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toBeAbsent()
      s.expect(Locator.attr('data-question-row', 'q:dddddddd')).toBeAbsent()
    }),
  )

  // Number 4: while the new tab's page is on its way, the rows stay under their own heads and there is no end sentinel.
  it.effect('while a new tab reads its page, the rows stay under their own heads and no end sentinel is left', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.expectMount(QuestionsReachEnd)
      s.click(Locator.attr('data-questions-status', 'answered')).resolve(questionsUrl.writing, undefined)
      s.expect(Locator.attr('data-question-row', 'q:bbbbbbbb')).toExist()
      s.expect(Locator.attr('data-questions-group-head', 'needs')).toExist()
      s.expect(Locator.attr('data-questions-end')).toBeAbsent()
    }),
  )

  // Number 5: a page whose cursor is no longer the last page's `next` is dropped, and the sentinel asks again.
  it.effect('a page read after a cursor the list has passed is dropped, and the end asks again', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readNext))
        .resolve(ReadPage, addedPage({ board: { ...board, rows: [next], next: null }, after: 'stale', filter: scopeKey('open') }))
      s.expect(Locator.attr('data-question-row', 'q:dddddddd')).toBeAbsent()
      s.expect(Locator.attr('data-questions-end')).toExist()
      s.expectMount(QuestionsReachEnd)
    }),
  )

  // Number 6: no end sentinel while the last section is folded, nor while a page error is shown.
  it.effect('the end sentinel is not mounted while the last section is folded or a page error is shown', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.expectMount(QuestionsReachEnd)
      s.click(Locator.attr('data-questions-fold', 'needs'))
        .expectHas(RememberQuestionFolds.make({ folded: ['needs'] }))
        .resolve(RememberQuestionFolds, Component.noop)
        .expect(Locator.attr('data-questions-end'))
        .toBeAbsent()
    }),
  )

  it.effect('a failed page takes the end sentinel away while its error shows', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      s.mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readNext))
        .resolve(ReadPage, QuestionsMessage.PageFailed({ message: 'Could not read the next questions.', after: 'cursor-1', filter: scopeKey('open') }))
      s.expect(Locator.attr('data-questions-page-error')).toExist()
      s.expect(Locator.attr('data-questions-end')).toBeAbsent()
    }),
  )

  // Number 7: a page's rows of a thread the viewer has not read yet are read as read: their read marks come from the same baseline.
  it.effect('a page read of a thread the viewer has not read yet reads that thread as seen', () =>
    Effect.gen(function* () {
      const s = yield* opened({}, firstPage)
      const other = { ...next, threadId: 't-2' }
      s.mounted(QuestionsReachEnd, undefined)
        .expectExact(ReadPage.make(readNext))
        .resolve(ReadPage, addedPage({ board: { ...board, rows: [other], next: null }, after: 'cursor-1', filter: scopeKey('open') }))
        .expectExact(ReadThreadsSeen.make({ threads: ['t-2'] }))
        .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-2', at: null }] }))
    }),
  )

  // Number 8: an opened row no page holds that is not the one the URL names is dropped; a search keeps the window's row out of the list.
  it.effect('a row read for an id the URL no longer names is dropped from the list', () =>
    Effect.gen(function* () {
      const wanted = 'q:rowa0001'
      const s = yield* opened({ item: wanted })
      s.subscription(Subscription.keyOf('openedRead', ['', wanted, 0]), QuestionsMessage.RowRead({ id: 'q:rowb0002', row: offPageReview('q:rowb0002') }))
      s.expect(Locator.attr('data-question-row', 'q:rowb0002')).toBeAbsent()
    }),
  )

  it.effect('a row the window opens does not join the list while a search is set, and the window still shows it', () =>
    Effect.gen(function* () {
      const id = 'q:rev00002'
      const s = yield* opened({ review: id, q: 'abc' })
      s.subscription(Subscription.keyOf('openedRead', ['', id, 0]), QuestionsMessage.RowRead({ id, row: offPageReview(id) }))
      s.expect(Locator.attr('data-question-row', id)).toBeAbsent()
      s.childEmit(VisualReview, `visual-review:${id}`, VisualReviewEvents.Closed())
        .emitted(IslandEvents.PanelMoved({ params: { review: '' } }))
        .resolve(questionsUrl.writing, undefined)
    }),
  )

  // Number 9: "You asked" shows its count only once all its rows are loaded.
  it.effect('a group shows no count while the list has a next page it has not read', () =>
    Effect.gen(function* () {
      const waiting = row({ id: 'a:wait0001', text: 'Ping?', status: 'open', detail: '', source: 'ask', direction: 'me-asked', directionText: 'You asked' })
      const s = yield* opened({}, { ...firstPage, rows: [rows[0]!, waiting] })
      s.expectMount(QuestionsReachEnd)
      s.expect(Locator.attr('data-questions-group-head', 'asked')).toHaveText(/^You asked$/u)
    }),
  )
})

describe('a visual review in the Questions panel', () => {
  const change = { title: 'Header', note: '', after: 'after', before: 'before', replaced: null }
  const marked = { ...change, mark: { verdict: 'good' as const, words: '', after: 'after', before: 'before', by: 'me', at: 1 } }
  const reviewRow = (id: string, over: Partial<QuestionRow> = {}) =>
    row({
      id,
      text: 'Is the new header good?',
      status: 'open',
      detail: '',
      needsPerson: true,
      review: { changes: [marked, { ...change, mark: null }] },
      ...over,
    })
  const id = 'q:rrrrrrrr'
  const withReviews = (...reviews: ReadonlyArray<QuestionRow>): QuestionBoard => ({ ...board, rows: [...rows, ...reviews] })

  it.effect('scene: the filter lists only reviews, and an open row says how far it is and opens it over the window', () =>
    Effect.gen(function* () {
      // The server filters by direction: the read holds the reviews only.
      const s = yield* opened({ direction: 'reviews' }, { ...board, rows: [reviewRow(id), reviewRow('q:next')] })
      s.expect(Locator.attr('data-question-row'))
        .toHaveCount(2)
        .click(Locator.attr('data-question-row', id))
        .resolve(questionsUrl.writing, undefined)
        .expect(Locator.attr('data-review', id))
        .toHaveText('Continue review1 of 2 changes answered')
        .click(Locator.attr('data-review-open', id))
        .emitted(IslandEvents.PanelMoved({ params: { review: id } }))
        .resolve(questionsUrl.writing, undefined)
        // The window heard that the server holds something else: the board is read at once.
        .childEmit(VisualReview, `visual-review:${id}`, VisualReviewEvents.Changed({ sent: false }))
        .subscription(boardRead('', 1, 'open', 'reviews'), loadedPage({ board: { ...board, rows: [reviewRow(id), reviewRow('q:next')] } }))
        .childEmit(VisualReview, `visual-review:${id}`, VisualReviewEvents.Next({ id: 'q:next' }))
        .emitted(IslandEvents.PanelMoved({ params: { review: 'q:next' } }))
        .resolve(questionsUrl.writing, undefined)
        .childEmit(VisualReview, 'visual-review:q:next', VisualReviewEvents.Closed())
        .emitted(IslandEvents.PanelMoved({ params: { review: '' } }))
        .resolve(questionsUrl.writing, undefined)
    }),
  )

  it.effect('scene: a sent one stays to look at, and its address opens it', () =>
    Effect.gen(function* () {
      const s = yield* opened({ status: 'answered', direction: 'reviews', review: id }, withReviews(reviewRow(id, { status: 'answered', needsPerson: false })))
      s.childEmit(VisualReview, `visual-review:${id}`, VisualReviewEvents.Closed())
        .emitted(IslandEvents.PanelMoved({ params: { review: '' } }))
        .resolve(questionsUrl.writing, undefined)
    }),
  )
})
