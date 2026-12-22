import { assert, describe, it } from '@effect/vitest'
import type { AgentInfo } from '@notrecode/agent-loop/contracts'
import type { TuiPickerRow } from '@notrecode/cli-plugin/tui'
import type { Thread } from '@notrecode/threads/contracts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { type Frame, view } from '../src/app/view.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { Canvas } from '../src/render/screen.ts'
import { Text } from '../src/render/text.ts'
import { charInput, keyInput } from './harness.ts'

/**
 * The agent and model a person picks belong to the thread they were picked for. The picker, `/model`, `/agent` and the
 * picker's "use the defaults" row all speak about the open thread (or the draft the first message is typed in): opening
 * another thread restores that thread's own choice, or the defaults when it never had one. The draft's choice travels
 * with the `CreateThread` command, so the thread that command returns gets the choice the command was built with — not
 * whatever the person picked while the answer was on its way.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread = (id: string, title: string, updatedAt: number): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const agent = (id: string, isDefault: boolean): AgentInfo => ({
  id,
  description: `${id} answers`,
  model: null,
  systemPrompt: '',
  tools: [],
  approvalMode: 'ask',
  maxSteps: 10,
  isDefault,
})

const modelRow = (id: string): TuiPickerRow => ({ id, label: `model ${id}`, detail: 'scripted' })

/** An agent a CLI runs, with the exact ids its own catalog offers and one it can no longer serve. */
const cliAgent = (id: string, choices: ReadonlyArray<[string, 'discovered' | 'configured', boolean]>): AgentInfo => ({
  ...agent(id, false),
  external: true,
  modelChoices: choices.map(([model, source, available]) => ({ id: model, source, accounts: ['claude-1'], available, efforts: [] })),
  modelCatalog: { state: 'discovered', detail: `${choices.length} model(s) from the CLI's own catalog` },
})

/** Two threads, two agents and two models, on a phone-width terminal so the transcript is 80 columns. */
const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t1', 'Ask the watcher why', 5), thread('t2', 'Port the inbox', 4)],
  selected: 't1',
  agents: [agent('default', true), agent('reviewer', false)],
  pickers: [{ feature: 'models', rows: [modelRow('scripted-a'), modelRow('scripted-b')] }],
  ...change,
})

/** The TUI's loop without a terminal: the real decoder, `step` and the view, returning what each press asked for. */
const drive = (start: Model) => {
  let model = start
  let frame: Frame = view(model, darkTheme)
  const decode = makeInputDecoder()
  const send = (msg: Msg): ReadonlyArray<Command> => {
    const next = step(model, msg, frame.hits)
    model = next.model
    frame = view(model, darkTheme)
    return next.commands
  }
  const press = (...ids: ReadonlyArray<string>): ReadonlyArray<Command> => {
    const commands: Array<Command> = []
    for (const id of ids) for (const event of decode(keyInput(id))) commands.push(...send({ _tag: 'Input', event }))
    return commands
  }
  const type = (typed: string): ReadonlyArray<Command> => {
    const commands: Array<Command> = []
    for (const char of Text.graphemes(typed)) for (const event of decode(charInput(char))) commands.push(...send({ _tag: 'Input', event }))
    return commands
  }
  return {
    get model() {
      return model
    },
    get screen() {
      return Canvas.toPlainText(frame.screen)
    },
    send,
    press,
    type,
    /** ctrl+o, the query the person narrows the list with, and the row under the cursor. */
    pick: (query: string) => [...press('ctrl+o'), ...type(query), ...press('return')],
  }
}

const isSend = (command: Command): command is Extract<Command, { _tag: 'SendAndRun' }> => command._tag === 'SendAndRun'
const isCreate = (command: Command): command is Extract<Command, { _tag: 'CreateThread' }> => command._tag === 'CreateThread'

