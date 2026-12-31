import { assert, describe, it } from '@effect/vitest'
import type { ApprovalView } from '@notrecode/runtime-contracts/ui'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { Canvas } from '../src/render/screen.ts'

/**
 * A run waiting on a question the agent asked is answered, not approved: the terminal's card draws the answers the
 * plugin declares for the `question` tool (`ApprovalView`), one key each, and a tool nobody declares keeps approve and
 * reject.
 */

const question: ApprovalView = {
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
}

const waiting = (tool: string): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  selected: 't1',
  run: { runId: 'r1', state: 'waitingApproval', step: 1 },
  pending: { runId: 'r1', key: 'approval:cli-question:1', reason: 'codex asks: Which style should the docs use?', request: 'd-q', tool },
  approvalViews: [question],
  focus: 'card',
})

const drive = (start: Model) => {
  let model = start
  const commands: Array<Command> = []
  const send = (msg: Msg) => {
    const next = step(model, msg, [])
    model = next.model
    commands.push(...next.commands)
  }
  return {
    get model() {
      return model
    },
    get screen() {
      return Canvas.toPlainText(view(model, darkTheme).screen)
    },
    commands,
    press: (text: string) => send({ _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text } } }),
  }
}

describe('a wait whose tool declares its answers', () => {
  it('draws the declared answers in place of approve and reject, with a key each', () => {
    const tui = drive(waiting('question'))
    assert.include(tui.screen, '⏸ Waiting on you')
    assert.include(tui.screen, 'codex asks: Which style should the docs use?')
    assert.include(tui.screen, '[a] answer  [s] skip  [esc] later')
    assert.notInclude(tui.screen, '[r] reject')
  })

  it('s skips through runs.approve on the waiting run; r approves or rejects nothing', () => {
    const tui = drive(waiting('question'))
    tui.press('r')
    assert.deepStrictEqual(tui.commands, [], 'a declared wait has no reject key')
    tui.press('s')
    assert.deepStrictEqual(tui.commands, [{ _tag: 'RunAnswer', operation: 'runs.approve', input: { runId: 'r1' } }])
    assert.isNull(tui.model.pending)
  })

  it('a opens the thread’s question in the card, which is the terminal’s questions panel', () => {
    const tui = drive(waiting('question'))
    tui.press('a')
    assert.deepStrictEqual(tui.commands, [{ _tag: 'LoadQuestions', thread: 't1', attempts: 1, feature: 'questions' }])
    assert.isNotNull(tui.model.pending, 'the wait stays until the question is answered or skipped')
  })

  it('a tool nobody declares keeps approve and reject', () => {
    const tui = drive(waiting('fs.write'))
    assert.include(tui.screen, '⏸ Permission needed')
    assert.include(tui.screen, '[a] approve  [r] reject')
    tui.press('a')
    assert.deepStrictEqual(tui.commands, [{ _tag: 'Approve', runId: 'r1', key: 'approval:cli-question:1', request: 'd-q' }])
  })

  it('a wait answered elsewhere clears the card once the run moves on', () => {
    const tui = drive(waiting('question'))
    const next = step(tui.model, { _tag: 'RunState', runId: 'r1', state: 'running', reason: null }, []).model
    assert.isNull(next.pending)
    assert.strictEqual(next.focus, 'composer')
  })
})
