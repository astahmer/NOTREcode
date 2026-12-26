import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Option } from 'effect'
import type { Question } from '../src/question-contracts.ts'
import { SubagentQuestions } from '../src/subagent-question.ts'
import { KeepPlace } from '../src/ui/keep-place.ts'
import subagentQuestionIsland, { ReadCard, SubagentQuestionCard, SubagentQuestionMessage, SubagentQuestionNoDeps } from '../src/ui/subagent-question.ts'
import { subagentQuestionItem } from '../src/ui-metadata.ts'

/**
 * What a subagent asks its parent draws as a card: who asks, the question, its choices and where it stands. The ids and
 * instructions the agent reads stay folded away. A message stored before the questions had a part draws the same way.
 */

const here = 't-parent'
const asking = '84997caf-1111-4222-8333-444455556666'
const id = '0b1f5f0e-7f0c-4b51-9a37-3f4c1d2e5a60'
const other = '1c2f5f0e-7f0c-4b51-9a37-3f4c1d2e5a61'

const question = (over: Partial<Question> = {}): Question => ({
  id,
  askedBy: 'mcp:codex-mcp-client',
  recipient: 'person:alice',
  threadId: asking,
  threadTitle: 'Close a tab',
  heldBy: { threadId: here, until: 300_000 },
  question: 'Which shortcut closes a tab?',
  options: [{ label: 'Cmd+W', recommended: true, description: 'as every browser does' }, { label: 'Ctrl+Q' }],
  multiSelect: false,
  allowCustom: true,
  preview: null,
  status: 'open',
  answer: null,
  links: [],
  createdAt: 1,
  expiresAt: 9_000_000,
  ...over,
})

const answered = (over: Partial<NonNullable<Question['answer']>> = {}) =>
  question({ status: 'answered', answer: { selected: ['Cmd+W'], custom: null, by: 'agent:lead', at: 5, via: 'parent', ...over } })

const params = (questions: readonly [Question, ...ReadonlyArray<Question>], old = false) => {
  const data = SubagentQuestions.of(questions)
  return { threadId: here, data: old ? 'null' : JSON.stringify(data), text: SubagentQuestions.text(data, 240) }
}

const part = (name: string) => Locator.attr('data-part', name)

const drawn = (slot: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(SubagentQuestionNoDeps, {})
    s.expectHas(ReadCard.make()).resolve(ReadCard, SubagentQuestionMessage.Loaded(ReadCard.cardOf(slot)))

    return s
  })

const follows = (s: { readonly subscriptions: Iterable<unknown> }) => [...s.subscriptions].length > 0
const key = (ids: string) => Subscription.keyOf('standing', [asking, ids])
const stands = (...questions: ReadonlyArray<Question>) =>
  SubagentQuestionMessage.ReadStanding({ standing: questions.map(each => ({ id: each.id, question: each, error: '' })) })

