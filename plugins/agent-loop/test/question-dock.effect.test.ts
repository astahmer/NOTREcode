import { FitFrame } from '@notrecode/web-plugin/sandboxed-page'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { RadioGroup, RadioGroupEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Question } from '../src/question-contracts.ts'
import { questionDockItem } from '../src/ui-metadata.ts'
import { AnswerQuestion, dockHolds, QuestionCardMessage, QuestionCardNoDeps, ReadQuestion } from '../src/ui/question-card.ts'

/** Owner ask 5421a423 item 1: the thread's waiting questions also dock above the composer and answer there. */

const question = (over: Partial<Question> = {}): Question => ({
  id: 'q-1',
  askedBy: 'agent:coder',
  recipient: 'person:alice',
  threadId: 't-1',
  question: 'Which store?',
  header: 'Database',
  options: [{ label: 'Postgres' }, { label: 'SQLite' }],
  multiSelect: false,
  allowCustom: false,
  preview: null,
  status: 'open',
  answer: null,
  links: [],
  detached: true,
  createdAt: 1_796_490_000_000,
  expiresAt: 1_796_491_800_000,
  ...over,
})

describe('the questions dock above the composer', () => {
  it.effect('is the question card island in the composer dock', () =>
    Effect.sync(() => {
      assert.strictEqual(questionDockItem.slot, 'thread.composer.dock')
      assert.deepStrictEqual(questionDockItem.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' })
    }),
  )

  it.effect('holds what the thread end does not show: an ask that lets the agent work on, or one passed up from a subagent', () =>
    Effect.sync(() => {
      const holds = (value: Question) => dockHolds({ question: value, thread: 't-1' })
      assert.isTrue(holds(question()))
      assert.isTrue(holds(question({ detached: false, threadId: 't-child', relayThreadId: 't-1' })))
      assert.isFalse(holds(question({ detached: false })))
      assert.isFalse(holds(question({ heldBy: { threadId: 't-1', until: 1_796_490_600_000 } })))
      assert.isFalse(holds(question({ status: 'answered' })))
    }),
  )

  it.effect('scene: draws nothing while no question waits', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.expectHas(ReadQuestion.make())
        .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [], pending: [], thread: 't-1', dock: true }))
        .expect(Locator.attr('data-question'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a waiting question gets the room of a row waiting on a person, and its answer empties the dock', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.expectHas(ReadQuestion.make())
        .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [question()], pending: [question()], thread: 't-1', dock: true }))
        .expect(Locator.attr('data-question', 'open'))
        .toHaveAttribute('data-dock-approval', '')
        .childEmit(RadioGroup, 'choices:q-1', RadioGroupEvents.Picked({ value: 'Postgres' }))
        .click(Locator.attr('data-question-submit', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['Postgres'], custom: '' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [], pending: [], thread: 't-1', dock: true }))
        .expect(Locator.attr('data-question'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: folds to one line and opens again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.expectHas(ReadQuestion.make())
        .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [question()], pending: [question()], thread: 't-1', dock: true }))
        .click(Locator.attr('data-question-fold', 'open'))
        .expect(Locator.attr('data-question-dock', 'folded'))
        .toHaveAttribute('data-dock-approval', false)
        .expect(Locator.attr('data-question-line', 'q-1'))
        .toHaveText('Which store?')
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toBeAbsent()
        .click(Locator.attr('data-question-fold', 'folded'))
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toExist()
    }),
  )

  it.effect('scene: a folded question reads its words, never its preview fence markup', () =>
    Effect.gen(function* () {
      const asked = question({ question: 'Which header?\n\n```html preview Header\n<div>Short header mock</div>\n```\n\nPick **one**.' })
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.expectHas(ReadQuestion.make())
        .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [asked], pending: [asked], thread: 't-1', dock: true }))
        // Open, the fence draws in its sandboxed frame.
        .expectMount(FitFrame({ label: 'Header', min: 48, max: 320 }))
        .click(Locator.attr('data-question-fold', 'open'))
        .expect(Locator.attr('data-question-line', 'q-1'))
        .toHaveText('Which header? Pick one.')
        .expect(Locator.inside(Locator.attr('data-question-line', 'q-1'), Locator.tag('strong')))
        .toHaveText('one')
    }),
  )

  it.effect('scene: the timeline card of an ask the dock holds keeps one waiting line and no form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.expectHas(ReadQuestion.make())
        .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [question()], pending: [question()], thread: 't-1' }))
        .expect(Locator.attr('data-question-waiting', 'q-1'))
        .toHaveText('Database — Waiting')
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toBeAbsent()
    }),
  )
})
