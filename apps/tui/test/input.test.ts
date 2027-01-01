import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { localConnection } from '@notrecode/sdk'
import type { Message, Thread } from '@notrecode/threads/contracts'
import { installationHomeOf, readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import { Effect, Exit, Fiber, Option, Path } from 'effect'
import * as Terminal from 'effect/Terminal'
import { mouseEnabled, parseArguments } from '../src/arguments.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { type Frame, view } from '../src/app/view.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { Canvas } from '../src/render/screen.ts'
import { Text } from '../src/render/text.ts'
import { runTui } from '../src/runtime.ts'
import { charInput, keyInput, makeTestTerminal, scratchHome } from './harness.ts'

/**
 * Keys and mouse reports go in as Node's keypress parser delivers them (a lone Esc with meta set, an SGR report split
 * into characters), through the TUI's decoder, `step` (the runtime's own mouse resolution against the last frame) and
 * the view, so every assertion is about the screen the user would see.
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
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text', text }],
  author: author === 'human' ? human : agent,
  onBehalfOf: null,
  correlationId: 'c',
  at: 0,
})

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
  tool('threads.tree', "This thread's branches as one tree.", { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] }),
  tool('runtime.info', 'Runtime, generation and plugins.'),
  tool('memory.search', 'Ranked search over durable notes.', { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }),
  tool('team.feed', 'The threads of every teammate this installation may see.'),
]

/** The `/tree`, `/status` and `/doctor` rows as threads, runtime and doctor declare them (`ComposerCommand`). */
const composerCommands = ComposerCommands.read([
  {
    _tag: 'ComposerCommand',
    plugin: 'threads',
    id: 'threads.tree',
    slash: 'tree',
    title: 'Branches',
    section: 'thread',
    run: { _tag: 'Operation', operation: 'threads.tree', input: { threadId: '{threadId}' } },
    needsThread: true,
  },
  {
    _tag: 'ComposerCommand',
    plugin: 'runtime',
    id: 'runtime.status',
    slash: 'status',
    title: 'Status',
    section: 'commands',
    run: { _tag: 'Operation', operation: 'runtime.info', input: {} },
  },
  {
    _tag: 'ComposerCommand',
    plugin: 'doctor',
    id: 'doctor.run',
    slash: 'doctor',
    title: 'Doctor',
    section: 'commands',
    run: { _tag: 'Operation', operation: 'installation.doctor', input: {} },
  },
])

/** The `Invoke` commands a drive emitted for one operation, without the contributed row they came from. */
const invokesOf = (commands: ReadonlyArray<Command>, operation: string) =>
  commands.flatMap(command => (command._tag === 'Invoke' && command.operation === operation ? [{ input: command.input, render: command.render }] : []))

const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  composerCommands,
  threads: [thread('t1', 'Fix the flaky watcher test', 5), thread('t2', 'Port the inbox to the TUI', 4)],
  selected: 't1',
  messages: [message(1, 'human', 'Why does the watcher test flake?'), message(2, 'agent', 'It races its first event with the ready line.')],
  tools,
  agents: [{ id: 'default', description: '', model: null, systemPrompt: '', tools: [], approvalMode: 'inherit', maxSteps: 20, isDefault: true }],
  pickers: [{ feature: 'models', rows: [{ id: 'scripted/default', label: 'model scripted/default', detail: 'scripted' }] }],
  ...change,
})

/** The TUI's loop without a terminal: decoder → `step` (mouse resolved on the last frame) → view, one input at a time. */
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
    mouse: (code: number, x: number, y: number) =>
      feed([
        { input: Option.none(), key: { name: 'undefined', ctrl: false, meta: false, shift: false } },
        ...`${code};${x + 1};${y + 1}M`.split('').map(char => ({
          input: Option.some(char),
          key: { name: char.toLowerCase(), ctrl: false, meta: false, shift: char === 'M' },
        })),
      ]),
    /** The cell where `text` is drawn on the current screen. */
    find: (text: string) => {
      const rows = Canvas.toPlainText(frame.screen).split('\n')
      const y = rows.findIndex(row => row.includes(text))
      if (y === -1) throw new Error(`${text} is not on screen:\n${rows.join('\n')}`)
      return { x: Text.width((rows[y] ?? '').slice(0, (rows[y] ?? '').indexOf(text))), y }
    },
  }
}

