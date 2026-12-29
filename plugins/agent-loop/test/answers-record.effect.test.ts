import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Option } from 'effect'
import { type GivenAnswer, QuestionAnswers } from '../src/question-answers.ts'
import { answersRecordItem } from '../src/ui-metadata.ts'
import answersRecordIsland, { AnswersRecord, AnswersRecordMessage, AnswersRecordNoDeps, ReadAnswers } from '../src/ui/answers-record.ts'
import { KeepPlace } from '../src/ui/keep-place.ts'

/**
 * The answers a person gave draw as one record: a short question, the answer, their own words. Never an id, and never
 * the text the agent reads. An answer stored before answers had a part of their own draws the same way.
 */

const at = new Date(2026, 11, 24, 22, 56).getTime()
const id = '0b1f5f0e-7f0c-4b51-9a37-3f4c1d2e5a60'

const given = (answer: Partial<GivenAnswer>): GivenAnswer => ({
  questionId: id,
  question: 'Which database?',
  selected: ['Postgres'],
  custom: null,
  how: 'answered',
  ...answer,
})

const params = (answers: ReadonlyArray<GivenAnswer>) => ({ at: String(at), data: JSON.stringify({ answers }), text: QuestionAnswers.text(answers) })

const drawn = (slot: Readonly<Record<string, string>>, props: { readonly parts?: string } = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AnswersRecordNoDeps, props)
    s.expectMount(KeepPlace({}))
    s.expectHas(ReadAnswers.make()).resolve(ReadAnswers, AnswersRecordMessage.Loaded({ ...ReadAnswers.recordOf(slot), now: at }))

    return s
  })

const part = (name: string) => Locator.attr('data-part', name)

describe('the text of an answer', () => {
  it('reads back as the answer it was written from, for each way an answer arrives', () => {
    const answers = [
      given({}),
      given({ custom: 'already in prod, see “ops”.' }),
      given({ selected: [], custom: 'Neither, use files' }),
      given({ selected: [] }),
      given({ how: 'late' }),
      given({ how: 'recommended' }),
      given({ how: 'ended', custom: 'after the demo' }),
    ]
    for (const answer of answers) {
      const text = QuestionAnswers.text([answer])
      assert.isTrue(new RegExp(QuestionAnswers.oldText, 'u').test(text), text)
      assert.deepStrictEqual(QuestionAnswers.fromText(text), Option.some(answer))
    }
    // Several choices are one phrase: the text never said where one ends.
    assert.deepStrictEqual(
      Option.map(QuestionAnswers.fromText(QuestionAnswers.text([given({ selected: ['A', 'B'], custom: 'both' })])), answer => [answer.selected, answer.custom]),
      Option.some([['A, B'], 'both']),
    )
    assert.isTrue(Option.isNone(QuestionAnswers.fromText('[answer] Question about lunch')))
    assert.isFalse(new RegExp(QuestionAnswers.oldText, 'u').test('I wrote [answer] Question x (“y”): z.'))
  })

  it('a terminal reads a message of answers as its questions and what was said, with no id', () => {
    const answers = [given({ custom: 'already in prod' }), given({ question: 'At night?', selected: [] })]
    const words = { _tag: 'Text' as const, text: QuestionAnswers.text(answers) }
    assert.strictEqual(
      QuestionAnswers.linesFor([words, { _tag: 'Extension', kind: QuestionAnswers.partKind, data: { answers } }]),
      'Which database? → Postgres, “already in prod”\nAt night? → skipped it',
    )
    assert.strictEqual(QuestionAnswers.linesFor([{ _tag: 'Text', text: QuestionAnswers.text([given({})]) }]), 'Which database? → Postgres')
    assert.isUndefined(QuestionAnswers.linesFor([{ _tag: 'Text', text: 'hello' }]))
  })

  it('a question is named by the sentence that asks, or by its short name when that sentence is long', () => {
    assert.strictEqual(QuestionAnswers.shortQuestion({ question: 'The strip stays at 9. **Which** one first?\n\nBoth work.' }), 'Which one first?')
    assert.strictEqual(QuestionAnswers.shortQuestion({ question: 'Pick a color. It shows on the page.' }), 'Pick a color.')
    const long = `Should ${'the very long name of the thing '.repeat(4)}stay?`
    assert.strictEqual(QuestionAnswers.shortQuestion({ question: long, header: 'Name' }), 'Name')
    assert.strictEqual(QuestionAnswers.shortQuestion({ question: long }), long)
  })
})

