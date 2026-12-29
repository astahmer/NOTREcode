import { assert, describe, it } from '@effect/vitest'
import { messagesList, threadsTitles } from '@notrecode/threads/contracts'
import { threadsSeenMany } from '@notrecode/threads/seen'
import { Option, Schema } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { agentOnlyReads } from '../src/only-reads-contracts.ts'
import { QuestionAnswers } from '../src/question-answers.ts'
import { Question, questionsBoard } from '../src/question-contracts.ts'
import { turnsSummary, turnsTiming } from '../src/turn-summary-contracts.ts'
import scenes from '../ui/scenes.ts'

/** The agent loop's timeline scenes (`plugins/agent-loop/ui/scenes.ts`) answer each operation through its Schema. */
describe('the agent loop timeline scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/agent-loop/ui/scenes.ts', scenes }]), [
      'agent-loop-answers-record-populated',
      'agent-loop-mockup-card',
      'agent-loop-only-reads-pending',
      'agent-loop-question-card-answered',
      'agent-loop-question-card-error',
      'agent-loop-question-card-loading',
      'agent-loop-question-card-phone',
      'agent-loop-question-card-populated',
      'agent-loop-question-card-several',
      'agent-loop-questions-panel-phone',
      'agent-loop-questions-panel-populated',
      'agent-loop-subagent-question-populated',
      'agent-loop-visual-review-card',
    ])
  })

  it('every answer decodes as the operation it stands in for', () => {
    const outputs = scenes.scenes.flatMap(scene =>
      scene.fixtures.flatMap(fixture => (fixture.reply.ok ? [{ operation: fixture.operation, output: fixture.reply.output }] : [])),
    )
    const decoders = new Map(
      Object.entries({
        'agent.onlyReads': Schema.decodeUnknownSync(agentOnlyReads.output),
        'messages.list': Schema.decodeUnknownSync(messagesList.output),
        'questions.get': Schema.decodeUnknownSync(Question),
        'questions.batch': Schema.decodeUnknownSync(Schema.Array(Question)),
        'questions.board': Schema.decodeUnknownSync(questionsBoard.output),
        'threads.seenMany': Schema.decodeUnknownSync(threadsSeenMany.output),
        'threads.titles': Schema.decodeUnknownSync(threadsTitles.output),
        'turns.summary': Schema.decodeUnknownSync(turnsSummary.output),
        'turns.timing': Schema.decodeUnknownSync(turnsTiming.output),
      }),
    )
    assert.isAbove(outputs.length, 0)
    for (const each of outputs) {
      const decode = decoders.get(each.operation)
      assert.isDefined(decode, `no decoder for ${each.operation}`)
      decode?.(each.output)
    }
  })

  it('the answers scene holds a message the record reads, with each answer', () => {
    const fixture = scenes.scenes.find(scene => scene.id === 'agent-loop-answers-record-populated')?.fixtures[0]
    const page = Schema.decodeUnknownSync(messagesList.output)(fixture?.reply.ok === true ? fixture.reply.output : undefined)
    const extension = page.messages[0]?.parts.find(part => part._tag === 'Extension')
    assert.strictEqual(extension?.kind, QuestionAnswers.partKind)
    const read = Option.getOrThrow(QuestionAnswers.decode(extension?.data))
    assert.deepStrictEqual(
      read.answers.map(answer => [answer.how, answer.selected.length]),
      [
        ['answered', 1],
        ['late', 1],
        ['answered', 0],
      ],
    )
  })
})
