import { assert, describe, it } from '@effect/vitest'
import type { Message, Thread } from '@notrecode/threads/contracts'
import type { Schema } from 'effect'
import { Option } from 'effect'
import * as Terminal from 'effect/Terminal'
import { step } from '../src/app/loop.ts'
import { Layout } from '../src/app/layout.ts'
import { type Command, emptyField, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { type Frame, view } from '../src/app/view.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { Canvas } from '../src/render/screen.ts'
import { Text } from '../src/render/text.ts'
import { charInput, keyInput } from './harness.ts'
import { ScreenRegistry } from '../src/app/screens/index.ts'
import pluginsSpec from '@notrecode/plugin-manager/tui/plugins'

/** The Plugins screen is plugin-manager's: registered as its first `/plugins` would load it. */
ScreenRegistry.remember(pluginsSpec)

/**
 * Moving around one thread without losing the place: the reading position is an anchor that appends and a resize leave
 * alone, End takes the newest row back, a parked approval the reader scrolled past says where it is, and a screen's
 * second press is bound to the row it was armed on. The keys go through the real decoder, `step` and the view.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }
const agent = { id: 'agent:default', kind: 'agent' as const, installation: null }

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

const message = (seq: number, author: 'human' | 'agent', text: string): Message => ({
  id: 'm' + String(seq),
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text', text }],
  author: author === 'human' ? human : agent,
  onBehalfOf: null,
  correlationId: 'c',
  at: 0,
})

const conversation = (count: number): ReadonlyArray<Message> =>
  Array.from({ length: count }, (_, index) => message(index + 1, index % 2 === 0 ? 'human' : 'agent', `line ${index + 1}`))

const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t1', 'Fix the flaky watcher test', 5), thread('t2', 'Port the inbox to the TUI', 4)],
  selected: 't1',
  messages: conversation(30),
  ...change,
})

/** A `plugins.list` row: the screen decodes it, so the reload path is the real one. */
const plugin = (id: string, status: 'enabled' | 'disabled'): Schema.Json => ({
  id,
  name: id,
  kind: 'builtin',
  status,
  version: '1.0.0',
  source: 'builtin',
  exposes: [],
  missing: [],
  diagnostics: [],
})

const pluginsScreen = (change: Partial<Extract<Model['overlay'], { _tag: 'Screen' }>> = {}): Model['overlay'] => ({
  _tag: 'Screen',
  id: 'plugins',
  index: 0,
  rowKey: null,
  section: 0,
  rows: [],
  confirming: null,
  error: '',
  loading: true,
  query: emptyField,
  filtering: false,
  ...change,
})

/** The TUI's loop without a terminal: decoder, `step` (the mouse resolved on the last frame) and the view. */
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
    send,
    press: (...ids: ReadonlyArray<string>) => feed(ids.map(keyInput)),
    type: (text: string) => feed(Text.graphemes(text).map(charInput)),
    /** An SGR mouse report (`ESC [ < b ; x ; y M`) for a 0-based cell, split as Node's keypress parser splits it. */
    click: (x: number, y: number) =>
      feed([
        { input: Option.none(), key: { name: 'undefined', ctrl: false, meta: false, shift: false } },
        ...`0;${x + 1};${y + 1}M`.split('').map(char => ({
          input: Option.some(char),
          key: { name: char.toLowerCase(), ctrl: false, meta: false, shift: char === 'M' },
        })),
      ]),
    find: (text: string) => {
      const rows = Canvas.toPlainText(frame.screen).split('\n')
      const y = rows.findIndex(row => row.includes(text))
      if (y === -1) throw new Error(`${text} is not on screen:\n${rows.join('\n')}`)
      return { x: Text.width((rows[y] ?? '').slice(0, (rows[y] ?? '').indexOf(text))), y }
    },
  }
}