const snapshot = (name: string, screen: string) => expect(screen).toMatchFileSnapshot(`./__screens__/${name}-80x24.txt`)

describe('escape closes what is on top', () => {
  const opened: ReadonlyArray<readonly [string, (tui: ReturnType<typeof drive>) => void, Model['overlay']['_tag'] | 'Slash' | 'Search']> = [
    ['the palette (ctrl+p)', tui => tui.press('ctrl+p'), 'Palette'],
    ['the agent and model picker (ctrl+o)', tui => tui.press('ctrl+o'), 'Picker'],
    ['the keys (f1)', tui => tui.press('f1'), 'Help'],
    ['an operation form', tui => (tui.press('ctrl+p'), tui.type('memory.search'), tui.press('return')), 'OpForm'],
    ['an operation result', tui => tui.send({ _tag: 'Invoked', operation: 'threads.list', text: 'nothing', isError: false, screen: '', at: null }), 'OpResult'],
    ['the slash list', tui => tui.type('/'), 'Slash'],
    ['the sidebar search (ctrl+f)', tui => (tui.press('ctrl+f'), tui.type('inb')), 'Search'],
  ]
  for (const [name, open, tag] of opened)
    it(name, () => {
      const tui = drive(base())
      const before = tui.screen
      open(tui)
      const shown = tag === 'Slash' ? tui.screen.includes('commands') : tag === 'Search' ? tui.model.sidebar.searching : tui.model.overlay._tag === tag
      assert.isTrue(shown, `${name} opened:\n${tui.screen}`)
      tui.press('escape')
      assert.strictEqual(tui.model.overlay._tag, 'None')
      assert.isFalse(tui.model.sidebar.searching)
      if (tag !== 'Slash' && tag !== 'Search') assert.strictEqual(tui.screen, before, 'the screen is back to what it was')
      else assert.notInclude(tui.screen, '─ commands')
    })

  it('in the composer with nothing open, Esc keeps the draft and the thread', () => {
    const tui = drive(base())
    tui.type('half a thought')
    const before = tui.screen
    tui.press('escape', 'escape')
    assert.strictEqual(tui.model.composer.text, 'half a thought')
    assert.strictEqual(tui.model.selected, 't1')
    assert.strictEqual(tui.screen, before)
  })

  it('a palette over a picker: one Esc closes the palette only', () => {
    const tui = drive(base())
    tui.press('ctrl+p')
    tui.type('agent or model')
    tui.press('return')
    assert.strictEqual(tui.model.overlay._tag, 'Picker')
    tui.press('escape')
    assert.strictEqual(tui.model.overlay._tag, 'None')
  })
})

