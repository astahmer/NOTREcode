import { assert, describe, it } from '@effect/vitest'
import type { Thread } from '@notrecode/threads/contracts'
import type { Schema } from 'effect'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import pluginsSpec from '@notrecode/plugin-manager/tui/plugins'
import { TuiActions, step, type Model, type Msg, TuiModel, emptyField, darkTheme, view, ScreenRegistry } from '@notrecode/cli-plugin/testing/tui'

/** The Plugins screen is plugin-manager's: registered as its first `/plugins` would load it. */
ScreenRegistry.remember(pluginsSpec)

/**
 * The terminal's action registry is data first: each action declares its name, the JSON Schema of its input and the
 * Messages it sends, so the channel that a paired agent drives is the terminal's own key path. These punt the code path
 * through `step` (the update the runtime runs) and read the frame the person would see.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread = (id: string, title: string): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt: 0,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const base = (): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  threads: [thread('t1', 'Fix the flaky watcher test'), thread('t2', 'Port the inbox to the TUI')],
})

/** A call's Messages: a refusal is the text of the assertion failure, never a silent model. */
const messagesOf = (answer: ReadonlyArray<Msg> | string): ReadonlyArray<Msg> => {
  if (typeof answer === 'string') throw new Error(`the call was refused: ${answer}`)
  return answer
}

/** What a call answers: the Messages it sends, or the text refusing it. */
const call = (name: string, input: Schema.Json, model: Model = base()): ReadonlyArray<Msg> | string => {
  const action = TuiActions.of(name)
  assert.isDefined(action, `${name} is declared`)
  if (action === undefined) return `${name} is missing`
  if (action.kind === 'read') return action.read(view(model, darkTheme))
  return action.messages(input, model)
}

/** The model the runtime would hold after the messages a call sent. */
const applied = (model: Model, answer: ReadonlyArray<Msg> | string): Model => messagesOf(answer).reduce((current, msg) => step(current, msg, []).model, model)

/** The catalog entry `plugins.configure` needs, since the form opens from the operation's own descriptors. */
const configureTool: ToolDescriptor = {
  operation: 'plugins.configure',
  kind: 'mutation',
  description: "Validate a plugin's config against its Schema and reload.",
  readOnly: false,
  destructive: false,
  inputSchema: {},
  outputSchema: {},
}

/** The Plugins screen as it reads once the history has a version: one plugin row, then that plugin's file version. */
const pluginsScreen = (index: number): Model => ({
  ...base(),
  tools: [configureTool],
  overlay: {
    _tag: 'Screen',
    id: 'plugins',
    index,
    rowKey: null,
    section: 0,
    rows: [
      { key: 'hello', label: '● hello', detail: 'hot · 1.1.0 · 1 op', section: 'enabled', data: { id: 'hello' } },
      { key: 'version:1', label: '· #1 good', detail: 'installation/hello.plugin.ts', section: 'versions', data: { to: 1 } },
    ],
    confirming: null,
    error: '',
    loading: false,
    query: emptyField,
    filtering: false,
  },
})

