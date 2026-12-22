import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TuiActions } from '../src/app/actions.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { TuiControl } from '../src/app/ui-control.ts'

/**
 * Answering a question is the person's decision (golden rule 12): the card's digits and Enter reach the plugin's own
 * `questions.answer` through `TuiChoiceCard.answer`, and no command an agent may call leads there. This pins both halves:
 * the shell publishes no answer command, and the person's key is what sends one.
 */

const agent = { _tag: 'agent', name: 'tui-mcp' } as const

/** A terminal with a card open: the state in which an answer would be possible at all. */
const cardOpen = (): Model => ({
  ...TuiModel.initial({ width: 100, height: 30, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  selected: 't1',
  question: { id: 'q1', question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }], multiSelect: false, allowCustom: true },
  questionFeature: 'questions',
  questionPick: [],
  focus: 'card',
})

describe('answering a question', () => {
  it.effect('is not a command on the terminal, so no agent call can reach it', () =>
    Effect.gen(function* () {
      const model = cardOpen()
      const dispatched: Array<Msg> = []
      const control = yield* TuiControl.make({
        commands: TuiControl.commands,
        model: () => model,
        dispatch: messages => Effect.sync(() => void dispatched.push(...messages)),
      })

      // Every command the terminal publishes, called the way an agent calls one with empty input: whatever a call lands,
      // folded through the real update, sends no answer. Most refuse on decode, which is not an answer either.
      for (const command of control.commands()) yield* Effect.ignore(control.run(command.id, {}, agent))
      let after = model
      const sent: Array<Command> = []
      for (const message of dispatched) {
        const next = step(after, message, [])
        after = next.model
        sent.push(...next.commands)
      }
      assert.deepStrictEqual(
        sent.filter(command => command._tag === 'AnswerQuestion'),
        [],
        'no command an agent may call lands an answer',
      )
      assert.isUndefined(TuiActions.of('tui.question.answer'), 'and the terminal declares no such action to list')

      // Naming one anyway is refused as an unknown command, and the refusal is in the controller's log.
      const refused = yield* Effect.flip(control.run('tui.question.answer', { id: 'q1', selected: ['SQLite'] }, agent))
      assert.strictEqual(refused.code, 'unknown-command')
      assert.include(refused.message, 'is not a command on this terminal')
      const log = yield* control.records()
      assert.deepStrictEqual(
        log.filter(record => record.id === 'tui.question.answer').map(record => `${record.outcome}:${record.refused}`),
        ['refused:unknown-command'],
      )

      // The refusal is about that call alone: a declared command still runs for an agent.
      const applied = yield* control.run('tui.palette.run', { action: 'help' }, agent)
      assert.strictEqual(applied.record.outcome, 'applied')
    }),
  )

  it('runs from the person’s key, through the declaration that drew the card', () => {
    const picked = step(cardOpen(), { _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text: '1' } } }, [])
    assert.deepStrictEqual(picked.model.questionPick, ['SQLite'])
    const answered = step(picked.model, { _tag: 'Input', event: { _tag: 'Key', key: { id: 'return', text: '' } } }, [])
    assert.deepStrictEqual(answered.commands, [{ _tag: 'AnswerQuestion', thread: 't1', id: 'q1', selected: ['SQLite'], custom: '', feature: 'questions' }])
  })
})