describe('slash commands in the composer', () => {
  it('`/` lists the REPL commands and exposed operations; typing filters; esc hides the list and keeps the text', async () => {
    const tui = drive(base())
    tui.type('/')
    await snapshot('slash', tui.screen)
    for (const row of ['/new', '/model', '/agent']) assert.include(tui.screen, row)
    const firstRows: ReadonlyArray<readonly [typed: string, row: string]> = [
      ['tr', '/tree'],
      ['st', '/status'],
      ['threads.l', '/threads.list'],
    ]
    for (const [typed, row] of firstRows) {
      tui.type(typed)
      assert.match(tui.screen, new RegExp(`› ${row.replace('.', '\\.')} `, 'u'), `${typed} puts ${row} first`)
      tui.press(...Array.from(typed, () => 'backspace'))
    }
    tui.type('mo')
    await snapshot('slash-query', tui.screen)
    assert.match(tui.screen, /› \/model/u)
    tui.press('escape')
    assert.strictEqual(tui.model.composer.text, '/mo')
    assert.notInclude(tui.screen, '─ commands')
    tui.press('backspace', 'backspace', 'backspace')
    tui.type('/')
    assert.include(tui.screen, '─ commands', 'a fresh / shows the list again')
  })

  it('the /team screen is listed on a local install, and on a remote only while team.feed is exposed', async () => {
    const tui = drive(base())
    tui.type('/team')
    await snapshot('slash-team', tui.screen)
    assert.include(tui.screen, '› /team ')
    assert.include(tui.screen, 'Team · team.list')
    // A local install runs the same plugins as `notre team`, so the row is there even with the built-in off; a remote
    // connection only offers what its own `tools.list` exposes.
    const local = drive(base({ tools: tools.filter(entry => entry.operation !== 'team.feed') }))
    local.type('/team')
    assert.include(local.screen, '› /team', 'a local install lists it whether or not team.feed is exposed')
    const remote = drive(base({ channel: 'remote', place: 'remote', tools: tools.filter(entry => entry.operation !== 'team.feed') }))
    remote.type('/team')
    assert.notInclude(remote.screen, '› /team', 'a remote without team.feed has no row to run')
  })

  it('arrows and tab move, enter runs the picked command', () => {
    const tui = drive(base())
    tui.type('/mo')
    tui.press('return')
    // `/model` without an id opens the picker on the models.
    assert.strictEqual(tui.model.overlay._tag, 'Picker')
    assert.strictEqual(tui.model.overlay._tag === 'Picker' ? tui.model.overlay.query.text : '', 'model ')
    assert.strictEqual(tui.model.composer.text, '')
    tui.press('escape')

    tui.type('/t')
    const names = () => tui.screen.split('\n').find(row => row.includes('› /'))
    const first = names()
    tui.press('down')
    const second = names()
    assert.notStrictEqual(first, second)
    tui.press('up', 'tab')
    assert.strictEqual(names(), second, 'tab moves like down')
  })

  it('a contributed command runs on the open thread; a typed command with its argument runs on enter', () => {
    const tui = drive(base())
    tui.type('/tree')
    tui.press('return')
    assert.deepInclude(invokesOf(tui.commands, 'threads.tree'), { input: '{"threadId":"t1"}', render: undefined })

    tui.type('/model scripted/default')
    tui.press('return')
    assert.strictEqual(tui.model.choice.model, 'scripted/default')

    // An operation with a required field opens its form instead of running.
    tui.type('/memory.search')
    tui.press('return')
    assert.strictEqual(tui.model.overlay._tag === 'OpForm' ? tui.model.overlay.tool.operation : '', 'memory.search')
  })

  it('runs doctor from the command the doctor contributes', () => {
    const doctor = tool('installation.doctor', 'Checks the health of this installation and says how to fix each problem. Reads only.')
    const tui = drive(base({ tools: [...tools, doctor] }))
    tui.type('/doc')
    assert.include(tui.screen, '› /doctor ', '/doc offers the short doctor alias')
    tui.press('return')
    const invokes = invokesOf(tui.commands, 'installation.doctor')
    assert.strictEqual(invokes.length, 1, 'the command reads the doctor once, and writes nothing')
    assert.deepStrictEqual(invokes[0], { input: '{}', render: undefined })
    assert.strictEqual(tui.model.composer.text, '', 'the run clears the composer')

    // A connection that does not expose installation.doctor has no row to run: the alias never invokes it blind.
    const bare = drive(base())
    bare.type('/doc')
    assert.notInclude(bare.screen, '/doctor', 'without the descriptor there is no row')
    bare.press('return')
    assert.isFalse(
      bare.commands.some(command => command._tag === 'Invoke' && command.operation === 'installation.doctor'),
      'a missing descriptor runs nothing',
    )
  })

  it('an unknown command says how to recover; `//` sends a message starting with /', () => {
    const tui = drive(base())
    tui.type('/nope')
    tui.press('escape', 'return')
    assert.include(tui.model.notice, 'unknown command /nope')
    assert.strictEqual(tui.model.composer.text, '/nope')
    tui.press('ctrl+u')
    tui.type('//etc/hosts is odd')
    tui.press('return')
    assert.deepInclude(tui.commands, { _tag: 'SendAndRun', thread: 't1', text: '/etc/hosts is odd', agent: null, model: null })
  })

  it('a screen this connection does not offer names the terminal command that says why', () => {
    // A remote server offers a plugin screen only when it exposes every operation the screen works on, so typing the
    // name of a screen it hides answered `unknown command /federation` with no next step. The registry still declares
    // the screen, so the notice names the operation the server lacks and the command that names its plugin.
    const remote = drive(base({ channel: 'remote', place: 'remote', tools: [] }))
    remote.type('/federation')
    remote.press('escape', 'return')
    assert.include(remote.model.notice, 'unknown command /federation')
    assert.include(remote.model.notice, 'does not expose shares.list', 'the notice names the operation the server lacks')
    assert.include(remote.model.notice, 'notre ops describe shares.list', 'the notice names the command that says which plugin serves it')
  })

  it('reads the shared alias table: an alias row runs its target and a mistyped name gets did-you-mean', () => {
    const doctor = tool('installation.doctor', 'Checks the health of this installation and says how to fix each problem. Reads only.')
    const aliased = drive(base({ aliases: { doc: 'doctor' }, tools: [...tools, doctor] }))
    aliased.type('/doc')
    assert.match(aliased.screen, /› \/doc /u, 'the alias has a row of its own')
    aliased.press('return')
    assert.deepInclude(invokesOf(aliased.commands, 'installation.doctor')[0], { input: '{}' })

    const typo = drive(base())
    typo.type('/permisions')
    typo.press('escape', 'return')
    assert.include(typo.model.notice, 'unknown command /permisions')
    assert.include(typo.model.notice, 'did you mean /permissions?')
  })

  it('binds the new slash commands to their operations and local actions', () => {
    const hooks = drive(base())
    hooks.type('/hooks')
    hooks.press('return')
    assert.deepInclude(invokesOf(hooks.commands, 'hooks.list')[0], { input: '{}' })

    const readEffort = drive(base())
    readEffort.type('/effort')
    readEffort.press('return')
    assert.deepInclude(invokesOf(readEffort.commands, 'models.route.get')[0], { input: '{"target":{"_tag":"Thread","thread":"t1"}}' })

    const setEffort = drive(base())
    setEffort.type('/effort high')
    setEffort.press('return')
    assert.deepInclude(invokesOf(setEffort.commands, 'models.route.set')[0], {
      input: '{"target":{"_tag":"Thread","thread":"t1"},"effort":"high"}',
    })

    const permissions = drive(base())
    permissions.type('/permissions')
    permissions.press('return')
    assert.deepInclude(permissions.commands, { _tag: 'InspectPermissions', thread: 't1' })

    const exported = drive(base())
    exported.type('/export')
    exported.press('return')
    assert.deepInclude(invokesOf(exported.commands, 'threads.export')[0], { input: '{"threadId":"t1"}' })

    const cleared = drive(base())
    cleared.type('/clear')
    cleared.press('return')
    assert.isNull(cleared.model.selected)

    const resumed = drive(base())
    resumed.type('/resume t2')
    resumed.press('return')
    assert.strictEqual(resumed.model.selected, 't2')

    const sidebar = drive(base())
    sidebar.type('/resume')
    sidebar.press('return')
    assert.strictEqual(sidebar.model.focus, 'sidebar')
  })
})

