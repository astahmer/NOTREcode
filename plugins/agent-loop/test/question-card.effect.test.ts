import { fileInput } from '@notrecode/threads/web/answer-files'
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Checkbox, CheckboxEvents, RadioGroup, RadioGroupEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { composerEditorTag, PluginComposer } from '@notrecode/web-plugin/composer'
import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import { Effect } from 'effect'
import type { Question } from '../src/question-contracts.ts'
import { askToolView, askUserQuestionView, questionTimelineCard } from '../src/ui-metadata.ts'
import { QuestionCall } from '../src/ui/question-call.ts'
import { QuestionAnswer } from '../src/ui/question-answer.ts'
import questionCardIsland, { AnswerQuestion, AnswerQuestions, QuestionCard, QuestionCardMessage, QuestionCardNoDeps } from '../src/ui/question-card.ts'

/**
 * The card under a `questions.ask` tool row (`timeline.card:questions.ask`): it reads its question by call id and answers
 * it with the composer the Questions panel draws (`QuestionAnswer.form`), so the timeline and the panel answer alike.
 */

/** The card's own live read, as a scene feeds it. */
const reading = Subscription.keyOf('questions', [])

const question = (over: Partial<Question> = {}): Question => ({
  id: 'q-1',
  askedBy: 'agent:coder',
  recipient: 'person:alice',
  threadId: 't-1',
  question: 'Ship it today?',
  options: [
    { label: 'Yes', preview: '<p>Today: ship the card</p>' },
    { label: 'No', description: 'wait for review', preview: '<p>Review first</p>' },
  ],
  multiSelect: false,
  allowCustom: true,
  preview: null,
  status: 'open',
  answer: null,
  links: [],
  createdAt: 1_796_490_000_000,
  expiresAt: 1_796_491_800_000,
  ...over,
})

const answered = question({ status: 'answered', answer: { selected: ['Yes'], custom: null, by: 'person:alice', at: 1_796_490_060_000 } })

/** The shown question's own-answer field mounts the lent composer's completion: a scene acknowledges it running. */
const composing = <
  S extends { expectMount: (mount: ReturnType<typeof fileInput> | ReturnType<typeof PluginComposer.Completion> | ReturnType<typeof SandboxedPage.drawn>) => S },
>(
  s: S,
  values: ReadonlyArray<Question>,
): S => {
  const shown = values.filter(value => value.status === 'open' && value.heldBy === undefined)
  return shown.reduce((scene, value) => {
    const fences = QuestionAnswer.richParts(value.question).flatMap(part =>
      part._tag === 'Html' ? [{ label: part.title || 'Preview', html: part.html, fit: { min: 48, max: 320 } }] : [],
    )
    const choices = value.options.flatMap(option =>
      option.preview == null ? [] : [{ label: `Preview: ${option.label}`, html: option.preview, fit: { min: 48, max: 200 } }],
    )
    // Each sandboxed preview fits its page: a fence up to 320 px, a choice's up to 200 px.
    const framed = [...fences, ...choices].reduce((next, frame) => next.expectMount(SandboxedPage.drawn(frame)), scene)
    const files = framed.expectMount(fileInput(shown.length > 1 ? { id: value.id } : {}))
    return value.allowCustom ? files.expectMount(PluginComposer.Completion({})) : files
  }, s)
}

const loaded = (value: Question) =>
  Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), s => composing(s.subscription(reading, QuestionCardMessage.Read({ questions: [value] })), [value]))

const loadedMany = (values: ReadonlyArray<Question>) =>
  Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), s => composing(s.subscription(reading, QuestionCardMessage.Read({ questions: [...values] })), values))

const row = Locator.attr('data-question-call')
const told = Locator.attr('data-part', 'asked-question')
const state = Locator.attr('data-part', 'asked-state')
const stateAt = (nth: number) => Locator.inside(Locator.attr('data-asked', `q-${String(nth)}`), state)