describe('tui navigation', () => {
  it('fits multiline drafts inside the composer borders', () => {
    const model = TuiModel.initial({ width: 80, height: 24, channel: 'local' })
    const draft = { ...model, composer: { text: 'first\nsecond', caret: 12 } }
    assert.strictEqual(Layout.of(draft).composer.height, 4)
  })
  it('keeps the row the reader detached on while new ones arrive below', () => {
    const tui = drive(base())
    tui.press('pageup')
    assert.strictEqual(tui.model.timeline.view.mode, 'anchored', 'pageup detaches the reader from the tail')
    const rows = tui.screen.split('\n')
    const before = rows.findIndex(row => row.includes('line '))
    assert.isAtLeast(before, 0, 'the reader sees a row')
    const marker = (rows[before] ?? '').trim()

    tui.send({ _tag: 'Messages', thread: 't1', event: { _tag: 'Delta', message: message(31, 'agent', 'line 31'), cursor: 31 } })
    const after = tui.screen.split('\n').findIndex(row => row.includes(marker))
    assert.strictEqual(after, before, `${marker} stays on its row while an append lands below`)
    assert.notInclude(tui.screen, 'line 31', 'the newest row stays below the window the reader left')
  })

  it('End takes the newest row back, and the newest message is drawn', () => {
    const tui = drive(base())
    tui.press('pageup')
    tui.press('shift+tab')
    tui.press('end')
    assert.strictEqual(tui.model.timeline.view.mode, 'tail')
    assert.include(tui.screen, 'line 30')
  })

  it('a resize with the sidebar hidden hands the keys to the pane that is drawn', () => {
    const tui = drive(base({ width: 140, focus: 'sidebar' }))
    assert.isNotNull(Layout.of(tui.model).sidebar, '140 columns draw the threads list')
    tui.send({ _tag: 'Resized', width: 60, height: 20 })
    assert.strictEqual(tui.model.focus, 'composer', 'the hidden sidebar cannot hold the keys')
    assert.isNull(Layout.of(tui.model).sidebar)
    tui.type('half a thought')
    assert.strictEqual(tui.model.composer.text, 'half a thought', 'the next widget takes the input')
    tui.send({ _tag: 'Resized', width: 140, height: 40 })
    assert.strictEqual(tui.model.composer.text, 'half a thought', 'growing back keeps the draft and the focus')
  })

  it('Ctrl+B widens the transcript, then the threads list, and puts the split back', () => {
    const wide = drive(base({ width: 140 }))
    wide.press('ctrl+b')
    assert.isNull(Layout.of(wide.model).sidebar, 'the thread takes the width')
    assert.strictEqual(Layout.of(wide.model).timeline.width, 140)
    wide.press('ctrl+b')
    assert.isNotNull(Layout.of(wide.model).sidebar, 'the split is back')

    const list = drive(base({ width: 140, focus: 'sidebar' }))
    list.press('ctrl+b')
    assert.strictEqual(Layout.of(list.model).sidebar?.width, 140, 'the list takes the width')
    assert.strictEqual(list.model.focus, 'sidebar')
    list.press('ctrl+b')
    assert.isNotNull(Layout.of(list.model).sidebar, 'and the split comes back')
    assert.notStrictEqual(Layout.of(list.model).sidebar?.width, 140)
  })

  it('a parked approval the reader scrolled past says where it is, and its chip goes there', () => {
    const tui = drive(
      base({
        run: { runId: 'r1', state: 'waitingApproval', step: 2 },
        pending: { runId: 'r1', key: 'k', reason: 'fs.edit changes the workspace and the approval mode is ask.', request: null },
      }),
    )
    tui.press('pageup', 'pageup')
    assert.include(tui.screen, '⏸ permission · end latest', 'the chip says where the card went')
    assert.notInclude(tui.screen, 'Permission needed', 'the card itself is below the window')
    const chip = tui.find('⏸ permission · end latest')
    tui.click(chip.x + 4, chip.y)
    assert.include(tui.screen, 'Permission needed', 'the chip takes the reader to the card')
    assert.strictEqual(tui.model.focus, 'card')
  })

  it('Help scrolls at 60×20, holds its own navigation, and leaves the draft alone', () => {
    const tui = drive(base({ width: 60, height: 20 }))
    tui.press('f1')
    assert.strictEqual(tui.model.overlay._tag, 'Help')
    tui.press('down', 'down', 'down', 'down', 'down')
    const overlay = tui.model.overlay
    assert.strictEqual(overlay._tag, 'Help', 'scrolling the page never closes it')
    assert.strictEqual(overlay._tag === 'Help' ? overlay.scroll : -1, 5)
    tui.type('x')
    // Any other key closes the page, as it always has here: what matters is that the character never reaches the draft.
    assert.strictEqual(tui.model.overlay._tag, 'None', 'a character closes the page')
    assert.strictEqual(tui.model.composer.text, '', 'and never reaches the draft')
    tui.press('f1')
    assert.strictEqual(tui.model.overlay._tag, 'Help', 'the same key opens it again')
    tui.press('tab')
    assert.strictEqual(tui.model.overlay._tag === 'Help' ? tui.model.overlay.page : 'none', 'context', 'Tab is the next page here')
    tui.press('escape')
    assert.strictEqual(tui.model.overlay._tag, 'None', 'Esc closes the page')
  })

  it('Esc unwinds one layer at a time, and the threads list stays usable', () => {
    const tui = drive(base({ width: 140, focus: 'sidebar' }))
    tui.press('ctrl+p')
    assert.strictEqual(tui.model.overlay._tag, 'Palette')
    tui.press('escape')
    assert.strictEqual(tui.model.overlay._tag, 'None', 'Esc closes the palette')
    assert.strictEqual(tui.model.focus, 'sidebar', 'and leaves the focus where it was')
    tui.press('down')
    assert.strictEqual(tui.model.sidebar.index, 1, 'the list still moves')
    tui.press('return')
    assert.strictEqual(tui.model.selected, 't2', 'and still opens a thread')
  })

  it('a screen says whether it is loading, empty or failed', () => {
    const loading = drive(base({ overlay: pluginsScreen() }))
    assert.include(loading.screen, 'loading', 'a screen still reading says it is loading')
    assert.notInclude(loading.screen, 'nothing matches')

    const empty = drive(base({ overlay: pluginsScreen({ loading: false }) }))
    assert.include(empty.screen, 'nothing yet', 'a screen with no rows says it has none')
    assert.notInclude(empty.screen, 'loading')

    const failed = drive(base({ overlay: pluginsScreen({ loading: false, error: 'plugins.list is not exposed' }) }))
    assert.include(failed.screen, 'plugins.list is not exposed', 'a failed load keeps its reason on screen')
  })

  it('arms the row it was pressed on, and runs that row after the list reorders', () => {
    const rows = [
      { key: 'a', label: '● a', detail: '', data: { id: 'a' } },
      { key: 'b', label: '● b', detail: '', data: { id: 'b' } },
    ]
    const tui = drive(base({ overlay: pluginsScreen({ loading: false, rows, rowKey: 'a' }) }))
    tui.type('x')
    const armed = tui.model.overlay
    assert.strictEqual(armed._tag === 'Screen' ? armed.confirming?.row : null, 'a', 'the press arms the row, not the index')
    assert.include(tui.screen, 'any other key cancels', 'the footer says how to cancel it')

    // The list comes back reordered: the selection and the armed action follow the key they were on.
    tui.send({ _tag: 'ScreenLoaded', at: 0, id: 'plugins', query: '', output: [plugin('b', 'disabled'), plugin('a', 'disabled')] })
    const reloaded = tui.model.overlay
    assert.strictEqual(reloaded._tag === 'Screen' ? reloaded.rows[reloaded.index]?.key : null, 'a', 'the selection follows its row')
    assert.strictEqual(reloaded._tag === 'Screen' ? reloaded.confirming?.row : null, 'a', 'the armed action still names that row')
    tui.type('x')
    const [ran] = tui.commands
    assert.strictEqual(ran?._tag, 'ScreenAction', 'the second press runs the action')
    assert.deepStrictEqual(ran?._tag === 'ScreenAction' ? [ran.id, ran.operation, ran.input, ran.after] : [], [
      'plugins',
      'plugins.disable',
      { id: 'a' },
      'reload',
    ])
  })

  it('a disable that leaves something running says so: the follow-up and its command show after the reload', () => {
    const rows = [{ key: 'processes', label: '● processes', detail: '', data: { id: 'processes' } }]
    const tui = drive(base({ overlay: pluginsScreen({ loading: false, rows, rowKey: 'processes' }) }))
    tui.type('x')
    tui.type('x')
    const [ran] = tui.commands
    const format = ran?._tag === 'ScreenAction' ? ran.format : undefined
    assert.isDefined(format, 'the disable key formats its answer')
    const answered = {
      id: 'processes',
      files: [],
      generation: { generation: 2, added: [], removed: ['processes'], changed: [] },
      followUps: [{ plugin: 'processes', message: '1 process keeps running', next: 'notre processes shutdown --yes' }],
    }
    tui.send({ _tag: 'ScreenActionDone', id: 'plugins', operation: 'plugins.disable', text: format?.(answered) ?? '', isError: false, after: 'reload' })
    assert.include(tui.model.notice, '1 process keeps running', 'the follow-up is on screen after the reload')
    assert.include(tui.model.notice, 'notre processes shutdown --yes', 'with the command that acts on it')
    assert.strictEqual(format?.({ ...answered, followUps: [] }), '', 'a disable with nothing left behind says nothing')
  })

  it('cancels an armed action on any other key, and on a row that went away', () => {
    const rows = [
      { key: 'a', label: '● a', detail: '', data: { id: 'a' } },
      { key: 'b', label: '● b', detail: '', data: { id: 'b' } },
    ]
    const tui = drive(base({ overlay: pluginsScreen({ loading: false, rows, rowKey: 'a' }) }))
    tui.type('x')
    tui.type('z')
    assert.isNull(tui.model.overlay._tag === 'Screen' ? tui.model.overlay.confirming : 'not-a-screen', 'another key cancels it')
    tui.type('x')
    assert.isNotNull(tui.model.overlay._tag === 'Screen' ? tui.model.overlay.confirming : null, 'and the next press arms again')
    // The row the action was armed on is gone after a reload: the press cannot run it.
    tui.send({ _tag: 'ScreenLoaded', at: 0, id: 'plugins', query: '', output: [plugin('b', 'disabled')] })
    const after = tui.model.overlay
    assert.isNull(after._tag === 'Screen' ? after.confirming : 'not-a-screen', 'a reload clears an action whose row left')
    assert.notInclude(
      tui.commands.map(command => command._tag),
      'ScreenAction',
      'nothing ran while the row was missing',
    )
  })

  it('keeps the keys of what the user is doing when the contextual chips do not fit', () => {
    const busy = base({
      width: 80,
      statusItems: [
        { id: 'budgets.thread', text: 'budget 42%', tone: null },
        { id: 'agent-loop.context', text: 'ctx 88% · cache 12%', tone: null },
        { id: 'goals.goal', text: 'goal 3/12 active', tone: null },
      ],
      context: { through: 30, mode: 'plan' },
      pending: { runId: 'r1', key: 'k', reason: 'fs.edit changes the workspace and the approval mode is ask.', request: null },
      focus: 'card',
    })
    const tui = drive(busy)
    const status = tui.screen.split('\n').at(-1) ?? ''
    assert.include(status, 'a approve', 'the card keeps its keys on the status line')
    assert.include(status, 'r reject')
  })
})