describe('the text of a subagent’s questions', () => {
  it('reads back as the questions it was written from, asked directly or passed up', () => {
    const several = question({ id: other, question: 'Two things:\n- the menu\n- the key\n\nWhich first?', options: [] })
    const escalation = (reason: string | null) => ({ escalation: { by: 'agent:lead', at: 2, reason } })
    for (const questions of [
      [question()],
      [question(), several],
      [question(escalation('not mine to say')), several],
      [question(escalation(null))],
    ] satisfies ReadonlyArray<readonly [Question, ...ReadonlyArray<Question>]>) {
      const data = SubagentQuestions.of(questions)
      const text = SubagentQuestions.text(data, 240)
      assert.isTrue(new RegExp(SubagentQuestions.oldText, 'u').test(text), text)
      assert.deepStrictEqual(SubagentQuestions.fromText(text), Option.some(data))
    }
    const { threadTitle: _, ...untitled } = question({ threadId: null })
    const bare = SubagentQuestions.of([untitled])
    assert.deepStrictEqual(SubagentQuestions.fromText(SubagentQuestions.text(bare, 0)), Option.some(bare))
    assert.isTrue(Option.isNone(SubagentQuestions.fromText('[subagent question] Your subagent in the garden asks:')))
    assert.isFalse(new RegExp(SubagentQuestions.oldText, 'u').test('He wrote [subagent question] Your subagent in “x”'))
  })

  // The owner's picture of 2026-12-26: asked through Claude Code, stored as text alone, drawn as the raw text.
  it('reads three questions asked through Claude Code, each with long choices that hold colons and prices', () => {
    const ids = ['0d60234e-4322-45ec-8b7a-caea3703d22b', 'e5588b4b-8d6e-40e2-b93f-5b8ee2e0f93b', '06506b55-eca8-4f23-95ba-16746a2405bf']
    const text = [
      '[subagent question] Your subagent in “Share the planned work with contributors: how it works, then set up” (thread 9f5ac02c-f687-43e9-9e6a-18c8e44e936e) asks:',
      `- ${ids[0]}: You want to share the planned work without putting it in the repository. Where should they see it? Free and Basic plans cannot hide anything from a member, so inviting people shows them all of it. Nothing is created until you answer.`,
      '    - A new, free workspace (recommended): $0. Your current workspace stays private. Everyone in the new one is an administrator.',
      '    - Your current workspace: Hiding teams from contributors needs the Business plan: $80 a month for five people, billed yearly.',
      '    - Public issues only: Simplest, if every planned item may be public.',
      `- ${ids[1]}: Who should be invited first? In a free workspace each person can change or delete everything and invite others.`,
      '    - The four who can already write to the repository (recommended): Ana, Bo, Cy and Dee.',
      '    - One or two of them first: Name them in your answer.',
      `- ${ids[2]}: What may contributors see in the shared place?`,
      '    - Only items I approve one by one (recommended): Nothing is shared by accident.',
      '    - Every work item not marked internal: Less work, more risk.',
      'Answer each one you can from what you know with questions.answerSubagent (id, selected or custom), or pass them one level up with questions.escalate (id, reason): to the agent that delegated your thread, or to the user when none did. Without either, they go up in 300 s.',
    ].join('\n')
    const read = Option.getOrThrow(SubagentQuestions.inMessage([{ _tag: 'Text', text }]))
    assert.strictEqual(read.threadTitle, 'Share the planned work with contributors: how it works, then set up')
    assert.deepStrictEqual(
      read.questions.map(each => each.id),
      ids,
    )
    assert.deepStrictEqual(
      read.questions.map(each => each.options.map(option => option.label)),
      [
        ['A new, free workspace', 'Your current workspace', 'Public issues only'],
        ['The four who can already write to the repository', 'One or two of them first'],
        ['Only items I approve one by one', 'Every work item not marked internal'],
      ],
    )
    assert.deepStrictEqual(
      read.questions.map(each => each.options.map(option => option.recommended === true)),
      [
        [true, false, false],
        [true, false],
        [true, false],
      ],
    )
    assert.isTrue(new RegExp(SubagentQuestions.oldText, 'u').test(text))
  })

  it('a terminal reads who asks, each question and its choices, with no id and no instruction', () => {
    const data = SubagentQuestions.of([question()])
    const words = { _tag: 'Text' as const, text: SubagentQuestions.text(data, 240) }
    const expected = 'Close a tab asks:\nWhich shortcut closes a tab?\n- Cmd+W (recommended)\n- Ctrl+Q'
    assert.strictEqual(SubagentQuestions.linesFor([{ _tag: 'Extension', kind: SubagentQuestions.partKind, data }, words]), expected)
    assert.strictEqual(SubagentQuestions.linesFor([words]), expected)
    assert.isUndefined(SubagentQuestions.linesFor([{ _tag: 'Text', text: 'hello' }]))
  })
})

