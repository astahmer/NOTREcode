import { assert, describe, it } from '@effect/vitest'
import type { TuiLook } from '@notrecode/runtime-contracts/cli-settings'
import { step } from '../src/app/loop.ts'
import { Look } from '../src/app/look.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { Canvas } from '../src/render/screen.ts'

/**
 * `tui.look` is data: the same TUI draws one column with a prompt between two rules, a numbered approval menu and a dim
 * footer when a pack asks for it, and its boxed panes when nothing does.
 */

const look: TuiLook = {
  frame: 'column',
  startPane: 'transcript',
  prompt: '❯ ',
  speakers: 'marks',
  toolRows: 'verbs',
  approval: 'menu',
  status: 'footer',
  hint: '? for shortcuts',
  modeLabels: { ask: '⏸ manual mode on' },
  tools: { 'shell.run': { name: 'Bash', title: 'Bash command', verb: 'Ran', noun: 'shell command' }, 'fs.read': { verb: 'Read', noun: 'file' } },
}

const ready = (preset: TuiLook): Model => {
  const initial = TuiModel.initial({ width: 80, height: 24, channel: 'local' })
  return {
    ...initial,
    connection: 'ready',
    me: 'local',
    selected: 't1',
    look: preset,
    panes: { ...initial.panes, intent: 'transcript' },
    statusFacts: { ...initial.statusFacts, approval: 'ask' },
  }
}

const waiting = (preset: TuiLook): Model => ({
  ...ready(preset),
  run: { runId: 'r1', state: 'waitingApproval', step: 1 },
  pending: { runId: 'r1', key: 'approval:shell:1', reason: 'touch hello.txt', request: 'd-1', tool: 'shell.run' },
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
    key: (id: 'up' | 'down' | 'return' | 'escape') => send({ _tag: 'Input', event: { _tag: 'Key', key: { id, text: '' } } }),
  }
}

describe('tui.look', () => {
  it('draws the column frame: no boxes, the prompt between two rules and the mode footer', () => {
    const screen = drive(ready(look)).screen
    const lines = screen.split('\n')
    const prompt = lines.findIndex(line => line.startsWith('❯'))
    assert.isAbove(prompt, 0, screen)
    assert.match(lines[prompt - 1] ?? '', /^─{80}$/u)
    assert.match(lines[prompt + 1] ?? '', /^─{80}$/u)
    assert.include(lines[prompt + 2] ?? '', '⏸ manual mode on · ? for shortcuts')
    assert.notInclude(screen, '┌')
    assert.notInclude(screen, '│')
  })

  it('keeps the boxed panes and the status bar when no look is set', () => {
    const screen = drive(ready({})).screen
    assert.include(screen, '│')
    assert.notInclude(screen, '⏸ manual mode on')
  })

  it('draws an approval as a titled menu over the composer, answered by 1 or 2', () => {
    const tui = drive(waiting(look))
    assert.include(tui.screen, ' Bash command')
    assert.include(tui.screen, ' touch hello.txt')
    assert.include(tui.screen, ' Do you want to proceed?')
    assert.include(tui.screen, ' ❯ 1. Yes')
    assert.include(tui.screen, '   2. No')
    assert.notInclude(tui.screen, '[a] approve', 'the menu replaces the key card')
    assert.notInclude(tui.screen, '⏸ manual mode on', 'the open menu takes the composer and the footer')
    tui.press('1')
    assert.deepStrictEqual(tui.commands, [{ _tag: 'Approve', runId: 'r1', key: 'approval:shell:1', request: 'd-1' }])
  })

  it('moves the menu mark with the arrows and Enter answers the marked row', () => {
    const tui = drive(waiting(look))
    tui.key('down')
    assert.include(tui.screen, ' ❯ 2. No')
    tui.key('return')
    assert.strictEqual(tui.commands.length, 1)
    assert.strictEqual(tui.commands[0]?._tag, 'Reject')
  })

  it('Esc cancels the call, as the menu says', () => {
    const tui = drive(waiting(look))
    tui.key('escape')
    assert.strictEqual(tui.commands[0]?._tag, 'Reject')
  })

  it('folds a run of finished calls into one sentence in the look’s words', () => {
    assert.strictEqual(Look.summary(look, ['shell.run', 'fs.read', 'shell.run']), 'Ran 2 shell commands, read 1 file')
    assert.strictEqual(Look.summary({}, ['x.y']), 'Called 1 tool')
    assert.strictEqual(Look.argument({ command: 'touch  hello.txt', timeout: 5 }), 'touch hello.txt')
  })
})