const sentOn = (commands: ReadonlyArray<Command>): Extract<Command, { _tag: 'SendAndRun' }> => {
  const send = commands.find(isSend)
  assert.isDefined(send, `the send was refused; the commands were ${commands.map(command => command._tag).join(', ') || 'none'}`)
  if (send === undefined) throw new Error('the composer did not send')
  return send
}

const createdWith = (commands: ReadonlyArray<Command>): Extract<Command, { _tag: 'CreateThread' }> => {
  const create = commands.find(isCreate)
  assert.isDefined(create, `no thread was created; the commands were ${commands.map(command => command._tag).join(', ') || 'none'}`)
  if (create === undefined) throw new Error('the first message did not create a thread')
  return create
}

describe('the agent and model a thread was given', () => {
  it('sends on the model of the thread it was picked in, never on another thread’s', () => {
    const tui = drive(base())
    tui.pick('model scripted-a')
    assert.deepEqual(tui.model.choice, { agent: null, model: 'scripted-a' }, 'the status line follows the pick')

    // Another thread: nothing of A’s choice follows, so it sends on the defaults.
    tui.send({ _tag: 'ThreadSelect', id: 't2' })
    assert.deepEqual(tui.model.choice, { agent: null, model: null }, 'B has no choice of its own yet')
    tui.type('what runs here?')
    assert.deepEqual(sentOn(tui.press('return')), { _tag: 'SendAndRun', thread: 't2', text: 'what runs here?', agent: null, model: null })

    // B’s own pick, through the slash shortcut rather than the picker.
    tui.type('/model scripted-b')
    tui.press('return')
    assert.strictEqual(tui.model.choice.model, 'scripted-b')
    tui.type('and now?')
    assert.deepEqual(sentOn(tui.press('return')), { _tag: 'SendAndRun', thread: 't2', text: 'and now?', agent: null, model: 'scripted-b' })

    // Back to A: its own model comes back, and its send carries it.
    tui.send({ _tag: 'ThreadSelect', id: 't1' })
    assert.deepEqual(tui.model.choice, { agent: null, model: 'scripted-a' }, 'A kept the model it was given')
    assert.include(tui.screen.split('\n').find(row => row.includes('scripted-a')) ?? '', 'scripted-a', 'the status line names A’s model')
    tui.type('and here?')
    assert.deepEqual(sentOn(tui.press('return')), { _tag: 'SendAndRun', thread: 't1', text: 'and here?', agent: null, model: 'scripted-a' })
  })

  it('sends an agent pick of one thread, never the agent of another', () => {
    const tui = drive(base())
    tui.pick('agent reviewer')
    assert.deepEqual(tui.model.choice, { agent: 'reviewer', model: null })
    tui.send({ _tag: 'ThreadSelect', id: 't2' })
    assert.deepEqual(tui.model.choice, { agent: null, model: null })
    tui.type('who answers?')
    assert.deepEqual(sentOn(tui.press('return')), { _tag: 'SendAndRun', thread: 't2', text: 'who answers?', agent: null, model: null })
    tui.send({ _tag: 'ThreadSelect', id: 't1' })
    assert.deepEqual(tui.model.choice, { agent: 'reviewer', model: null })
  })

  it('sends a CLI model with the runtime that listed it, and a native model back to the native agent', () => {
    const tui = drive(
      base({
        agents: [
          agent('default', true),
          agent('reviewer', false),
          cliAgent('claude-code', [
            ['claude-opus-4-1', 'discovered', true],
            ['claude-sonnet-4-5', 'configured', false],
          ]),
        ],
      }),
    )
    // A CLI row is the pair: the model and the agent that can run it, picked in one go.
    tui.pick('claude-opus-4-1')
    assert.deepEqual(tui.model.choice, { agent: 'claude-code', model: 'claude-opus-4-1' })
    tui.type('who answers?')
    assert.deepEqual(sentOn(tui.press('return')), { _tag: 'SendAndRun', thread: 't1', text: 'who answers?', agent: 'claude-code', model: 'claude-opus-4-1' })

    // A model no enabled account can serve is not a row at all, so no pick can land on it.
    tui.press('ctrl+o')
    assert.notInclude(tui.screen, 'claude-sonnet-4-5', 'a model nobody can run is not offered')
    assert.include(tui.screen, 'claude-opus-4-1')
    tui.press('escape')

    // A native model row moves the thread off the CLI in the same pick: no (CLI, native id) pair is ever sent.
    tui.pick('model scripted-b')
    assert.deepEqual(tui.model.choice, { agent: 'default', model: 'scripted-b' })
    tui.type('and now?')
    assert.deepEqual(sentOn(tui.press('return')), { _tag: 'SendAndRun', thread: 't1', text: 'and now?', agent: 'default', model: 'scripted-b' })

    // A→B→A: each thread keeps its own pair, and neither thread's runtime leaks into the other.
    tui.send({ _tag: 'ThreadSelect', id: 't2' })
    assert.deepEqual(tui.model.choice, { agent: null, model: null })
    tui.pick('claude-opus-4-1')
    assert.deepEqual(tui.model.choice, { agent: 'claude-code', model: 'claude-opus-4-1' })
    tui.send({ _tag: 'ThreadSelect', id: 't1' })
    assert.deepEqual(tui.model.choice, { agent: 'default', model: 'scripted-b' })
    tui.send({ _tag: 'ThreadSelect', id: 't2' })
    assert.deepEqual(tui.model.choice, { agent: 'claude-code', model: 'claude-opus-4-1' })
  })

  it('clears only the thread the defaults row was picked on', () => {
    const tui = drive(base())
    tui.pick('model scripted-a')
    tui.send({ _tag: 'ThreadSelect', id: 't2' })
    tui.pick('model scripted-b')
    tui.pick('defaults')
    assert.deepEqual(tui.model.choice, { agent: null, model: null }, 'the open thread is back on the defaults')
    tui.send({ _tag: 'ThreadSelect', id: 't1' })
    assert.deepEqual(tui.model.choice, { agent: null, model: 'scripted-a' }, 'the other thread keeps the model it was given')
  })

  it('gives the created thread the choice its command carried, not what the person picked since', () => {
    const tui = drive(base({ selected: null }))
    tui.pick('model scripted-a')
    assert.deepEqual(tui.model.choice, { agent: null, model: 'scripted-a' }, 'the draft carries the pick')
    tui.type('who answers this first message?')
    const create = createdWith(tui.press('return'))
    assert.deepEqual(create, {
      _tag: 'CreateThread',
      title: 'who answers this first message?',
      text: 'who answers this first message?',
      agent: null,
      model: 'scripted-a',
    })

    // The person moves to a thread of their own while the create is in flight, and picks something there.
    tui.send({ _tag: 'ThreadSelect', id: 't2' })
    tui.pick('model scripted-b')

    // The receipt names the thread the command returned and repeats the choice that command was built with.
    tui.send({ _tag: 'ThreadCreated', thread: thread('n1', create.title, 6), agent: create.agent, model: create.model })
    assert.deepEqual(tui.model.choice, { agent: null, model: 'scripted-a' }, 'the new thread got the draft’s pick, not the one picked meanwhile')
    tui.type('first turn')
    assert.deepEqual(sentOn(tui.press('return')), { _tag: 'SendAndRun', thread: 'n1', text: 'first turn', agent: null, model: 'scripted-a' })

    // The thread the person moved to keeps what they picked there.
    tui.send({ _tag: 'ThreadSelect', id: 't2' })
    assert.deepEqual(tui.model.choice, { agent: null, model: 'scripted-b' })
    tui.send({ _tag: 'ThreadSelect', id: 'n1' })
    assert.deepEqual(tui.model.choice, { agent: null, model: 'scripted-a' })
  })
})
