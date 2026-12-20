import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { localConnection } from '@notrecode/sdk'
import { type Thread, threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { TuiActions } from '../src/app/actions.ts'
import { runCommand } from '../src/app/commands.ts'
import { KeyHelp } from '../src/app/key-help.ts'
import { Layout } from '../src/app/layout.ts'
import { Lists } from '../src/app/lists.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { type Frame, view } from '../src/app/view.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { Canvas } from '../src/render/screen.ts'
import { Text } from '../src/render/text.ts'
import { charInput, keyInput, scratchHome } from './harness.ts'

/**
 * A thread row's own actions: rename, archive and restore act on the row under the cursor, so the operation input
 * carries that row's id — never the thread open in the transcript. Archived rows are reachable at all: the sidebar's
 * filter reads them with `threads.list { includeArchived: true }`, and restore is one key there. The keys go through the
 * real decoder, `step` and the view; the typed commands are the same Messages a key sends.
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

const tool = (operation: string, description: string, inputSchema: ToolDescriptor['inputSchema'], render?: RenderSpec): ToolDescriptor => {
  const descriptor: ToolDescriptor = { operation, kind: 'mutation', description, readOnly: false, destructive: false, inputSchema, outputSchema: {} }
  return render === undefined ? descriptor : { ...descriptor, render }
}

const threadField = { type: 'object', properties: { thread: { type: 'string' } }, required: ['thread'] }

const tools: ReadonlyArray<ToolDescriptor> = [
  tool(
    'threads.rename',
    'Rename a thread. Runs only when the user asked.',
    { type: 'object', properties: { thread: { type: 'string' }, title: { type: 'string' } }, required: ['thread', 'title'] },
    text(['{id}\t{title}']),
  ),
  tool('threads.archive', 'Archive a thread. Runs only when the user asked.', threadField, text(['archived {id}'])),
  tool('threads.unarchive', 'Restore an archived thread. Runs only when the user asked.', threadField, text(['unarchived {id}'])),
]

/** Two live rows and one archived: the sidebar cursor starts on `t2`, while the transcript holds `t1`. */
const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 140, height: 30, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t1', 'Fix the flaky watcher test', 5), thread('t2', 'Port the inbox to the TUI', 4)],
  archivedThreads: [thread('a1', 'Old spike', 1, 9)],
  selected: 't1',
  focus: 'sidebar',
  sidebar: { index: 1, searching: false, query: { text: '', caret: 0 }, hits: [], archived: false, purging: null },
  tools,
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
    get frame() {
      return frame
    },
    get screen() {
      return Canvas.toPlainText(frame.screen)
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

/** What a thread command takes, decoded: the assertion is about the operation's own input, never a cast of its text. */
const ThreadOperationInput = Schema.Struct({ thread: Schema.String, title: Schema.optionalKey(Schema.String) })
const decodeInput = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadOperationInput))

/** The one Invoke a key or a command asked for, decoded. */
const invoked = (commands: ReadonlyArray<Command>, operation: string): typeof ThreadOperationInput.Type => {
  const call = commands.find(command => command._tag === 'Invoke' && command.operation === operation)
  assert.isDefined(call, `no ${operation} was invoked; the commands were ${commands.map(command => command._tag).join(', ')}`)
  if (call === undefined || call._tag !== 'Invoke') throw new Error(`${operation} never ran`)
  return decodeInput(call.input)
}

/** The Messages a typed command sends, or the text refusing it. */
const messagesOf = (name: string, input: Schema.Json, model: Model): ReadonlyArray<Msg> | string => {
  const action = TuiActions.of(name)
  assert.isDefined(action, `${name} is declared`)
  if (action === undefined || action.kind !== 'dispatch') return `${name} is missing`
  return action.messages(input, model)
}

const assertMessages = (answer: ReadonlyArray<Msg> | string): ReadonlyArray<Msg> => {
  assert.isArray(answer, `the call was refused: ${String(answer)}`)
  return Array.isArray(answer) ? answer : []
}

/** The model the runtime would hold after the messages a typed command sent, with the commands they asked for. */
const applied = (model: Model, answer: ReadonlyArray<Msg> | string) => {
  let current = model
  const commands: Array<Command> = []
  for (const msg of assertMessages(answer)) {
    const next = step(current, msg, [])
    current = next.model
    commands.push(...next.commands)
  }
  return { model: current, commands }
}