describe('mouse (SGR 1006 reports)', () => {
  it('three wheel notches up move the transcript back nine rows from the tail', () => {
    // The tmux system test's own shape: one agent reply of 120 numbered rows, read from the tail at 80x24.
    const reply = Array.from({ length: 120 }, (_, index) => `line ${String(index + 1).padStart(3, '0')} of the transcript`).join('\n')
    const tui = drive(base({ messages: [message(1, 'human', 'hello from tmux'), message(2, 'agent', reply)] }))
    const topRow = () => {
      const match = /line (\d{3}) of the transcript/u.exec(tui.screen)
      return match === null ? undefined : Number(match[1])
    }
    const before = topRow()
    assert.isDefined(before, `the reply drew no numbered row:\n${tui.screen}`)
    const cell = tui.find(`line ${String(Number(before) + 3).padStart(3, '0')} of the transcript`)
    for (let notch = 1; notch <= 3; notch++) {
      tui.mouse(64, cell.x, cell.y)
      assert.strictEqual(topRow(), Number(before) - notch * 3, `wheel notch ${notch} of three did not move the transcript back ${notch * 3} rows`)
    }
  })

  it('wheel scrolls the timeline; a click on an item selects it; a sidebar click opens a thread', () => {
    const tui = drive(
      base({ messages: Array.from({ length: 30 }, (_, index) => message(index + 1, index % 2 === 0 ? 'human' : 'agent', `line ${index + 1}`)) }),
    )
    const line = tui.find('line 30')
    tui.mouse(64, line.x, line.y)
    assert.strictEqual(tui.model.timeline.view.mode, 'anchored', 'the wheel anchors the reading position instead of counting rows from the tail')
    assert.notInclude(tui.screen, 'line 30')
    tui.mouse(65, line.x, line.y)
    assert.strictEqual(tui.model.timeline.view.mode, 'tail', 'scrolling back to the newest row follows it again')
    const target = tui.find('line 29')
    tui.mouse(0, target.x, target.y)
    assert.strictEqual(tui.model.focus, 'timeline')
    assert.strictEqual(tui.model.timeline.selected, 28, 'the clicked item is selected')
    const other = tui.find('Port the inbox')
    tui.mouse(0, other.x, other.y)
    assert.strictEqual(tui.model.selected, 't2')
    assert.strictEqual(tui.model.focus, 'sidebar', 'the clicked panel takes focus')
  })

  it('a click on a palette row runs it; the wheel moves the selection; a click outside closes it', () => {
    const tui = drive(base())
    tui.press('ctrl+p')
    const row = tui.find('Keys')
    tui.mouse(65, row.x, row.y)
    assert.strictEqual(tui.model.overlay._tag === 'Palette' ? tui.model.overlay.index : -1, 1)
    tui.mouse(0, row.x, row.y)
    assert.strictEqual(tui.model.overlay._tag, 'Help')
    tui.press('escape', 'ctrl+o')
    assert.strictEqual(tui.model.overlay._tag, 'Picker')
    tui.mouse(0, 0, 0)
    assert.strictEqual(tui.model.overlay._tag, 'None')
  })

  it('a click on a slash row runs it', () => {
    const tui = drive(base())
    tui.type('/st')
    const row = tui.find('/status')
    tui.mouse(0, row.x, row.y)
    assert.deepInclude(invokesOf(tui.commands, 'runtime.info'), { input: '{}', render: undefined })
    assert.strictEqual(tui.model.composer.text, '')
  })

  it('the approval card’s buttons approve or reject', () => {
    const pending = (focus: Model['focus']) =>
      drive(
        base({
          run: { runId: 'r1', state: 'waitingApproval', step: 1 },
          pending: { runId: 'r1', key: 'k1', reason: 'fs.edit changes the workspace.', request: 'digest-1' },
          focus,
        }),
      )
    const tui = pending('card')
    const approve = tui.find('[a] approve')
    tui.mouse(0, approve.x + 2, approve.y)
    assert.deepInclude(tui.commands, { _tag: 'Approve', runId: 'r1', key: 'k1', request: 'digest-1' }, 'bound to the call the card showed (multiplayer M6)')

    const other = pending('composer')
    const card = other.find('Permission needed')
    other.mouse(0, card.x, card.y)
    assert.strictEqual(other.model.focus, 'card', 'a click on the card focuses it and shows its buttons')
    const reject = other.find('[r] reject')
    other.mouse(0, reject.x, reject.y)
    assert.deepInclude(other.commands, { _tag: 'Reject', runId: 'r1', key: 'k1' })
  })
})

