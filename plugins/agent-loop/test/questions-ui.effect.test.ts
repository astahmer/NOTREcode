import { Component } from '@effect/ui'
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
import { QuestionNames, questionBoardOf } from '../src/question-board.ts'
import type { QuestionBoard, QuestionRow } from '../src/question-contracts.ts'
import { questionsCard, questionsPanel } from '../src/ui-metadata.ts'
import {
  AnswerQuestion,
  LoadBoard,
  Questions,
  QuestionsMessage,
  ReadOpening,
  ReadThreadsSeen,
  RememberQuestionFolds,
  UseReplyCommand,
  questionsUrl,
} from '../src/ui/questions.ts'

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
  card: [rows[0]!, rows[1]!],
  unanswered: [rows[0]!],
  answered: [rows[1]!],
  counts: { total: 4, needsYou: 2, open: 2, answered: 1, history: 1, landed: 0, withdrawn: 1, missingWorkLink: 1 },
  settled: '',
}

/** The board `questions.board` reads once Ship on Friday is answered: the row no longer needs anyone. */
const answeredBoard: QuestionBoard = {
  ...board,
  rows: rows.map((each): QuestionRow => (each.id === 'q:bbbbbbbb' ? { ...each, status: 'answered', needsPerson: false, mark: 'done' } : each)),
}

const empty: QuestionBoard = {
  viewer: 'person:alice',
  rows: [],
  card: [],
  unanswered: [],
  answered: [],
  counts: { total: 0, needsYou: 0, open: 0, answered: 0, history: 0, landed: 0, withdrawn: 0, missingWorkLink: 0 },
  settled: '',
}

/** The panel across threads, with the viewer's last read of `t-1` (`null`: never read, nothing is new). */
const opened = (url: Partial<typeof questionsUrl.defaults> = {}, boardValue: QuestionBoard = board, seenAt: number | null = null) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Questions, {})

    s.resolve(questionsUrl.reading, { ...questionsUrl.defaults, ...url })
      .resolve(ReadOpening, QuestionsMessage.Opened({ thread: '', item: '' }))
      .resolve(questionsUrl.writing, undefined)
      .resolve(LoadBoard, QuestionsMessage.Loaded({ board: boardValue }))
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
            .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item }))
            .resolve(questionsUrl.writing, undefined)
            .resolve(LoadBoard, QuestionsMessage.Loaded({ board: fixture }))
            .expectMount(NavigateListRows({ row: '[data-question-row]' }))
            .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: seen }] }))
        })
      const s = yield* pinned('open')
      s.expectMount(PluginComposer.Completion({}))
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

describe('Questions panel', () => {
  it.effect('is a panel kind any number of times, drawn by its own island, and the thread card opens it on a row', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(questionsPanel.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/questions' })
      assert.strictEqual(questionsPanel.multiple, true)
      assert.deepStrictEqual(questionsPanel.params, ['thread', 'item'])
      assert.deepStrictEqual(questionsCard.query, { operation: 'questions.board', input: { threadId: '{threadId}' } })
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
      s.click(Locator.attr('data-questions-status', 'answered'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, status: 'answered' }))
        .resolve(questionsUrl.writing, undefined)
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
        .expect(Locator.attr('data-question-row', 'a:ak000001'))
        .toHaveText(/Show the Questions card on a phone.*no date/u)
    }),
  )

  it.effect('scene: coming back, the first header also counts what someone else answered since your last read', () =>
    Effect.gen(function* () {
      const answeredByAlice = { ...board, rows: board.rows.map(each => (each.id === 'q:aaaaaaaa' ? { ...each, othersAnsweredAt: 8 } : each)) }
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
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item: '' }))
        .resolve(questionsUrl.writing, undefined)
        .resolve(LoadBoard, QuestionsMessage.Loaded({ board }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: 5 }] }))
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
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item: '' }))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, thread: 't-1' }))
        .resolve(questionsUrl.writing, undefined)
        .expectHas(LoadBoard.make({ thread: 't-1' }))
        // An older read across threads may still answer: the pinned panel shows only its own thread's rows.
        .resolve(LoadBoard, QuestionsMessage.Loaded({ board: across, threads, now }))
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
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: '', item: '' }))
        .resolve(questionsUrl.writing, undefined)
        .resolve(LoadBoard, QuestionsMessage.Loaded({ board: days, now }))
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
        .resolve(ReadOpening, QuestionsMessage.Opened({ thread: 't-1', item: '' }))
        .resolve(questionsUrl.writing, undefined)
        .resolve(LoadBoard, QuestionsMessage.Loaded({ board }))
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .resolve(ReadThreadsSeen, QuestionsMessage.SawThreads({ seen: [{ thread: 't-1', at: null }] }))
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toHaveAttribute('aria-expanded', 'true')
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
        .expectHas(LoadBoard.make({ thread: '' }))
        .resolve(LoadBoard, QuestionsMessage.Loaded({ board: answeredBoard }))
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
        .expectMount(PluginComposer.Completion({}))
        .click(Locator.attr('data-question-skip', 'q:bbbbbbbb'))
        .resolve(AnswerQuestion, QuestionsMessage.AnswerFailed({ id: 'q:bbbbbbbb', message: 'the question was withdrawn' }))
        .expect(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .toHaveAttribute('data-question-group', 'open')
        .expect(Locator.text('the question was withdrawn'))
        .toExist()
        .expectMount(NavigateListRows({ row: '[data-question-row]' }))
        .expectMount(PluginComposer.Completion({}))
    }),
  )

  it.effect('scene: a proposed reply sits above the box and is confirmed in one press', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-question-row', 'q:bbbbbbbb'))
        .expectHas(questionsUrl.save({ ...questionsUrl.defaults, item: 'q:bbbbbbbb' }))
        .resolve(questionsUrl.writing, undefined)
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('data-question-use-reply', 'm-42'))
        .toHaveText('Use this reply')
        .click(Locator.attr('data-question-use-reply', 'm-42'))
        .expectHas(UseReplyCommand.make({ id: 'q:bbbbbbbb', messageId: 'm-42', threadId: 't-1', callId: null, selected: ['yes'], custom: '' }))
        .resolve(UseReplyCommand, QuestionsMessage.Answered({ id: 'q:bbbbbbbb' }))
        .expectHas(LoadBoard.make({ thread: '' }))
        .resolve(LoadBoard, QuestionsMessage.Loaded({ board: answeredBoard }))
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
    }),
  )

  it.effect('scene: an ask id finds its row, written bare or with the caret a plan line anchors it with', () =>
    Effect.gen(function* () {
      const s = yield* opened({ status: 'answered' })
      s.type(Locator.attr('aria-label', 'Search questions'), '^ak000001').resolve(questionsUrl.writing, undefined)
      s.expect(Locator.attr('data-question-row')).toHaveCount(1)
      s.expect(Locator.attr('data-question-row', 'a:ak000001')).toExist()
    }),
  )

  it.effect('scene: nothing asked yet says so, and offers both directions back', () =>
    Effect.gen(function* () {
      const s = yield* opened({ direction: 'me-asked' }, empty)
      s.expect(Locator.attr('data-questions-empty')).toHaveText(/Nothing asked yet/u)
    }),
  )
})
