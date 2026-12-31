import { assert, describe, it } from '@effect/vitest'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { type Thread } from '@notrecode/threads/contracts'
import { Schema } from 'effect'
import { KeyHelp } from '../src/app/key-help.ts'
import { Lists } from '../src/app/lists.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { type Frame, view } from '../src/app/view.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { Text } from '../src/render/text.ts'
import { charInput, keyInput } from './harness.ts'

/**
 * Purging an archived row from the sidebar: `P` asks, a second `P` deletes for good. Purging takes a thread and its
 * messages, search entries and lineage with it and cannot be undone, so it is two presses by a person — never a typed
 * command an agent can call — and any other key keeps the row.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread = (id: string, title: string, updatedAt: number, archivedAt: number | null = null): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt,
  archivedAt,
  forkedFrom: null,
  importedFrom: null,
})

const text = (lines: ReadonlyArray<string>): RenderSpec => ({ _tag: 'Text', lines })

const purgeTool: ToolDescriptor = {
  operation: 'threads.delete',
  kind: 'mutation',
  description: 'Delete archived threads for good. Runs only when the user asked.',
  readOnly: false,
  destructive: true,
  inputSchema: {
    type: 'object',
    properties: { threads: { type: 'array', items: { type: 'string' } }, confirm: { type: 'boolean' } },
    required: ['threads', 'confirm'],
  },
  outputSchema: {},
  render: text(['purged {purged}']),
}

/** One archived row, and the filter that lists it: the sidebar starts on that row. */
const archived = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 140, height: 30, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t2', 'Port the inbox to the TUI', 4)],
  archivedThreads: [thread('t1', 'Old spike', 1, 9)],
  selected: 't2',
  focus: 'sidebar',
  sidebar: { index: 0, searching: false, query: { text: '', caret: 0 }, hits: [], archived: true, purging: null },
  tools: [purgeTool],
  ...change,
})

/** The TUI's loop without a terminal: decoder, `step` and the view, with every command it asked for. */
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
  return {
    get model() {
      return model
    },
    commands,
    send,
    press: (...ids: ReadonlyArray<string>) => {
      for (const id of ids) for (const event of decode(keyInput(id))) send({ _tag: 'Input', event })
    },
    type: (typed: string) => {
      for (const char of Text.graphemes(typed)) for (const event of decode(charInput(char))) send({ _tag: 'Input', event })
    },
  }
}

/** `threads.delete`'s own input, decoded: the assertion is about the operation's input, never a cast of its text. */
const PurgeInput = Schema.Struct({ threads: Schema.Array(Schema.String), confirm: Schema.Literal(true) })
const decodeInput = Schema.decodeUnknownSync(Schema.fromJsonString(PurgeInput))

const invokes = (commands: ReadonlyArray<Command>) => commands.filter(command => command._tag === 'Invoke')

describe('purging an archived row from the sidebar', () => {
  it('asks on the first P and deletes the row on the second', () => {
    const tui = drive(archived())
    assert.deepEqual(
      Lists.sidebarThreads(tui.model).map(row => row.id),
      ['t1'],
      'the archived row is what the sidebar draws',
    )

    tui.type('P')
    assert.deepEqual(invokes(tui.commands), [], 'the first P only asks')
    assert.strictEqual(tui.model.sidebar.purging, 't1', 'the arm names the row it asked about')
    assert.include(tui.model.notice, 'press P again')
    assert.include(tui.model.notice, 'Old spike', 'the notice names the row it would delete')

    tui.type('P')
    const calls = invokes(tui.commands)
    assert.lengthOf(calls, 1)
    const call = calls[0]
    assert.strictEqual(call?._tag === 'Invoke' ? call.operation : '', 'threads.delete')
    assert.deepEqual(call === undefined || call._tag !== 'Invoke' ? null : decodeInput(call.input), { threads: ['t1'], confirm: true })
    assert.isNull(tui.model.sidebar.purging, 'the arm is spent')
  })

  it('keeps the row when another key arrives between the two presses', () => {
    const tui = drive(archived())
    tui.type('P')
    assert.strictEqual(tui.model.sidebar.purging, 't1')
    tui.type('j')
    assert.isNull(tui.model.sidebar.purging, 'moving the cursor disarms the ask')
    tui.type('P')
    assert.deepEqual(invokes(tui.commands), [], 'the second P asks again instead of deleting')
    assert.include(tui.model.notice, 'press P again')
  })

  it('names the title of an untitled row by its id, so the ask says what goes', () => {
    const tui = drive(archived({ archivedThreads: [thread('t1', '', 1, 9)] }))
    tui.type('P')
    assert.include(tui.model.notice, 'press P again to delete t1 for good')
  })

  it('refuses a live row, with the key that makes it purgeable', () => {
    const tui = drive(archived({ sidebar: { index: 0, searching: false, query: { text: '', caret: 0 }, hits: [], archived: false, purging: null } }))
    tui.type('P')
    assert.deepEqual(invokes(tui.commands), [])
    assert.include(tui.model.notice, 'only an archived thread')
    assert.isNull(tui.model.sidebar.purging)
  })

  it('keeps P for the query while the search is open', () => {
    const tui = drive(archived())
    tui.type('/')
    assert.isTrue(tui.model.sidebar.searching, 'slash opens the search')
    tui.type('P')
    assert.strictEqual(tui.model.sidebar.query.text, 'P', 'the letter goes to the query, not to a purge')
    assert.deepEqual(invokes(tui.commands), [])
    assert.isNull(tui.model.sidebar.purging)
  })

  it('names the operation when the connection does not expose it', () => {
    const tui = drive(archived({ tools: [] }))
    tui.type('P')
    tui.type('P')
    assert.deepEqual(invokes(tui.commands), [])
    assert.include(tui.model.notice, 'threads.delete is not exposed')
    assert.isNull(tui.model.sidebar.purging, 'a refused delete still disarms')
  })

  it('names P in the footer only where an archived row is under the cursor', () => {
    const hints = KeyHelp.footer(archived(), 140).map(entry => `${entry.keys} ${entry.verb}`)
    assert.include(hints, 'P delete')
    const live = archived({ sidebar: { index: 0, searching: false, query: { text: '', caret: 0 }, hits: [], archived: false, purging: null } })
    assert.notInclude(
      KeyHelp.footer(live, 140).map(entry => `${entry.keys} ${entry.verb}`),
      'P delete',
      'a live row cannot be purged',
    )
  })
})