describe('the question card', () => {
  it.effect('a file alone answers only a free question and sending waits for upload or retry', () =>
    Effect.gen(function* () {
      const file = new File(['hello'], 'hello.txt', { type: 'text/plain' })
      const attachments = [{ _tag: 'AttachmentRef' as const, name: file.name, mediaType: file.type, uri: `artifact:sha256:${'a'.repeat(64)}` }]
      const draft = { selected: [], custom: '', attachments }
      assert.isTrue(QuestionAnswer.ready(draft, true))
      assert.isFalse(QuestionAnswer.ready(draft, false))
      assert.isFalse(QuestionAnswer.ready({ ...draft, arriving: [file] }))
      assert.isFalse(QuestionAnswer.ready({ ...draft, failed: [file] }))
      assert.deepStrictEqual(QuestionAnswer.inputOf({ id: 'q', draft }), { id: 'q', selected: [], attachments })
      const scene = yield* loaded(question())
      scene.expect(Locator.text('Attach files')).toHaveAttribute('type', 'button')
    }),
  )

  it.effect('is declared as an island under the questions.ask row', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(questionTimelineCard.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' })
      assert.strictEqual(questionTimelineCard.slot, 'timeline.card:questions.ask')
      assert.strictEqual(questionCardIsland.component, QuestionCard)
      assert.strictEqual(questionCardIsland.events, IslandEvents)
    }),
  )

  it.effect('scene: reading, then the question, a choice and Answer through questions.answer', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.expect(Locator.attr('data-question', 'pending'))
        .toHaveAttribute('hidden', '')
        .subscription(reading, QuestionCardMessage.Read({ questions: [question()] }))
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
        .expectMount(SandboxedPage.drawn({ label: 'Preview: Yes', html: '<p>Today: ship the card</p>', fit: { min: 48, max: 200 } }))
        .expectMount(SandboxedPage.drawn({ label: 'Preview: No', html: '<p>Review first</p>', fit: { min: 48, max: 200 } }))
        .expect(Locator.attr('data-question', 'open'))
        .toExist()
        .expect(Locator.attr('data-question-submit', 'q-1'))
        .toHaveAttribute('disabled', '')
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toHaveAttribute('aria-checked', 'false')
        // A choice's own preview draws in a sandboxed frame with no network, themed with the page's tokens.
        .expect(Locator.attr('data-choice-preview'))
        .toHaveCount(2)
        .expect(Locator.inside(Locator.attr('data-question-answer', 'q-1'), Locator.attr('aria-label', 'Preview: Yes')))
        .toHaveAttribute('sandbox', 'allow-scripts')
        .childEmit(RadioGroup, 'choices:q-1', RadioGroupEvents.Picked({ value: 'Yes' }))
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('data-question-submit', 'q-1'))
        .toHaveAttribute('disabled', false)
        .click(Locator.attr('data-question-submit', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['Yes'], custom: '' } }))
        .expect(Locator.attr('data-question-submit', 'q-1'))
        .toHaveText('Sending…')
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [answered] }))
        .expect(Locator.attr('data-answer'))
        .toHaveText('Answered: Yes')
        .expect(Locator.attr('data-question-answer'))
        .toBeAbsent()
    }),
  )

  // Owner 2026-12-20: a "Question…" box sat above the composer while a turn worked and no question ever showed.
  it.effect('scene: a call with no question yet, or none at all, draws nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.subscription(reading, QuestionCardMessage.Read({ questions: [] }))
        .expect(Locator.attr('data-question', 'pending'))
        .toHaveAttribute('hidden', '')
        .expect(Locator.text('Question…'))
        .toBeAbsent()
    }),
  )

  // Owner 2026-12-18: the own answer was a bare textarea that could not reference a thread, a file or a skill.
  it.effect('scene: the own answer is the lent thread composer, scoped to the thread, and Enter sends it', () =>
    Effect.gen(function* () {
      const s = yield* loaded(question({ options: [] }))
      s.expect(Locator.inside(Locator.attr('data-question-answer', 'q-1'), Locator.tag('textarea')))
        .toBeAbsent()
        // The lent `@` list binds only to a field inside a form beside its host.
        .expect(Locator.inside(Locator.attr('data-question-own-answer-form', 'q-1'), Locator.tag(composerEditorTag)))
        .toHaveAttribute('aria-label', 'Your answer')
        .expect(Locator.attr('data-menu-id', 'question-answer-q-1-mentions'))
        .toHaveAttribute('data-thread', 't-1')
        .keydown(Locator.attr('aria-label', 'Your answer'), 'Enter')
        .expectIgnored()
      assert.deepStrictEqual(s.pending, [], 'Enter on an empty answer sends nothing')
      s.fireElement(PluginComposer.Editor, Locator.attr('aria-label', 'Your answer'), 'draft-input', { value: 'see @plans/09.md' })
        .keydown(Locator.attr('aria-label', 'Your answer'), 'Enter')
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: [], custom: 'see @plans/09.md' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [answered] }))
    }),
  )

  it.effect('scene: Skip sends nothing chosen; a failed answer says why and keeps the card answerable', () =>
    Effect.gen(function* () {
      const s = yield* loaded(question())
      s.click(Locator.attr('data-question-skip', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: [], custom: '' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Failed({ error: 'The question was already answered. Reload the thread.' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('The question was already answered. Reload the thread.')
        .expect(Locator.attr('data-question-skip', 'q-1'))
        .toHaveAttribute('disabled', false)
    }),
  )

  it.effect("scene: the agent's proposed reply is confirmed in one press with its message id", () =>
    Effect.gen(function* () {
      const s = yield* loaded(
        question({ proposal: { messageId: 'm-42', selected: ['No'], custom: 'after the review', by: 'agent:coder', at: 1_796_490_030_000 } }),
      )
      s.expect(Locator.attr('data-question-use-reply', 'm-42'))
        .toHaveText('Use this reply')
        .click(Locator.attr('data-question-use-reply', 'm-42'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['No'], custom: 'after the review' }, fromMessageId: 'm-42' }))
        .resolve(
          AnswerQuestion,
          QuestionCardMessage.Loaded({
            questions: [question({ status: 'answered', answer: { selected: ['No'], custom: 'after the review', by: 'person:alice', at: 1_796_490_060_000 } })],
          }),
        )
        .expect(Locator.attr('data-answer'))
        .toHaveText(/Answered: No/)
    }),
  )

  it.effect('two cards on one timeline keep their own drafts: a choice in one never presses the other', () =>
    Effect.gen(function* () {
      const first = yield* loaded(question())
      const second = yield* loaded(question({ id: 'q-2', question: 'Tag the release?' }))
      first
        .childEmit(RadioGroup, 'choices:q-1', RadioGroupEvents.Picked({ value: 'Yes' }))
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toHaveAttribute('aria-checked', 'true')
      second
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toHaveAttribute('aria-checked', 'false')
        .expect(Locator.attr('data-question-submit', 'q-2'))
        .toHaveAttribute('disabled', '')
      second
        .fireElement(PluginComposer.Editor, Locator.attr('aria-label', 'Your answer'), 'draft-input', { value: 'next week' })
        .click(Locator.attr('data-question-submit', 'q-2'))
        .expectHas(AnswerQuestion.make({ id: 'q-2', draft: { selected: [], custom: 'next week' } }))
      assert.deepStrictEqual(first.pending, [], 'the first card sent nothing')
      second.resolve(AnswerQuestion, QuestionCardMessage.Failed({ error: 'The question was already answered. Reload the thread.' }))
      first.expect(Locator.attr('role', 'alert')).toBeAbsent()
    }),
  )

  it.effect('scene: a batch of questions is one inline card with every question and one Submit for all of them', () =>
    Effect.gen(function* () {
      const first = question({
        id: 'q-1',
        header: 'Database',
        question: 'Which database?',
        options: [{ label: 'SQLite' }, { label: 'Postgres' }],
        allowCustom: false,
      })
      const second = question({
        id: 'q-2',
        header: 'Runtime',
        question: 'Which runtimes?',
        options: [{ label: 'Node' }, { label: 'Bun' }],
        multiSelect: true,
        allowCustom: false,
        batch: { id: 'q-1', index: 1, total: 2 },
      })
      const s = yield* loadedMany([first, second])
      s.expect(Locator.attr('data-question-batch'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-question-item', 'q-1'), Locator.attr('data-question-progress')))
        .toHaveText('1 of 2')
        .expect(Locator.inside(Locator.attr('data-question-item', 'q-2'), Locator.attr('data-question-progress')))
        .toHaveText('2 of 2')
        .expect(Locator.attr('data-question-next'))
        .toBeAbsent()
        .expect(Locator.attr('data-question-prompt', 'q-1'))
        .toExist()
        .expect(Locator.attr('data-question-prompt', 'q-2'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-question-item', 'q-1'), Locator.attr('data-question-header')))
        .toHaveText('Database')
        .expect(Locator.inside(Locator.attr('data-question-item', 'q-2'), Locator.attr('data-question-header')))
        .toHaveText('Runtime')
        .expect(Locator.attr('data-question-choice', 'SQLite'))
        .toExist()
        .expect(Locator.attr('data-question-choice', 'Node'))
        .toExist()
        .expect(Locator.attr('data-question-submit'))
        .toHaveAttribute('disabled', '')
        .childEmit(RadioGroup, 'choices:q-1', RadioGroupEvents.Picked({ value: 'SQLite' }))
        .childEmit(Checkbox, 'choice:q-2:Node', CheckboxEvents.Toggled({ checked: true }))
        .childEmit(Checkbox, 'choice:q-2:Bun', CheckboxEvents.Toggled({ checked: true }))
        .expect(Locator.attr('data-question-choice', 'Bun'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('data-question-submit'))
        .toHaveAttribute('disabled', false)
        .click(Locator.attr('data-question-submit'))
        .expectHas(
          AnswerQuestions.make({
            entries: [
              { id: 'q-1', draft: { selected: ['SQLite'], custom: '' }, skip: false },
              { id: 'q-2', draft: { selected: ['Node', 'Bun'], custom: '' }, skip: false },
            ],
          }),
        )
        .resolve(
          AnswerQuestions,
          QuestionCardMessage.Loaded({
            questions: [
              { ...first, status: 'answered', answer: { selected: ['SQLite'], custom: null, by: 'person:alice', at: 1_796_490_060_000 } },
              { ...second, status: 'answered', answer: { selected: ['Node', 'Bun'], custom: null, by: 'person:alice', at: 1_796_490_060_000 } },
            ],
          }),
        )
        .expect(Locator.attr('data-question-answer'))
        .toBeAbsent()
        .expect(Locator.attr('data-answer'))
        .toHaveText('Answered')
        .click(row)
        // The marked choices are the whole answer: no line says them again.
        .expect(stateAt(1))
        .toBeAbsent()
        .expect(stateAt(2))
        .toBeAbsent()
        .expect(Locator.attr('data-chosen', 'true'))
        .toHaveCount(3)
    }),
  )

  it.effect('scene: Skip toggles one question of a batch skipped and Submit sends the skips with the answers', () =>
    Effect.gen(function* () {
      const first = question({ id: 'q-1', question: 'Ship today?', options: [{ label: 'Yes' }], allowCustom: false })
      const second = question({
        id: 'q-2',
        question: 'Tag the release?',
        options: [{ label: 'Yes' }],
        batch: { id: 'q-1', index: 1, total: 2 },
      })
      const s = yield* loadedMany([first, second])
      s.click(Locator.attr('data-question-skip', 'q-1'))
        .expect(Locator.attr('data-question-skipped', 'q-1'))
        .toHaveText('Skipped')
        .expectMount(fileInput({ id: 'q-2' }))
        .expectMount(PluginComposer.Completion({}))
        .fireElement(PluginComposer.Editor, Locator.attr('data-question-own-answer', 'q-2'), 'draft-input', { value: 'next week' })
        .expect(Locator.attr('data-question-submit'))
        .toHaveAttribute('disabled', false)
        .click(Locator.attr('data-question-submit'))
        .expectHas(
          AnswerQuestions.make({
            entries: [
              { id: 'q-1', draft: { selected: [], custom: '' }, skip: true },
              { id: 'q-2', draft: { selected: [], custom: 'next week' }, skip: false },
            ],
          }),
        )
        .resolve(
          AnswerQuestions,
          QuestionCardMessage.Loaded({
            questions: [
              { ...first, status: 'skipped', answer: { selected: [], custom: null, by: 'person:alice', at: 1_796_490_060_000 } },
              {
                ...second,
                status: 'answered',
                answer: { selected: [], custom: 'next week', by: 'person:alice', at: 1_796_490_060_000 },
              },
            ],
          }),
        )
        .expect(Locator.attr('data-answer'))
        .toHaveText('1 skipped, 1 answered')
        .click(row)
        .expect(stateAt(1))
        .toHaveText('Skipped')
        .expect(stateAt(2))
        .toHaveText('Answered: “next week”')
    }),
  )

  it.effect('the composer sends what questions.answer takes: an empty typed answer is left out, a multi-select adds', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(QuestionAnswer.inputOf({ id: 'q-1', draft: { selected: ['Yes'], custom: '  ' } }), { id: 'q-1', selected: ['Yes'] })
      assert.deepStrictEqual(QuestionAnswer.inputOf({ id: 'q-1', draft: { selected: [], custom: ' soon ' } }), { id: 'q-1', selected: [], custom: 'soon' })
      assert.deepStrictEqual(QuestionAnswer.toggled({ selected: ['a'], multiSelect: false, label: 'b' }), ['b'])
      assert.deepStrictEqual(QuestionAnswer.toggled({ selected: ['a'], multiSelect: true, label: 'b' }), ['a', 'b'])
      assert.deepStrictEqual(QuestionAnswer.toggled({ selected: ['a', 'b'], multiSelect: true, label: 'a' }), ['b'])
      assert.strictEqual(QuestionAnswer.wordsOf({ selected: ['No'], custom: 'after the review' }), 'No, “after the review”')
    }),
  )
})

/** The row of a call in a thread's messages, as the slot hands the call over. */
const rowOf = (call: { readonly input: unknown; readonly output?: unknown; readonly isError?: boolean }) =>
  Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), s =>
    s.subscription(
      reading,
      QuestionCardMessage.Called({
        call: QuestionCall.of({
          input: JSON.stringify(call.input),
          output: call.output === undefined ? '' : JSON.stringify(call.output),
          isError: call.isError === true ? 'true' : 'false',
        }),
      }),
    ),
  )

// The owner's pictures of 2026-12-26: the row said "Where / Who / What — Waiting", and raw JSON when opened.
describe('the row of a question in the messages', () => {
  const input = {
    questions: [
      {
        question: 'Where should they see the planned work?',
        header: 'Where',
        options: [{ label: 'A new workspace', description: 'it is free' }, { label: 'This one' }],
      },
      { question: 'Who is invited first?', header: 'Who', options: [{ label: 'All four' }] },
      { question: 'What may they see?', header: 'What', options: [{ label: 'Only approved items' }] },
    ],
  }
  const asked = input.questions.map((each, index) => question({ ...each, id: `q-${String(index + 1)}`, batch: { id: 'q-1', index, total: 3 } }))
  const settledAs = (index: number, over: Partial<Question>) => question({ ...asked[index], ...over })
  const answeredWith = (label: string): Partial<Question> => ({
    status: 'answered',
    answer: { selected: [label], custom: null, by: 'person:alice', at: 1_796_490_060_000 },
  })

  it.effect('closed, one question reads as its text and its state, never its short header', () =>
    Effect.gen(function* () {
      const s = yield* rowOf({ input: { questions: [input.questions[0]] } })
      for (const [stored, words] of [
        [asked[0], 'Waiting for you'],
        [settledAs(0, { heldBy: { threadId: 't-parent', until: 1_796_490_300_000 } }), 'With the parent agent'],
        [settledAs(0, answeredWith('This one')), 'Answered: This one'],
        [settledAs(0, { status: 'skipped' }), 'Skipped'],
        [settledAs(0, { status: 'expired' }), 'Timed out without an answer'],
        [settledAs(0, { status: 'withdrawn' }), 'Withdrawn without an answer'],
      ] satisfies ReadonlyArray<readonly [Question | undefined, string]>) {
        const fresh = yield* rowOf({ input: { questions: [input.questions[0]] } })
        fresh
          .subscription(reading, QuestionCardMessage.Read({ questions: stored === undefined ? [] : [stored], thread: 't-1' }))
          .expect(row)
          .toHaveText(`Where should they see the planned work?${words}`)
          .expect(row)
          .toHaveAttribute('aria-expanded', 'false')
          .expect(told)
          .toBeAbsent()
      }
      // A call still being written, or one nothing is known of yet, draws nothing.
      s.expect(row).toBeAbsent()
    }),
  )

  it.effect('closed, several questions read as how many, the first one, and where they stand', () =>
    Effect.gen(function* () {
      const s = yield* rowOf({ input })
      s.subscription(reading, QuestionCardMessage.Read({ questions: asked, thread: 't-1' }))
        .expect(row)
        .toHaveText('3 questionsWhere should they see the planned work?Waiting for you')
        .subscription(reading, QuestionCardMessage.Read({ questions: [settledAs(0, answeredWith('This one')), ...asked.slice(1)], thread: 't-1' }))
        .expect(row)
        .toHaveText('3 questionsWhere should they see the planned work?1 answered, 2 waiting for you')
    }),
  )

  it.effect('opened, it draws each question whole with its choices and answer, follows them, and never shows JSON', () =>
    Effect.gen(function* () {
      const s = yield* rowOf({ input })
      s.subscription(reading, QuestionCardMessage.Read({ questions: asked, thread: 't-1' }))
        .click(row)
        .expect(row)
        .toHaveAttribute('aria-expanded', 'true')
        .expect(told)
        .toHaveCount(3)
        .expect(Locator.text('it is free'))
        .toExist()
        .expect(stateAt(1))
        .toHaveText('Waiting for you')
        .expect(row)
        .toHaveText(/^3 questionsAnswer in the form below$/u)
        // It only tells: the one place to answer is the form at the end of the thread.
        .expect(Locator.tag('button'))
        .toHaveCount(1)
        .subscription(
          reading,
          QuestionCardMessage.Read({
            questions: [settledAs(0, answeredWith('This one')), settledAs(1, { status: 'skipped' }), settledAs(2, { status: 'expired' })],
            thread: 't-1',
          }),
        )
        .expect(stateAt(1))
        .toBeAbsent()
        .expect(Locator.attr('data-chosen', 'true'))
        .toHaveText(/^This one/u)
        .expect(stateAt(2))
        .toHaveText('Skipped')
        .expect(stateAt(3))
        .toHaveText('Timed out without an answer')
        // Opened, the head still says how it ended.
        .expect(row)
        .toHaveText('3 questions1 answered, 1 skipped, 1 timed out')
        .expect(Locator.attr('data-question', 'settled'))
        .toHaveText(/^[^{}[\]]*$/u)
        .click(row)
        .expect(told)
        .toBeAbsent()
    }),
  )

  it.effect('words sent with a marked choice are told without saying the choice again', () =>
    Effect.gen(function* () {
      const s = yield* rowOf({ input: { questions: [input.questions[0]] } })
      const both = settledAs(0, { status: 'answered', answer: { selected: ['This one'], custom: 'for now', by: 'person:alice', at: 1_796_490_060_000 } })
      s.subscription(reading, QuestionCardMessage.Read({ questions: [both], thread: 't-1' }))
        .expect(row)
        .toHaveText('Where should they see the planned work?Answered: This one, “for now”')
        .click(row)
        .expect(Locator.attr('data-chosen', 'true'))
        .toHaveText(/^This one/u)
        .expect(stateAt(1))
        .toHaveText('Also: “for now”')
    }),
  )

  it.effect('an old call nothing is stored for reads from the call itself, and says so when its answer is not known', () =>
    Effect.gen(function* () {
      const one = { questions: [input.questions[0]] }
      const outcome = {
        questionId: 'q-1',
        status: 'answered',
        selected: ['This one'],
        custom: null,
        note: 'go on',
        answers: [{ questionId: 'q-1', question: 'Where should they see the planned work?', status: 'answered', selected: ['This one'], custom: null }],
      }
      const answeredCall = yield* rowOf({ input: one, output: outcome })
      answeredCall
        .expect(row)
        .toHaveText('Where should they see the planned work?Answered: This one')
        .subscription(reading, QuestionCardMessage.ReadFailed({ error: 'no question for call c-1', missing: true }))
        .expect(row)
        .toHaveText('Where should they see the planned work?Answered: This one')
        .expect(Locator.attr('role', 'alert'))
        .toBeAbsent()
      const words = yield* rowOf({ input: one, output: 'User has answered your questions: This one' })
      words.expect(row).toHaveText('Where should they see the planned work?User has answered your questions: This one')
      const unknown = yield* rowOf({ input: one, output: { content: [] } })
      unknown.expect(row).toHaveText('Where should they see the planned work?What came of it is not recorded')
      const open = yield* rowOf({ input: one, output: { ...outcome, status: 'open', answers: [{ ...outcome.answers[0], status: 'open', selected: [] }] } })
      open
        .subscription(reading, QuestionCardMessage.ReadFailed({ error: 'no question for call c-1', missing: true }))
        .expect(row)
        .toHaveText('Where should they see the planned work?What came of it is not recorded')
    }),
  )

  it.effect('a call that was refused says so, with the reason once opened', () =>
    Effect.gen(function* () {
      const s = yield* rowOf({ input: { questions: [input.questions[0]] }, output: { message: 'a question needs a thread' }, isError: true })
      s.expect(row)
        .toHaveText('Where should they see the planned work?Could not be asked')
        .click(row)
        .expect(state)
        .toHaveText('Could not be asked: a question needs a thread')
      const unreadable = yield* rowOf({ input: { question: 7 }, output: 'invalid input', isError: true })
      unreadable.expect(row).toHaveText('A questionCould not be asked')
    }),
  )

  it.effect('a call still being asked says nothing of a question the server does not hold yet; another failed read says why', () =>
    Effect.gen(function* () {
      const s = yield* rowOf({ input })
      s.subscription(reading, QuestionCardMessage.ReadFailed({ error: 'no question for call c-1', missing: true }))
        .expect(Locator.attr('data-question', 'pending'))
        .toHaveAttribute('hidden', '')
        .subscription(reading, QuestionCardMessage.ReadFailed({ error: 'The server did not answer.', missing: false }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('The server did not answer.')
    }),
  )

  it.effect('two rows of the same call open on their own', () =>
    Effect.gen(function* () {
      const read = QuestionCardMessage.Read({ questions: asked, thread: 't-1' })
      const first = (yield* rowOf({ input })).subscription(reading, read)
      const second = (yield* rowOf({ input })).subscription(reading, read)
      first.click(row).expect(told).toHaveCount(3)
      second.expect(told).toBeAbsent()
    }),
  )

  it('both ask tools leave their row to the card', () => {
    assert.strictEqual(askToolView.row, 'hidden')
    assert.strictEqual(askUserQuestionView.row, 'hidden')
  })
})

describe('a question rendered rich, recommended and gathered', () => {
  it.effect('scene: the prompt is Markdown, a closed html preview fence draws in the sandboxed frame, an unclosed one stays text', () =>
    Effect.gen(function* () {
      const s = yield* loaded(
        question({
          question: [
            'Ship **the card** today?',
            '',
            '```html preview Layout',
            '<div id="mock">mockup</div>',
            '```',
            '',
            '```html preview',
            '<script>never</script>',
          ].join('\n'),
          options: [{ label: 'Yes', description: 'Ship it.' }, { label: 'No' }],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-question-prompt', 'q-1'), Locator.tag('strong')))
        .toHaveText('the card')
        .expect(Locator.attr('data-question-html'))
        .toHaveCount(1)
        .expect(Locator.attr('aria-label', 'Layout'))
        .toHaveAttribute('sandbox', 'allow-scripts')
        .expect(Locator.attr('data-question-prompt', 'q-1'))
        .toHaveText(/```html preview\s+<script>never<\/script>/u)
    }),
  )

  it.effect('splits rich text into Markdown and closed preview fences only', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(QuestionAnswer.richParts('Pick one:\n```html preview Chart\n<svg></svg>\n```\nthen go'), [
        { _tag: 'Markdown', text: 'Pick one:' },
        { _tag: 'Html', html: '<svg></svg>', title: 'Chart' },
        { _tag: 'Markdown', text: 'then go' },
      ])
      assert.deepStrictEqual(QuestionAnswer.richParts('```html\n<b>x</b>\n```'), [{ _tag: 'Markdown', text: '```html\n<b>x</b>\n```' }])
      assert.deepStrictEqual(QuestionAnswer.richParts('```html preview\n<b>x</b>'), [{ _tag: 'Markdown', text: '```html preview\n<b>x</b>' }])
    }),
  )

  it.effect('scene: the recommended choice carries its mark, and a Markdown description draws under its row', () =>
    Effect.gen(function* () {
      const s = yield* loaded(
        question({
          options: [
            { label: 'Yes', recommended: true, description: 'Ship `v2` now.' },
            { label: 'No', description: 'See [the review](https://example.com/review)\nfirst.' },
          ],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-question-choice', 'Yes'), Locator.attr('data-question-recommended')))
        .toHaveText('Recommended')
        .expect(Locator.inside(Locator.attr('data-question-choice', 'No'), Locator.attr('data-question-recommended')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-question-choice', 'Yes'), Locator.tag('code')))
        .toHaveText('v2')
        .expect(Locator.inside(Locator.attr('data-question-choice-note', 'No'), Locator.tag('a')))
        .toHaveAttribute('href', 'https://example.com/review')
        .expect(Locator.inside(Locator.attr('data-question-choice', 'No'), Locator.tag('a')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a thread’s timeline card says its question waits and leaves the form to the composer; one the parent agent holds says so', () =>
    Effect.gen(function* () {
      const own = question({ id: 'q-own', header: 'Database', question: 'Which database?' })
      const waiting = yield* Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), scene =>
        scene.subscription(reading, QuestionCardMessage.Read({ questions: [own], thread: 't-1' })),
      )
      waiting
        .expect(Locator.attr('data-question', 'waiting'))
        .toExist()
        .expect(row)
        .toHaveText('Which database?Waiting for you')
        .expect(Locator.attr('data-question-answer'))
        .toBeAbsent()
      const held = yield* loaded(question({ id: 'q-held', header: 'Tone', heldBy: { threadId: 't-parent', until: 1_796_490_300_000 } }))
      held.expect(row).toHaveText(/With the parent agent$/u)
    }),
  )

  it.effect('scene: one CLI question parked on the run card leaves the timeline card waiting; a batch is one form on the composer', () =>
    Effect.gen(function* () {
      const parked = question({ id: 'q-run', header: 'Layout', question: 'Which layout?', onRunCard: true })
      const card = yield* Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), scene =>
        scene.subscription(reading, QuestionCardMessage.Read({ questions: [parked], thread: 't-1' })),
      )
      card.expect(row).toHaveText('Which layout?Waiting for you').expect(Locator.attr('data-question-choice', 'Yes')).toBeAbsent()
      const first = question({
        id: 'q-b1',
        header: 'Database',
        question: 'Which database?',
        allowCustom: false,
        onRunCard: true,
        batch: { id: 'q-b1', index: 0, total: 2 },
      })
      const second = question({
        id: 'q-b2',
        header: 'Runtime',
        question: 'Which runtime?',
        options: [{ label: 'Node' }],
        onRunCard: true,
        batch: { id: 'q-b1', index: 1, total: 2 },
      })
      const batch = yield* Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), scene =>
        composing(scene.subscription(reading, QuestionCardMessage.Read({ questions: [first, second], thread: 't-1', place: 'composer' })), [first, second]),
      )
      batch
        .expect(Locator.attr('data-question-batch'))
        .toExist()
        .expect(Locator.attr('data-question-prompt', 'q-b1'))
        .toExist()
        .expect(Locator.attr('data-question-prompt', 'q-b2'))
        .toExist()
        .expect(Locator.attr('data-question-choice', 'Node'))
        .toExist()
        .expect(Locator.attr('data-question-own-answer', 'q-b2'))
        .toExist()
        .expect(Locator.attr('data-question-answer', 'q-b1'))
        .toExist()
    }),
  )

  // The picture of 2026-12-25: on a phone "2 of 3" stood alone on a line, right under the Skip of the question before it.
  it.effect('scene: on the message box a question of a form with no header shares its line with its place in the form', () =>
    Effect.gen(function* () {
      const plain = { question: 'Which database?', allowCustom: false, onRunCard: true, options: [{ label: 'Postgres' }, { label: 'SQLite' }] } as const
      const first = question({ ...plain, id: 'q-p1', batch: { id: 'q-p1', index: 0, total: 2 } })
      const second = question({ ...plain, id: 'q-p2', header: 'Runtime', batch: { id: 'q-p1', index: 1, total: 2 } })
      const form = yield* Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), scene =>
        composing(scene.subscription(reading, QuestionCardMessage.Read({ questions: [first, second], thread: 't-1', place: 'composer' })), [first, second]),
      )
      const lead = Locator.attr('data-question-lead')
      form
        .expect(Locator.attr('data-question-prompt', 'q-p1'))
        .toHaveCount(1)
        .expect(Locator.inside(lead, Locator.attr('data-question-prompt', 'q-p1')))
        .toExist()
        .expect(Locator.inside(lead, Locator.attr('data-question-progress')))
        .toHaveText('1 of 2')
        .expect(Locator.inside(lead, Locator.attr('data-question-prompt', 'q-p2')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an answer the parent agent gave, or the recommended choice a timeout applied, says who answered', () =>
    Effect.gen(function* () {
      const parent = yield* loaded(
        question({ status: 'answered', answer: { selected: ['No'], custom: null, by: 'agent:lead', at: 1_796_490_060_000, via: 'parent' } }),
      )
      parent.expect(Locator.attr('data-answer')).toHaveText('Answered by the parent agent: No')
      const timedOut = yield* loaded(
        question({ status: 'answered', answer: { selected: ['Yes'], custom: null, by: 'agent-loop', at: 1_796_490_060_000, via: 'recommended' } }),
      )
      timedOut.expect(Locator.attr('data-answer')).toHaveText('Recommended choice applied: Yes')
    }),
  )
})

describe('a visual review on the question card', () => {
  const review = question({ id: 'q-9', question: 'Is the new header good?', options: [{ label: 'Good' }], review: { pictures: [], changes: [] } })
  const look = { kind: 'questions.questions', params: { thread: 't-1', item: 'q:q-9', review: 'q:q-9' } }

  it.effect('scene: is one line whose "Look" opens it in the Questions panel, never a form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.subscription(reading, QuestionCardMessage.Read({ questions: [review] }))
        .expect(Locator.attr('data-question-review', 'q-9'))
        .toHaveText(/^Visual review Is the new header good\?Look$/u)
        .expect(Locator.attr('data-question-answer'))
        .toBeAbsent()
        .click(Locator.attr('data-question-look', 'q-9'))
        .emitted(IslandEvents.OpenPanel(look))
    }),
  )

  it.effect('scene: beside a plain question, that one keeps its own form and Answer', () =>
    Effect.gen(function* () {
      const plain = question({ options: [{ label: 'Yes' }, { label: 'No' }] })
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.subscription(reading, QuestionCardMessage.Read({ questions: [plain, review] }))
        .expectMount(fileInput({}))
        .expectMount(PluginComposer.Completion({}))
        .expect(Locator.attr('data-question-look', 'q-9'))
        .toExist()
        .childEmit(RadioGroup, 'choices:q-1', RadioGroupEvents.Picked({ value: 'Yes' }))
        .click(Locator.attr('data-question-submit', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['Yes'], custom: '' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [answered, review] }))
    }),
  )
})