describe('a sidebar row’s thread commands', () => {
  it('renames the row under the cursor, seeding its id rather than the open thread', () => {
    const tui = drive(base())
    assert.isNotNull(Layout.of(tui.model).sidebar, 'the sidebar is drawn at this width')
    tui.type('r')
    const overlay = tui.model.overlay
    assert.strictEqual(overlay._tag, 'OpForm', 'rename asks for the new title in a form')
    if (overlay._tag !== 'OpForm') return
    assert.strictEqual(overlay.tool.operation, 'threads.rename')
    assert.deepEqual(decodeInput(overlay.input.text), { thread: 't2', title: '' })
    assert.strictEqual(overlay.input.text.slice(overlay.input.caret - 1, overlay.input.caret + 1), '""', 'the caret sits in the title')

    const typed = drive(tui.model)
    typed.type('Port the inbox')
    const renamed = typed.model.overlay
    assert.strictEqual(renamed._tag, 'OpForm')
    if (renamed._tag !== 'OpForm') return
    typed.press('return')
    assert.deepEqual(invoked(typed.commands, 'threads.rename'), { thread: 't2', title: 'Port the inbox' })
  })

  it('archives the row under the cursor, not the thread in the transcript', () => {
    const tui = drive(base())
    tui.type('a')
    assert.deepEqual(invoked(tui.commands, 'threads.archive'), { thread: 't2' })
    assert.strictEqual(tui.model.selected, 't1', 'archiving a row never switches the transcript')
  })

  it('restores an archived row, and refuses a live one with the way out', () => {
    const live = drive(base())
    live.type('u')
    assert.include(live.model.notice, 'not archived')

    const archived = drive(base({ sidebar: { index: 0, searching: false, query: { text: '', caret: 0 }, hits: [], archived: true, purging: null } }))
    assert.deepEqual(
      Lists.sidebarThreads(archived.model).map(row => row.id),
      ['a1'],
      'the filter lists the archived row',
    )
    archived.type('u')
    assert.deepEqual(invoked(archived.commands, 'threads.unarchive'), { thread: 'a1' })
  })

  it('reads the archived rows with threads.list { includeArchived: true } when the filter asks for them', () => {
    const tui = drive(base())
    tui.type('v')
    assert.isTrue(tui.model.sidebar.archived, 'the filter is on')
    const read = tui.commands.find(command => command._tag === 'LoadThreads')
    assert.isDefined(read, 'the filter reads the archive; the commands were ' + tui.commands.map(command => command._tag).join(', '))

    tui.send({ _tag: 'ThreadsListed', threads: [...tui.model.threads, thread('a1', 'Old spike', 1, 9)] })
    assert.deepEqual(
      Lists.sidebarThreads(tui.model).map(row => row.id),
      ['a1'],
    )
    assert.include(tui.screen, 'archived 1', 'the panel says which rows these are')

    tui.type('v')
    assert.isFalse(tui.model.sidebar.archived)
    assert.deepEqual(
      Lists.sidebarThreads(tui.model).map(row => row.id),
      ['t1', 't2'],
      'the live rows come back',
    )
  })

  it('turns the archived filter on as a typed command, so a restore follows without a key press', () => {
    // A terminal nobody pressed `v` in: the archive was never read, so the only row restore could name is not there.
    const fresh = base({
      archivedThreads: [],
      sidebar: { index: 0, searching: false, query: { text: '', caret: 0 }, hits: [], archived: false, purging: null },
    })
    assert.include(String(messagesOf('tui.thread.restore', { thread: 'a1' }, fresh)), 'unknown thread a1')
    assert.isTrue(
      Lists.palette(fresh, '').some(row => row.key === 'archived'),
      'the palette row a person picks and the command an agent calls are the same action',
    )

    const toggled = applied(fresh, messagesOf('tui.sidebar.archived', { on: true }, fresh))
    assert.isTrue(toggled.model.sidebar.archived, 'the filter is on, exactly as `v` leaves it')
    assert.isDefined(
      toggled.commands.find(command => command._tag === 'LoadThreads'),
      'the filter reads the archive; the commands were ' + toggled.commands.map(command => command._tag).join(', '),
    )

    const listed = applied(toggled.model, [{ _tag: 'ThreadsListed', threads: [thread('a1', 'Old spike', 1, 9)] }])
    assert.deepEqual(
      Lists.sidebarThreads(listed.model).map(row => row.id),
      ['a1'],
      'the archived row is what the sidebar draws',
    )
    const restored = applied(listed.model, messagesOf('tui.thread.restore', { thread: 'a1' }, listed.model))
    assert.deepEqual(invoked(restored.commands, 'threads.unarchive'), { thread: 'a1' })

    // The command says which filter to show, so asking for the one already drawn changes nothing and reads nothing.
    assert.deepEqual(assertMessages(messagesOf('tui.sidebar.archived', { on: true }, listed.model)), [])
    const live = applied(listed.model, messagesOf('tui.sidebar.archived', { on: false }, listed.model))
    assert.isFalse(live.model.sidebar.archived)
    assert.deepEqual(
      Lists.sidebarThreads(live.model).map(row => row.id),
      ['t1', 't2'],
      'the live rows come back',
    )
  })

  it('sends the same operations from the typed commands a paired agent calls', () => {
    const model = base()
    const renamed = applied(model, messagesOf('tui.thread.rename', { thread: 't2' }, model))
    const overlay = renamed.model.overlay
    assert.strictEqual(overlay._tag === 'OpForm' ? overlay.tool.operation : '', 'threads.rename')
    assert.strictEqual(overlay._tag === 'OpForm' ? decodeInput(overlay.input.text).thread : '', 't2')

    assert.deepEqual(invoked(applied(model, messagesOf('tui.thread.archive', { thread: 't2' }, model)).commands, 'threads.archive'), {
      thread: 't2',
    })
    assert.deepEqual(invoked(applied(model, messagesOf('tui.thread.restore', { thread: 'a1' }, model)).commands, 'threads.unarchive'), {
      thread: 'a1',
    })
    const refused = messagesOf('tui.thread.archive', { thread: 'gone' }, model)
    assert.include(String(refused), 'unknown thread gone', 'a thread the sidebar does not list is never invented')
  })

  it('names the row keys in the footer, and swaps them with the filter', () => {
    const browsing = base({ focus: 'sidebar' })
    const hints = KeyHelp.footer(browsing, 140).map(entry => `${entry.keys} ${entry.verb}`)
    for (const expected of ['r rename', 'a archive', 'v archived']) assert.include(hints, expected)
    const archived = base({ focus: 'sidebar', sidebar: { ...browsing.sidebar, archived: true } })
    const swapped = KeyHelp.footer(archived, 140).map(entry => `${entry.keys} ${entry.verb}`)
    for (const expected of ['u restore', 'v live']) assert.include(swapped, expected)
    assert.notInclude(swapped, 'a archive')
  })

  it('names the operation when the connection does not expose it', () => {
    const tui = drive(base({ tools: [] }))
    tui.type('r')
    assert.include(tui.model.notice, 'threads.rename is not exposed')
    assert.strictEqual(tui.model.overlay._tag, 'None')
  })
})