describe('mouse setting', () => {
  it('flag, then tui.mouse, then on; never on a terminal that cannot report it', () => {
    const env = { TERM: 'xterm-256color' }
    assert.isTrue(mouseEnabled({ flag: undefined, setting: undefined, env }))
    assert.isFalse(mouseEnabled({ flag: undefined, setting: false, env }))
    assert.isTrue(mouseEnabled({ flag: true, setting: false, env }))
    assert.isFalse(mouseEnabled({ flag: false, setting: true, env }))
    assert.isFalse(mouseEnabled({ flag: true, setting: true, env: { TERM: 'dumb' } }))
    assert.isFalse(mouseEnabled({ flag: undefined, setting: undefined, env: { TERM: 'linux' } }))
    const parsed = parseArguments(['--no-mouse'], {})
    assert.isFalse(parsed._tag === 'Run' ? parsed.options.mouse : true)
    const unset = parseArguments([], {})
    assert.isUndefined(unset._tag === 'Run' ? unset.options.mouse : false)
  })

  it.layer(NodeServices.layer)(it => {
    it.effect('the standalone notrecode-tui reads tui.mouse from --home, else NOTRECODE_HOME', () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const mouseOf = (home: string | undefined, env: Readonly<Record<string, string>>) =>
          Effect.map(readFileSettings({ home: installationHomeOf({ env, path, home }) }), read => read.settings.tui?.mouse)
        const off = yield* scratchHome({ tui: { mouse: false } })
        assert.isFalse(yield* mouseOf(off, {}))
        assert.isFalse(yield* mouseOf(undefined, { NOTRECODE_HOME: off }))
        assert.isUndefined(yield* mouseOf(yield* scratchHome({}), {}))
        assert.isUndefined(yield* mouseOf(`${off}-missing`, {}))
      }),
    )

    it.effect('mouse reporting is on by default and off again when the TUI dies', () =>
      Effect.gen(function* () {
        const home = yield* scratchHome({})
        const connection = localConnection({ home, project: null, capabilities: [] })
        yield* Effect.addFinalizer(() => connection.close)
        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        // A defect on the first frame stands in for a crash inside the TUI.
        const tui = yield* runTui({ connection, color: 'none', onFrame: () => Effect.die(new Error('boom')) }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        const exit = yield* Fiber.await(tui)
        assert.isTrue(Exit.hasDies(exit))
        assert.include(term.output[0] ?? '', '\u001b[?1000h\u001b[?1002h\u001b[?1006h', 'on by default')
        assert.include(term.output[0] ?? '', '\u001b[>1u', 'the kitty keyboard protocol is requested')
        assert.include(term.output[0] ?? '', '\u001b[>4;2m', 'xterm modifyOtherKeys is requested')
        assert.include(term.output.at(-1) ?? '', '\u001b[?1006l\u001b[?1002l\u001b[?1000l', 'off after the crash')
        assert.include(term.output.at(-1) ?? '', '\u001b[<u', 'the kitty keyboard flag is popped')
        assert.include(term.output.at(-1) ?? '', '\u001b[?1049l', 'the shell gets its screen back')
      }).pipe(Effect.scoped),
    )
  })
})
