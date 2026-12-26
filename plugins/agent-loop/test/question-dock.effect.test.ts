import { type FileAction, fileInput, UploadAnswer } from '@notrecode/threads/web/answer-files'
import { Subscription } from '@effect/ui'
import { askCard, AskNumbers } from '@notrecode/web-plugin/ask-card'
import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { RadioGroup, RadioGroupEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { ThreadBands } from '@notrecode/runtime-contracts/thread-bands'
import { Effect, Schema } from 'effect'
import { Question } from '../src/question-contracts.ts'
import { questionBand, questionDockItem, questionStatusItem } from '../src/ui-metadata.ts'
import { answerPlace, AnswerQuestion, QuestionCardMessage, QuestionCardNoDeps } from '../src/ui/question-card.ts'

/**
 * Owner ask 5421a423 item 1: the thread's waiting questions dock above the composer and answer there. Since RM-1 and RM-4
 * (plans/work/web-thread-ux.md) the composer holds those a run is parked on, Status those nobody waits for.
 */

/** The card's own live read, as a scene feeds it. */
const reading = Subscription.keyOf('questions', [])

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
  createdAt: 1_796_490_000_000,
  expiresAt: 1_796_491_800_000,
  ...over,
})

describe('the questions dock above the composer', () => {
  it.effect('is the question card island in the composer dock', () =>
    Effect.sync(() => {
      assert.strictEqual(questionDockItem.slot, 'thread.composer.dock')
      assert.deepStrictEqual(questionDockItem.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' })
      assert.notProperty(questionDockItem, 'folds', 'a question a run is parked on never folds into the line')
      assert.deepStrictEqual(questionStatusItem.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-status' })
      assert.isTrue(questionStatusItem.folds)
    }),
  )

  it('holds what a run or a subagent is parked on; Status holds what an agent works on without; the run card its own', () => {
    assert.strictEqual(answerPlace(question()), 'composer')
    assert.strictEqual(answerPlace(question({ threadId: 't-child', relayThreadId: 't-1' })), 'composer')
    assert.strictEqual(answerPlace(question({ detached: true })), 'status')
    assert.isNull(answerPlace(question({ onRunCard: true })))
    assert.strictEqual(answerPlace(question({ onRunCard: true, batch: { id: 'q-1', index: 0, total: 2 } })), 'composer', 'a batch needs the form')
    assert.isNull(answerPlace(question({ heldBy: { threadId: 't-1', until: 1_796_490_600_000 } })))
    assert.isNull(answerPlace(question({ status: 'answered' })))
  })

  it('is said on the thread’s line only when no run waits for it', () => {
    const line = (questions: ReadonlyArray<Question>) => ThreadBands.view(questionBand, Schema.encodeSync(Schema.Array(Question))(questions))
    assert.isNull(line([question()]), 'a request on the composer is not said twice')
    assert.deepInclude(line([question({ detached: true })]), { state: 'needs', text: '1 question to answer' })
    assert.deepInclude(line([question({ detached: true }), question({ id: 'q-2', detached: true }), question({ id: 'q-3' })]), {
      state: 'needs',
      text: '2 questions to answer',
      count: 2,
    })
  })

  it.effect('scene: in Status an open form asks for no more than a band’s room', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.subscription(reading, QuestionCardMessage.Read({ questions: [question({ detached: true })], thread: 't-1', place: 'status' }))
        .expectMount(fileInput({}))
        .expect(Locator.attr('data-question', 'open'))
        .toHaveAttribute('data-dock-approval', false)
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toExist()
    }),
  )

  it.effect('scene: draws nothing while no question waits', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.subscription(reading, QuestionCardMessage.Read({ questions: [], thread: 't-1', place: 'composer' }))
        .expect(Locator.attr('data-question'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a waiting question gets the room of a row waiting on a person, and its answer empties the dock', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.subscription(reading, QuestionCardMessage.Read({ questions: [question()], thread: 't-1', place: 'composer' }))
        .expectMount(fileInput({}))
        .expect(Locator.attr('data-question', 'open'))
        .toHaveAttribute('data-dock-approval', '')
        .childEmit(RadioGroup, 'choices:q-1', RadioGroupEvents.Picked({ value: 'Postgres' }))
        .click(Locator.attr('data-question-submit', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['Postgres'], custom: '' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [], thread: 't-1', place: 'composer' }))
        .expect(Locator.attr('data-question'))
        .toBeAbsent()
    }),
  )

  // The owner's picture of 2026-12-24: over a composer the card has no field, no Answer button and no fold.
  const docked = (over: Partial<Question> = {}) =>
    Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), s =>
      s
        .subscription(reading, QuestionCardMessage.Read({ questions: [question(over)], thread: 't-1', place: 'composer', panel: 'p-dock' }))
        .expectMount(fileInput({}))
        .expectMount(AskNumbers({})),
    )

  // The thread panel around the card is a drop target too: the innermost one takes the file, so it is attached once.
  it.effect('scene: a file dropped on the card is its own answer’s', () =>
    Effect.gen(function* () {
      const file = new File(['a'], 'run.log', { type: 'text/plain' })
      const s = yield* docked({ allowCustom: true })
      s.drop(Locator.attr('data-question-choice', 'Postgres'), { files: [file] })
        .expectHas(UploadAnswer.make({ files: [file], threadId: 't-1' }))
        .resolve(UploadAnswer, { stored: [], failed: [file], notice: '' })
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toBeDisabled()
    }),
  )

  it.effect('scene: over a composer one press answers, and the card has no field and no fold', () =>
    Effect.gen(function* () {
      const s = yield* docked({ allowCustom: true, options: [{ label: 'Postgres', recommended: true }, { label: 'SQLite' }] })
      s.expect(Locator.attr('data-question', 'open'))
        .toHaveAttribute('class', askCard.card)
        .expect(Locator.attr('data-ask-choices'))
        .toHaveText('1Postgres · recommended2SQLite')
        .expect(Locator.attr('data-question-own-answer'))
        .toBeAbsent()
        .expect(Locator.attr('data-question-fold'))
        .toBeAbsent()
        .expect(Locator.attr('data-question-submit'))
        .toBeAbsent()
        .click(Locator.attr('data-question-choice', 'SQLite'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['SQLite'], custom: '' } }))
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toBeDisabled()
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [], thread: 't-1', place: 'composer' }))
        .expect(Locator.attr('data-question'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a number key answers with the choice in that place', () =>
    Effect.gen(function* () {
      const s = yield* docked()
      s.mounted(AskNumbers, 7)
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toBeDisabled(false)
        .mounted(AskNumbers, 0)
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['Postgres'], custom: '' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [], thread: 't-1', place: 'composer' }))
    }),
  )

  it.effect('scene: several choices are picked, then sent', () =>
    Effect.gen(function* () {
      const s = yield* docked({ multiSelect: true })
      s.expect(Locator.attr('data-question-submit', 'q-1'))
        .toBeDisabled()
        .click(Locator.attr('data-question-choice', 'Postgres'))
        .click(Locator.attr('data-question-choice', 'SQLite'))
        .click(Locator.attr('data-question-submit', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['Postgres', 'SQLite'], custom: '' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [], thread: 't-1', place: 'composer' }))
    }),
  )

  it.effect('scene: the composer’s words answer it, and a refused answer keeps them to send again', () =>
    Effect.gen(function* () {
      const composed = Subscription.keyOf('composed', ['p-dock', 'q-1'])
      const s = yield* docked({ allowCustom: true })
      s.subscription(composed, QuestionCardMessage.Composed({ id: 'q-1', typing: true, custom: null }))
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toHaveAttribute('data-behind', 'true')
        .subscription(composed, QuestionCardMessage.Composed({ id: 'q-1', typing: false, custom: 'A flat file' }))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: [], custom: 'A flat file' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Failed({ error: 'No connection' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('No connection')
        .expect(Locator.attr('data-question-kept', 'q-1'))
        .toHaveText('“A flat file”')
        .click(Locator.attr('data-question-submit', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: [], custom: 'A flat file' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [], thread: 't-1', place: 'composer' }))
    }),
  )

  it.effect('scene: files handed from the message box join the answer, which waits for them', () =>
    Effect.gen(function* () {
      const file = new File(['log'], 'run.log', { type: 'text/plain' })
      const attachment = { _tag: 'AttachmentRef' as const, name: file.name, mediaType: file.type, uri: `artifact:sha256:${'a'.repeat(64)}` }
      const event = (action: FileAction) => QuestionCardMessage.Files({ id: 'q-1', threadId: 't-1', action })
      const preview = { name: file.name, mediaType: file.type, size: file.size, dataUrl: 'data:text/plain,' }
      const stored = { stored: [{ file, attachment, preview }], failed: [], notice: '' }
      const s = yield* docked({ allowCustom: true })
      s.subscription(Subscription.keyOf('handed', ['p-dock', 'q-1', 't-1']), event({ _tag: 'Add', files: [file] }))
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toBeDisabled()
        .resolve(UploadAnswer, stored)
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toBeDisabled(false)
        .click(Locator.attr('data-question-choice', 'Postgres'))
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [], thread: 't-1', place: 'composer' }))
    }),
  )

  it.effect('scene: folds to one line and opens again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.subscription(reading, QuestionCardMessage.Read({ questions: [question()], thread: 't-1', place: 'composer' }))
        .expectMount(fileInput({}))
        .click(Locator.attr('data-question-fold', 'open'))
        .expect(Locator.attr('data-question-dock', 'folded'))
        .toHaveAttribute('data-dock-approval', false)
        .expect(Locator.attr('data-question-line', 'q-1'))
        .toHaveText('Which store?')
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toBeAbsent()
        .click(Locator.attr('data-question-fold', 'folded'))
        .expectMount(fileInput({}))
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toExist()
    }),
  )

  it.effect('scene: a folded question reads its words, never its preview fence markup', () =>
    Effect.gen(function* () {
      const asked = question({ question: 'Which header?\n\n```html preview Header\n<div>Short header mock</div>\n```\n\nPick **one**.' })
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.subscription(reading, QuestionCardMessage.Read({ questions: [asked], thread: 't-1', place: 'composer' }))
        .expectMount(fileInput({}))
        // Open, the fence draws in its sandboxed frame.
        .expectMount(SandboxedPage.drawn({ label: 'Header', html: '<div>Short header mock</div>', fit: { min: 48, max: 320 } }))
        .click(Locator.attr('data-question-fold', 'open'))
        .expect(Locator.attr('data-question-line', 'q-1'))
        .toHaveText('Which header? Pick one.')
        .expect(Locator.inside(Locator.attr('data-question-line', 'q-1'), Locator.tag('strong')))
        .toHaveText('one')
    }),
  )

  it.effect('scene: the timeline card of an ask the dock holds says it waits, with no form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.subscription(reading, QuestionCardMessage.Read({ questions: [question()], thread: 't-1' }))
        .expect(Locator.attr('data-question-call'))
        .toHaveText(/Waiting for you$/u)
        .expect(Locator.attr('data-question-choice', 'Postgres'))
        .toBeAbsent()
    }),
  )
})