describe('the terminal action registry', () => {
  it('declares the actions an agent may take, one of them a read', () => {
    assert.deepEqual(
      TuiActions.describe().map(tool => tool.name),
      [
        'tui.screen.open',
        'tui.screen.close',
        'tui.screen.filter',
        'tui.thread.select',
        'tui.thread.rename',
        'tui.thread.archive',
        'tui.thread.restore',
        'tui.sidebar.archived',
        'tui.frame.read',
        'tui.composer.type',
        'tui.composer.edit',
        'tui.composer.vim',
        'tui.transcript.raw',
        'tui.interface.set',
        'tui.composer.history.previous',
        'tui.composer.history.next',
        'tui.composer.history.search',
        'tui.palette.run',
        'tui.panes.set',
      ],
    )
    const read = TuiActions.describe().filter(tool => tool.readOnly)
    assert.deepEqual(
      read.map(tool => tool.name),
      ['tui.frame.read'],
      'reading the frame changes nothing; every other action is consequential',
    )
    for (const tool of TuiActions.describe()) {
      assert.strictEqual(typeof tool.inputSchema, 'object', `${tool.name} publishes a JSON Schema for its input`)
      assert.isAbove(tool.description.length, 20, `${tool.name} says what it does, in words an agent reads`)
    }
    assert.isUndefined(TuiActions.of('tui.tools'), 'the channel’s own operations are never actions')
  })

  it('toggles raw transcript mode and chooses the next-launch interface', () => {
    const raw = applied(base(), call('tui.transcript.raw', { enabled: true }))
    assert.isTrue(raw.raw)
    assert.strictEqual(raw.notice, 'Raw output mode on: transcript text is shown for clean terminal selection.')
    assert.isFalse(applied(raw, call('tui.transcript.raw', { enabled: false }, raw)).raw)

    const repl = applied(base(), call('tui.interface.set', { mode: 'repl' }))
    assert.strictEqual(repl.interfaceMode, 'repl')
    assert.strictEqual(repl.notice, 'Saved TUI mode: Scrollback. It applies on the next launch; launch overrides still apply.')
  })

  it('toggles full-width panes on a narrow screen and opens a picked thread into its transcript', () => {
    const narrow: Model = { ...base(), width: 60, height: 20 }
    const threads = applied(narrow, call('tui.panes.set', { mode: 'toggle' }, narrow))
    assert.strictEqual(threads.focus, 'sidebar')
    assert.strictEqual(threads.panes.intent, 'threads')
    const transcript = applied(threads, call('tui.thread.select', { thread: 't2' }, threads))
    assert.strictEqual(transcript.focus, 'composer')
    assert.notStrictEqual(transcript.panes.intent, 'threads')
    const toggled = applied(threads, call('tui.panes.set', { mode: 'toggle' }, threads))
    assert.strictEqual(toggled.focus, 'composer')
    assert.include(String(call('tui.panes.set', { mode: 'drawer' }, narrow)), 'does not match')
  })

  it('opens a screen this connection offers, and refuses an id it does not', () => {
    assert.strictEqual(applied(base(), call('tui.screen.open', { screen: 'health' })).overlay._tag, 'Screen')
    const opened = applied(base(), call('tui.screen.open', { screen: 'health' }))
    assert.strictEqual(opened.overlay._tag === 'Screen' ? opened.overlay.id : '', 'health')

    const refused = call('tui.screen.open', { screen: 'nope' })
    assert.include(String(refused), 'unknown screen nope')
    assert.include(String(refused), 'health', 'the refusal names the screens in effect')
  })

  it('closes the screen it opened with the Message Escape sends, and refuses when none is open', () => {
    const opened = applied(base(), call('tui.screen.open', { screen: 'health' }))
    assert.strictEqual(opened.overlay._tag, 'Screen')
    assert.strictEqual(applied(opened, call('tui.screen.close', {}, opened)).overlay._tag, 'None')
    // A filtering screen closes too: the call sends the two presses a person's hand does, the filter first and the
    // screen next, so no caller is left behind a filter line.
    const filtering: Model = opened.overlay._tag === 'Screen' ? { ...opened, overlay: { ...opened.overlay, filtering: true } } : opened
    assert.strictEqual(applied(filtering, call('tui.screen.close', {}, filtering)).overlay._tag, 'None')
    assert.include(String(call('tui.screen.close', {}, base())), 'shows no screen', 'nothing to close is refused in words')
  })

  it('selects a thread the sidebar lists, and refuses one it does not', () => {
    assert.strictEqual(applied(base(), call('tui.thread.select', { thread: 't2' })).selected, 't2')
    assert.isNull(applied(base(), call('tui.thread.select', { thread: null })).selected)
    const refused = call('tui.thread.select', { thread: 'gone' })
    assert.include(String(refused), 'unknown thread gone')
    assert.include(String(refused), 't1', 'the refusal names the threads it could select')
  })

  it('types into the composer without sending: the draft grows and no run starts', () => {
    const once = applied(base(), call('tui.composer.type', { text: 'summarize the diff' }))
    assert.strictEqual(once.composer.text, 'summarize the diff')
    assert.strictEqual(once.focus, 'composer')
    assert.isNull(once.run, 'typing never starts a run')
    const twice = applied(once, call('tui.composer.type', { text: ' please' }, once))
    assert.strictEqual(twice.composer.text, 'summarize the diff please')
  })

  it('runs a palette row a person could pick, and refuses the ones that decide', () => {
    const toggled = applied(base(), call('tui.palette.run', { action: 'sidebar' }))
    assert.notStrictEqual(toggled.panes.intent, base().panes.intent, 'the sidebar row flips the layout as a click would')
    const opened = applied(base(), call('tui.palette.run', { action: 'screen:health' }))
    assert.strictEqual(opened.overlay._tag === 'Screen' ? opened.overlay.id : '', 'health')

    const pending: Model = { ...base(), pending: { runId: 'r1', key: 'k1', reason: 'writes a file', request: null } }
    const refused = call('tui.palette.run', { action: 'approve' }, pending)
    assert.include(String(refused), 'approve decides')
    assert.include(String(refused), 'presses it')
    assert.include(String(call('tui.palette.run', { action: 'nope' })), 'unknown palette row nope')
  })

  it('reads the frame the person sees, and refuses an input that does not match its schema', () => {
    const seen = call('tui.frame.read', {})
    assert.include(String(seen), 'local', 'the status line names the connection')
    const refused = call('tui.screen.open', { screen: 5 })
    assert.include(String(refused), 'the input does not match tui.screen.open')
  })

  it('refuses a missing input with text, never a throw', () => {
    for (const action of TuiActions.list) {
      if (action.kind === 'read') continue
      assert.isString(action.messages({}, base()), `${action.name} refuses in words the channel can answer`)
    }
  })

  it('opens the config form for the highlighted plugin, and arms a revert only on a version row', () => {
    const press = (text: string): ReadonlyArray<Msg> => [{ _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text } } }]
    const plugin = pluginsScreen(0)
    const form = applied(plugin, press('c'))
    assert.strictEqual(form.overlay._tag, 'OpForm', 'the config form is what c opens')
    assert.strictEqual(form.overlay._tag === 'OpForm' ? form.overlay.input.text : '', '{"id":"hello","config":null}', 'the row the cursor is on fills the id')
    assert.strictEqual(form.overlay._tag === 'OpForm' ? form.overlay.screen : '', 'plugins', 'esc goes back to the screen it came from')

    const version = pluginsScreen(1)
    const armed = applied(version, press('r'))
    assert.deepEqual(armed.overlay._tag === 'Screen' ? armed.overlay.confirming : null, { action: 'r', row: 'version:1' }, 'the first r only arms the revert')

    // A key the row does not offer does nothing: r on a plugin row, c on a version row.
    assert.deepEqual(applied(plugin, press('r')).overlay, plugin.overlay)
    assert.deepEqual(applied(version, press('c')).overlay, version.overlay)
  })
})
