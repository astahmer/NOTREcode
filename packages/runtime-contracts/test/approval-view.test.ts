import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { ApprovalViews, UiContribution } from '../src/ui-contribution.ts'
import { ApprovalQuestions } from '../src/approval-buttons.ts'

/**
 * A run waiting on a question is not a yes or a no: the plugin that parks it declares the answers the card, the TUI and
 * the inbox draw instead of Approve and Reject, as data with the waiting run's facts filled in.
 */

const question = {
  _tag: 'ApprovalView',
  plugin: 'agent-runtimes-codex',
  id: 'agent-runtimes-codex.approval.question',
  tool: 'question',
  decide: false,
  actions: [
    {
      label: 'Answer',
      command: 'page.panel.open',
      input: { kind: 'questions.questions', params: { thread: '$threadId' } },
      primary: true,
      cli: 'notre questions list --thread $threadId',
    },
    { label: 'Skip', command: 'runs.approve', input: { runId: '$runId' }, quiet: true, cli: 'notre runs approve $runId' },
  ],
} as const

const decode = Schema.decodeUnknownResult(UiContribution)
const decodeView = (value: unknown) => {
  const entry = Schema.decodeUnknownSync(UiContribution)(value)
  assert.strictEqual(entry._tag, 'ApprovalView')
  return ApprovalViews.of([entry])
}

describe('ApprovalView', () => {
  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(question), question)
  })

  it('refuses a view that decides, names an unknown fact, or has two primaries', () => {
    assert.strictEqual(decode({ ...question, decide: true })._tag, 'Failure', 'a view replaces the decision, it never is one')
    assert.strictEqual(decode({ ...question, actions: [] })._tag, 'Failure', 'a view offers at least one answer')
    const unknownFact = { ...question, actions: [{ label: 'Open', command: 'page.panel.open', input: { kind: '$panel' } }] }
    assert.strictEqual(decode(unknownFact)._tag, 'Failure', 'only $runId and $threadId are filled')
    const twoPrimaries = { ...question, actions: [question.actions[0], { label: 'Later', command: 'runs.approve', input: {}, primary: true }] }
    assert.strictEqual(decode(twoPrimaries)._tag, 'Failure', 'one primary action at most')
    const loud = { ...question, actions: [{ ...question.actions[0], quiet: true }] }
    assert.strictEqual(decode(loud)._tag, 'Failure', 'primary and quiet exclude each other')
    assert.strictEqual(
      decode({ ...question, actions: [{ ...question.actions[1], cli: 'runs approve' }] })._tag,
      'Failure',
      'a terminal line is a notre command',
    )
  })

  it('fills the waiting run into the declared answers, and leaves an undeclared tool to the approval buttons', () => {
    const views = decodeView(question)
    assert.deepStrictEqual(ApprovalViews.buttons({ views, tool: 'question', runId: 'run-1', threadId: 'thread-1' }), [
      {
        label: 'Answer',
        command: 'page.panel.open',
        input: { kind: 'questions.questions', params: { thread: 'thread-1' } },
        primary: true,
        quiet: false,
        cli: 'notre questions list --thread thread-1',
        hint: undefined,
        formLabel: undefined,
      },
      {
        label: 'Skip',
        command: 'runs.approve',
        input: { runId: 'run-1' },
        primary: false,
        quiet: true,
        cli: 'notre runs approve run-1',
        hint: undefined,
        formLabel: undefined,
      },
    ])
    assert.isUndefined(ApprovalViews.buttons({ views, tool: 'fs.write', runId: 'run-1', threadId: 'thread-1' }))
    assert.isUndefined(ApprovalViews.buttons({ views, tool: undefined, runId: 'run-1', threadId: 'thread-1' }))
    // A run with no thread has no question panel to open: only the answer that names the run is offered.
    assert.deepStrictEqual(
      ApprovalViews.buttons({ views, tool: 'question', runId: 'run-1', threadId: '' })?.map(button => button.label),
      ['Skip'],
    )
  })

  it('a view that says its wait is a question makes every surface ask for an answer; its hint and form label travel with the answer', () => {
    const views = decodeView({
      ...question,
      question: true,
      actions: [
        { ...question.actions[0], formLabel: 'Open in Questions' },
        { ...question.actions[1], hint: 'Skip — the agent continues without an answer' },
      ],
    })
    const [answer, skip] = ApprovalViews.buttons({ views, tool: 'question', runId: 'run-1', threadId: 'thread-1' }) ?? []
    assert.strictEqual(answer?.formLabel, 'Open in Questions')
    assert.strictEqual(skip?.hint, 'Skip — the agent continues without an answer')
    assert.strictEqual(ApprovalQuestions.text({ text: 'codex asks: Which style?', agent: 'codex' }), 'Which style?')
    assert.strictEqual(ApprovalQuestions.text({ text: 'Which style?', agent: 'codex' }), 'Which style?')
    assert.strictEqual(ApprovalQuestions.text({ text: 'codex asks: Which style?', agent: null }), 'codex asks: Which style?')
  })
})