describe('the record of the answers a person gave', () => {
  it('its slot item draws the answers part, groups the ones in a row and claims the old texts', () => {
    assert.strictEqual(answersRecordItem.slot, 'timeline.part:agent-loop.answers')
    assert.isTrue(answersRecordItem.group)
    assert.strictEqual(answersRecordItem.fromText, QuestionAnswers.oldText)
    assert.deepStrictEqual(answersRecordItem.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/answers-record' })
    assert.strictEqual(answersRecordIsland.component, AnswersRecord)
    assert.strictEqual(answersRecordIsland.events, IslandEvents)
  })

  it.effect('one answer is its question, its choice and its note, under a head that counts it, with no id', () =>
    Effect.gen(function* () {
      const s = yield* drawn(params([given({ custom: 'already in prod' })]))
      s.expect(part('answers-head')).toHaveText(/^1 answered.*56/u)
      s.expect(part('answer-question')).toHaveText('Which database?')
      s.expect(part('answer-said')).toHaveText('Postgres')
      s.expect(part('answer-note')).toHaveText('“already in prod”')
      s.expect(Locator.attr('data-answers', '1')).toHaveText(/Which database\?Postgres“already in prod”$/u)
      // Nothing more to read: the row is no button.
      s.expect(Locator.attr('aria-expanded', 'false')).toBeAbsent()
    }),
  )

  it.effect('an answer stored as text alone draws the same; a text it cannot read stays as it was written', () =>
    Effect.gen(function* () {
      const old = yield* drawn({ at: String(at), data: 'null', text: QuestionAnswers.text([given({ how: 'late' })]) })
      old.expect(Locator.attr('data-answers', '1')).toHaveText(/^1 answered late.*Which database\?PostgresAnswered late$/u)
      const raw = yield* drawn({ at: String(at), data: 'null', text: '[answer] Question 7 (“unfinished' })
      raw.expect(part('answer-raw')).toHaveText('[answer] Question 7 (“unfinished')
    }),
  )

  it.effect('answers in a row, new or old, are one record that counts what was answered, skipped and applied', () =>
    Effect.gen(function* () {
      const old = { messageId: 'm1', at: at - 1000, data: 'null', text: QuestionAnswers.text([given({})]) }
      const next = params([given({ selected: [] }), given({ how: 'recommended' })])
      const parts = JSON.stringify([old, { messageId: 'm2', at, data: next.data, text: next.text }])
      const s = yield* drawn({ at: String(old.at), data: old.data, text: old.text }, { parts })
      s.expect(part('answers-head')).toHaveText(/^1 answered · 1 skipped · 1 applied on its own.*56/u)
      s.expect(part('answer-row')).toHaveCount(3)
      s.expect(part('answer-status')).toHaveText('Applied on its own: no answer in time')
    }),
  )

  it.effect('a grown parts prop is drawn at once', () =>
    Effect.gen(function* () {
      const first = params([given({ question: 'Which database?' })])
      const second = params([given({ question: 'Which cache?', selected: ['Redis'] })])
      const older = { messageId: 'm1', at, data: first.data, text: first.text }
      const newer = { messageId: 'm2', at: at + 1000, data: second.data, text: second.text }
      const s = yield* drawn({ at: String(at), data: first.data, text: first.text }, { parts: JSON.stringify([older]) })
      s.expect(part('answer-row')).toHaveCount(1)
      s.props({ parts: JSON.stringify([older, newer]) })
      s.expect(part('answer-row')).toHaveCount(2)
      s.expect(part('answers-head')).toHaveText(/^2 answered/u)
      s.expect(Locator.text('Which cache?')).toExist()
      s.expect(Locator.text('Redis')).toExist()
    }),
  )

  it.effect('a question that fits is whole; a long one is its last sentence, and pressed its full text', () =>
    Effect.gen(function* () {
      const fits = 'Old invoices have no tax number. What should their row show in that column?'
      const whole = yield* drawn(params([given({ question: fits }), given({})]))
      whole.expect(part('answers-head')).toHaveText(/^2 answered/u)
      whole.expect(Locator.text(fits)).toHaveCount(1)
      const question = `The strip still says 9 after every answer was sent${', and nobody knows why'.repeat(6)}. Which one do we fix first?`
      const s = yield* drawn(params([given({ question })]))
      s.expect(part('answer-question')).toHaveText('Which one do we fix first?')
      s.expect(part('answer-row')).toHaveAttribute('aria-expanded', 'false')
      s.click(part('answer-row'))
      s.expect(part('answer-row')).toHaveAttribute('aria-expanded', 'true')
      s.expect(part('answer-question')).toHaveText(question)
      s.click(part('answer-row'))
      s.expect(part('answer-question')).toHaveText('Which one do we fix first?')
    }),
  )

  it.effect('nine answers show the first five in their order; the rest come after them, and go, with one press', () =>
    Effect.gen(function* () {
      const answers = Array.from({ length: 9 }, (_, index) =>
        given({ selected: index === 6 ? [] : [`Choice ${String(index + 1)}`], how: index === 8 ? 'late' : 'answered' }),
      )
      const s = yield* drawn(params(answers))
      // The late and the skipped one are folded in their place: the head says they are there.
      s.expect(part('answers-head')).toHaveText(/^8 answered \(1 late\) · 1 skipped/u)
      s.expect(part('answer-row')).toHaveCount(5)
      s.expect(Locator.text('Choice 5')).toHaveCount(1)
      s.expect(Locator.text('Choice 9')).toBeAbsent()
      s.expect(part('answers-more')).toHaveText('Show 4 more')
      s.expect(part('answers-more')).toHaveAttribute('aria-expanded', 'false')
      s.click(part('answers-more'))
      s.expect(part('answer-row')).toHaveCount(9)
      s.expect(part('answers-more')).toHaveText('Show less')
      s.click(part('answers-more'))
      s.expect(part('answer-row')).toHaveCount(5)
    }),
  )

  it.effect('six answers are all drawn: the sixth takes the room of the fold row', () =>
    Effect.gen(function* () {
      const s = yield* drawn(params(Array.from({ length: 6 }, () => given({}))))
      s.expect(part('answer-row')).toHaveCount(6)
      s.expect(part('answers-more')).toBeAbsent()
    }),
  )
})
