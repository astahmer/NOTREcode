import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Checkbox, CheckboxEvents, RadioGroup, RadioGroupEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { composerEditorTag, PluginComposer } from '@notrecode/web-plugin/composer'
import { FitFrame } from '@notrecode/web-plugin/sandboxed-page'
import { Effect } from 'effect'
import type { Question } from '../src/question-contracts.ts'
import { questionTimelineCard } from '../src/ui-metadata.ts'
import { QuestionAnswer } from '../src/ui/question-answer.ts'
import questionCardIsland, {
  AnswerQuestion,
  AnswerQuestions,
  QuestionCard,
  QuestionCardMessage,
  QuestionCardNoDeps,
  ReadQuestion,
} from '../src/ui/question-card.ts'

/**
 * The card under a `questions.ask` tool row (`timeline.card:questions.ask`): it reads its question by call id and answers
 * it with the composer the Questions panel draws (`QuestionAnswer.form`), so the timeline and the panel answer alike.
 */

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
const composing = <S extends { expectMount: (mount: ReturnType<typeof PluginComposer.Completion> | ReturnType<typeof FitFrame>) => S }>(
  s: S,
  values: ReadonlyArray<Question>,
): S => {
  const shown = values.filter(value => value.status === 'open' && value.heldBy === undefined)
  return shown.reduce((scene, value) => {
    const fences = QuestionAnswer.richParts(value.question).flatMap(part => (part._tag === 'Html' ? [part.title || 'Preview'] : []))
    const choices = value.options.flatMap(option => (option.preview == null ? [] : [`Preview: ${option.label}`]))
    // Each sandboxed preview fits its page: a fence up to 320 px, a choice's up to 200 px.
    const framed = [...fences.map(label => FitFrame({ label, min: 48, max: 320 })), ...choices.map(label => FitFrame({ label, min: 48, max: 200 }))].reduce(
      (next, frame) => next.expectMount(frame),
      scene,
    )
    return value.allowCustom ? framed.expectMount(PluginComposer.Completion({})) : framed
  }, s)
}

const loaded = (value: Question) =>
  Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), s =>
    composing(s.expectHas(ReadQuestion.make()).resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [value] })), [value]),
  )

const loadedMany = (values: ReadonlyArray<Question>) =>
  Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), s =>
    composing(s.expectHas(ReadQuestion.make()).resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [...values] })), values),
  )

describe('the question card', () => {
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
        .expectHas(ReadQuestion.make())
        .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [question()] }))
        .expectMount(PluginComposer.Completion({}))
        .expectMount(FitFrame({ label: 'Preview: Yes', min: 48, max: 200 }))
        .expectMount(FitFrame({ label: 'Preview: No', min: 48, max: 200 }))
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
        .expect(Locator.attr('aria-label', 'Preview: Yes'))
        .toHaveAttribute('srcdoc', /default-src 'none'.*--notre-color-bg:/su)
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
      s.expectHas(ReadQuestion.make())
        .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [] }))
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
        .expect(Locator.attr('data-question-progress'))
        .toBeAbsent()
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
        .toExist()
        .expect(Locator.attr('data-question-settled', 'q-1'))
        .toHaveText('Database — Answered: SQLite')
        .expect(Locator.attr('data-question-settled', 'q-2'))
        .toHaveText('Runtime — Answered: Node, Bun')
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
        .expect(Locator.attr('data-question-settled', 'q-1'))
        .toHaveText('Ship today? — Skipped')
        .expect(Locator.attr('data-question-settled', 'q-2'))
        .toHaveText('Tag the release? — Answered: “next week”')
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
        .expect(Locator.attr('aria-label', 'Layout'))
        .toHaveAttribute('srcdoc', /default-src 'none'.*<div id="mock">mockup<\/div>/su)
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

  it.effect('scene: the newest waiting card leaves a subagent’s question to the dock and answers its own', () =>
    Effect.gen(function* () {
      const older = question({
        id: 'q-sub',
        threadId: 't-child',
        relayThreadId: 't-1',
        threadTitle: 'Migrate the schema',
        question: 'Drop the column?',
        options: [{ label: 'Drop' }, { label: 'Keep' }],
        createdAt: 1_796_489_000_000,
      })
      const own = question({ id: 'q-own', question: 'Keep the old API?', options: [{ label: 'Yes' }, { label: 'No' }] })
      const s = yield* Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), scene =>
        scene
          .expectHas(ReadQuestion.make())
          .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [own], pending: [older, own], thread: 't-1' }))
          .expectMount(PluginComposer.Completion({})),
      )
      s.expect(Locator.attr('data-question-progress'))
        .toBeAbsent()
        .expect(Locator.attr('data-question-origin'))
        .toBeAbsent()
        .expect(Locator.attr('data-question-choice', 'Drop'))
        .toBeAbsent()
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toExist()
    }),
  )

  it.effect('scene: an older waiting card leaves its question to the newer form; one the parent agent holds says so', () =>
    Effect.gen(function* () {
      const own = question({ id: 'q-old', header: 'Database', question: 'Which database?' })
      const newer = question({ id: 'q-new', question: 'Tag it?', createdAt: 1_796_490_100_000 })
      const waiting = yield* Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), scene =>
        scene.expectHas(ReadQuestion.make()).resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [own], pending: [own, newer], thread: 't-1' })),
      )
      waiting
        .expect(Locator.attr('data-question', 'waiting'))
        .toExist()
        .expect(Locator.attr('data-question-waiting', 'q-old'))
        .toHaveText('Database — Waiting')
        .expect(Locator.attr('data-question-answer'))
        .toBeAbsent()
      const held = yield* loaded(question({ id: 'q-held', header: 'Tone', heldBy: { threadId: 't-parent', until: 1_796_490_300_000 } }))
      held.expect(Locator.attr('data-question-waiting', 'q-held')).toHaveText('Tone — With the parent agent')
    }),
  )

  it.effect('scene: one CLI question parked on the run card leaves the timeline card waiting; a batch is answered inline in the timeline card', () =>
    Effect.gen(function* () {
      const parked = question({ id: 'q-run', header: 'Layout', question: 'Which layout?', onRunCard: true })
      const card = yield* Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), scene =>
        scene.expectHas(ReadQuestion.make()).resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [parked], pending: [parked], thread: 't-1' })),
      )
      card
        .expect(Locator.attr('data-question-waiting', 'q-run'))
        .toHaveText('Layout — Waiting')
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toBeAbsent()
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
        composing(
          scene
            .expectHas(ReadQuestion.make())
            .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [first, second], pending: [first, second], thread: 't-1' })),
          [first, second],
        ),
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