/**
 * The archived rows a real installation holds: `threads.list` orders by `updatedAt` descending, so a row archived long
 * ago sinks below every newer live thread. One page of everything is therefore not the archive; the filter's read walks
 * on until it has the archived rows, which is what `v` draws and restore acts on.
 */
describe('the archived filter against a full page of newer threads', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'lists an archived row that a page of 200 newer live threads pushed off the first read',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = localConnection({ home, project: null, capabilities: ['models', 'agent-loop'] })
          yield* Effect.addFinalizer(() => connection.close)
          const old = yield* connection.invoke(threadsCreate, { title: 'Old spike' })
          yield* connection.invoke(threadsArchive, { thread: old.id })
          // 200 updates after the archive, a second apart on the test clock: `threads.list` orders by `updatedAt`
          // descending, so the archived row is exactly the one row a page of 200 cannot hold.
          for (let index = 0; index < 200; index++) {
            yield* TestClock.adjust('1 second')
            yield* connection.invoke(threadsCreate, { title: `Live thread ${index}` })
          }

          const listed: Array<Msg> = []
          yield* runCommand(connection, { _tag: 'LoadThreads' }, msg => Effect.sync(() => void listed.push(msg)))
          const emitted = listed.flatMap(msg => (msg._tag === 'ThreadsListed' ? msg.threads : []))

          const browsing = base({ sidebar: { index: 0, searching: false, query: { text: '', caret: 0 }, hits: [], archived: true, purging: null } })
          const shown = applied(browsing, listed)
          assert.deepStrictEqual(
            Lists.sidebarThreads(shown.model).map(row => row.id),
            [old.id],
            'v lists the archived thread; the read emitted ' + emitted.length + ' rows',
          )
          assert.include(Canvas.toPlainText(view(shown.model, darkTheme).screen), 'archived 1', 'the panel says which rows these are')
        }).pipe(Effect.scoped),
      // Creates 201 threads through a real local kernel: ~3 s here, more on a loaded worker.
      30_000,
    )
  })
})