describe('the card of a subagent’s question', () => {
  it('its slot item draws the part and claims the old texts', () => {
    assert.strictEqual(subagentQuestionItem.slot, 'timeline.part:agent-loop.subagent-question')
    assert.strictEqual(subagentQuestionItem.fromText, SubagentQuestions.oldText)
    assert.deepStrictEqual(subagentQuestionItem.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/subagent-question' })
    assert.strictEqual(subagentQuestionIsland.component, SubagentQuestionCard)
    assert.strictEqual(subagentQuestionIsland.events, IslandEvents)
  })

  for (const old of [false, true])
    it.effect(`says who asks, the question and its choices, with the agent’s text folded${old ? ', for a message stored as text alone' : ''}`, () =>
      Effect.gen(function* () {
        const s = yield* drawn(params([question()], old))
        s.expectMount(KeepPlace({}))
        s.expect(part('subagent-head')).toHaveText(/Close a tab.*asks$/u)
        s.expect(part('subagent-asks')).toHaveText('Which shortcut closes a tab?')
        s.expect(part('subagent-choice')).toHaveCount(2)
        s.expect(part('subagent-card')).toHaveText(/Cmd\+W \(recommended\): as every browser does/u)
        s.expect(part('subagent-state')).toHaveText('Reading where it stands…')
        s.expect(Locator.text(id)).toBeAbsent()
        s.expect(part('subagent-text')).toBeAbsent()
        s.expect(part('subagent-fold')).toHaveAttribute('aria-expanded', 'false')
        s.click(part('subagent-fold'))
        s.expect(part('subagent-fold')).toHaveAttribute('aria-expanded', 'true')
        s.expect(part('subagent-text')).toHaveText(/questions\.answerSubagent/u)
        // It only tells: the thread's chip and the fold are all there is to press.
        s.expect(Locator.tag('button')).toHaveCount(2)
      }),
    )

  it.effect('the chip opens the thread that asks', () =>
    Effect.gen(function* () {
      const s = yield* drawn(params([question()]))
      s.expectMount(KeepPlace({}))
      s.click(part('subagent-asker')).emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: asking, title: 'Close a tab' } }))
    }),
  )

  it.effect('follows an open question until it is answered, then says the answer and reads no more', () =>
    Effect.gen(function* () {
      const s = yield* drawn(params([question()]))
      s.expectMount(KeepPlace({}))
      s.subscription(key(id), stands(question()))
      s.expect(part('subagent-state')).toHaveText('Waiting for this agent')
      s.subscription(key(id), stands(question({ heldBy: { threadId: 't-top', until: 1 } })))
      s.expect(part('subagent-state')).toHaveText('Passed up, waiting for the agent above')
      const { heldBy: _, ...person } = question()
      s.subscription(key(id), stands(person))
      s.expect(part('subagent-state')).toHaveText('Passed up, waiting for a person')
      assert.isTrue(follows(s))
      s.subscription(key(id), stands(answered({ custom: 'and Escape closes a menu' })))
      s.expect(part('subagent-state')).toHaveText('Answered by this agent: Cmd+W, “and Escape closes a menu”')
      s.expect(Locator.attr('data-chosen', 'true')).toHaveText(/^Cmd\+W/u)
      assert.isFalse(follows(s))
    }),
  )

  it.effect('says how a question ended when nobody answered it, or somebody else did', () =>
    Effect.gen(function* () {
      const { heldBy: _, ...person } = answered({ by: 'person:alice' })
      for (const [settled, words] of [
        [question({ status: 'skipped' }), 'Skipped, no answer given'],
        [question({ status: 'withdrawn', withdrawnReason: 'asked again' }), 'Withdrawn: asked again'],
        [question({ status: 'expired' }), 'Timed out without an answer'],
        [answered({ via: 'recommended' }), 'Applied on its own, no answer in time'],
        [{ ...answered(), heldBy: { threadId: 't-top', until: 1 } }, 'Answered by the agent above'],
        [{ ...person, answer: { selected: [], custom: 'Ctrl+Q', by: 'person:alice', at: 5 } }, 'Answered: “Ctrl+Q”'],
      ] satisfies ReadonlyArray<readonly [Question, string]>) {
        const s = yield* drawn(params([question()]))
        s.expectMount(KeepPlace({}))
        s.subscription(key(id), stands(settled))
        s.expect(part('subagent-state')).toHaveText(words)
        assert.isFalse(follows(s))
      }
      // A person's marked choice is the whole answer: no line says it again.
      const s = yield* drawn(params([question()]))
      s.expectMount(KeepPlace({}))
      s.subscription(key(id), stands({ ...person, answer: { selected: ['Cmd+W'], custom: null, by: 'person:alice', at: 5 } }))
      s.expect(Locator.attr('data-chosen', 'true')).toHaveText(/^Cmd\+W/u)
      s.expect(part('subagent-state')).toBeAbsent()
    }),
  )

  it.effect('a question that cannot be read says so, never that it waits, and what was read stays when a later read fails', () =>
    Effect.gen(function* () {
      const s = yield* drawn(params([question(), question({ id: other, question: 'And reopens it?', options: [] })]))
      s.expectMount(KeepPlace({}))
      const failed = (each: string) => ({ id: each, question: null, error: 'no access' })
      const both = key(`${id} ${other}`)
      s.subscription(both, SubagentQuestionMessage.ReadStanding({ standing: [{ id, question: answered(), error: '' }, failed(other)] }))
      s.expect(Locator.attr('data-state', 'answered')).toHaveCount(1)
      s.expect(Locator.attr('data-state', 'unknown')).toHaveText(/could not be read: no access$/u)
      assert.isTrue(follows(s))
      s.subscription(both, SubagentQuestionMessage.ReadStanding({ standing: [failed(id), failed(other)] }))
      s.expect(Locator.attr('data-state', 'answered')).toHaveCount(1)
    }),
  )

  it.effect('a text it cannot read stays as it was written', () =>
    Effect.gen(function* () {
      const s = yield* drawn({ threadId: here, data: 'null', text: '[subagent question] Your subagent in “cut' })
      s.expect(part('subagent-text')).toHaveText('[subagent question] Your subagent in “cut')
      assert.isFalse(follows(s))
    }),
  )
})
