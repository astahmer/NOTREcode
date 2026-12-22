import { describe, expect, it } from '@effect/vitest'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import type { Message, Thread } from '@notrecode/threads/contracts'
import * as Terminal from 'effect/Terminal'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { Slash } from '../src/app/slash.ts'
import { darkTheme } from '../src/app/theme.ts'
import { type Frame, view } from '../src/app/view.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { Canvas } from '../src/render/screen.ts'
import { Text } from '../src/render/text.ts'
import { charInput, keyInput } from './harness.ts'

/**
 * What Enter on `/word` runs: a row the typed word names or starts is runnable, a fuzzy-only hit is not. A remote
 * connection lists a plugin screen only for the operations it exposes, so `/traces` on a server without `traces.*` is
 * an unknown command, never the `threads.access` operation its name loosely matches.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }

const tool = (operation: string, description: string, inputSchema: ToolDescriptor['inputSchema'] = {}): ToolDescriptor => ({
  operation,
  kind: 'query',
  description,
  readOnly: true,
  destructive: false,
  inputSchema,
  outputSchema: {},
})

const tools: ReadonlyArray<ToolDescriptor> = [
  tool('threads.list', 'One page of threads, most recently updated first.'),
  tool('memory.search', 'Ranked search over durable notes.'),
  tool('threads.access', 'Who may read and write a thread.', {
    type: 'object',
    properties: { thread: { type: 'string' } },
    required: ['thread'],
  }),
]

const thread: Thread = {
  id: 't1',
  title: 'Fix the flaky watcher test',
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt: 5,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
}

const message: Message = {
  id: 'm1',
  thread: 't1',
  seq: 1,
  parts: [{ _tag: 'Text', text: 'Why does the watcher test flake?' }],
  author: human,
  onBehalfOf: null,
  correlationId: 'c',
  at: 0,
}

/**
 * A remote connection that exposes no `traces.*`: its `/traces` screen is not a row (`screens/index.ts` `availableOn`),
 * which is the state the loose match ran the wrong operation from.
 */
const model = (text: string, change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'remote' }),
  connection: 'ready',
  me: 'local',
  threads: [thread],
  selected: 't1',
  messages: [message],
  tools,
  agents: [{ id: 'default', description: '', model: null, systemPrompt: '', tools: [], approvalMode: 'inherit', maxSteps: 20, isDefault: true }],
  pickers: [{ feature: 'models', rows: [{ id: 'scripted/default', label: 'model scripted/default', detail: 'scripted' }] }],
  focus: 'composer',
  composer: { text, caret: text.length },
  slash: { index: 0, dismissed: false },
  ...change,
})

const names = (drawn: Model) => Slash.rows(drawn).map(row => row.name)

/** The TUI's loop without a terminal: decoder → `step` → view, so an assertion is about the next screen. */
const drive = (start: Model) => {
  let model = start
  let frame: Frame = view(model, darkTheme)
  const commands: Array<Command> = []
  const decode = makeInputDecoder()
  const send = (msg: Msg) => {
    const next = step(model, msg, frame.hits)
    model = next.model
    commands.push(...next.commands)
    frame = view(model, darkTheme)
  }
  const feed = (inputs: ReadonlyArray<Terminal.UserInput>) => {
    for (const input of inputs) for (const event of decode(input)) send({ _tag: 'Input', event })
  }
  return {
    get model() {
      return model
    },
    get screen() {
      return Canvas.toPlainText(frame.screen)
    },
    commands,
    press: (...ids: ReadonlyArray<string>) => feed(ids.map(keyInput)),
    type: (text: string) => feed(Text.graphemes(text).map(charInput)),
  }
}

describe('Enter on a typed `/name`', () => {
  it('offers no row for a word that only fuzzy-matches an operation', () => {
    expect(names(model('/traces'))).toEqual([])
  })

  it('says the command is unknown instead of running the operation the word loosely matches', () => {
    const tui = drive(model(''))
    tui.type('/traces')
    tui.press('return')
    expect(tui.model.overlay._tag).toBe('None')
    expect(tui.commands).toEqual([])
    expect(tui.model.notice).toContain('unknown command /traces')
    expect(tui.model.notice).toContain('does not expose traces.list')
    expect(tui.model.composer.text).toBe('/traces')
  })

  it('ranks the exact name first and still lists fuzzy rows below a prefix hit', () => {
    expect(names(model('/threads.access'))[0]).toBe('threads.access')
    expect(names(model('/mo'))[0]).toBe('model')
    // `/mo` has a prefix hit, so the looser rows stay below it: the list never goes blank on a near miss.
    expect(names(model('/mo')).length).toBeGreaterThan(1)
  })

  it('still opens the exact operation a typed name matches', () => {
    const tui = drive(model(''))
    tui.type('/threads.access')
    tui.press('return')
    // A required field opens the operation's form, as before: the exact name is runnable, the loose one is not.
    expect(tui.model.overlay._tag === 'OpForm' ? tui.model.overlay.tool.operation : '').toBe('threads.access')
  })
})
