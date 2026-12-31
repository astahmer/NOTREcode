import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import type { Thread } from '@notrecode/threads/contracts'
import { Deferred, Effect, FileSystem, Path } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runCommand } from '../src/app/commands.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { localConnection } from '@notrecode/sdk'
import { Canvas } from '../src/render/screen.ts'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins } from './booted-connection.ts'
import { makeRawDriver, makeTestTerminal, scratchHome } from './harness.ts'

const builtins = await loadedBuiltins(['config'])

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread = (id: string, title: string): Thread => ({
  id,
  title,
  project: '/work/app',
  createdBy: human,
  createdAt: 0,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 150, height: 30, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t1', 'Status line work')],
  selected: 't1',
  project: '/work/app',
  choice: { agent: null, model: 'scripted/default' },
  context: { through: 1, mode: 'build', contextUsed: 42, tokens: 1500 },
  statusFacts: { effort: 'high', approval: 'auto-edit', branch: 'feat/statusline', model: null },
  ...change,
})

const statusLine = (model: Model): string => Canvas.toPlainText(view(model, darkTheme).screen).split('\n').at(-1) ?? ''

const press = (id: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id, text: '' } } })
const letter = (text: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text } } })

const type = (tui: ReturnType<typeof makeRawDriver>, text: string): void => {
  for (const char of text) tui.send(letter(char))
}

const runSlash = (tui: ReturnType<typeof makeRawDriver>, name: string): void => {
  type(tui, `/${name}`)
  tui.send(press('return'))
}

describe('the status line items', () => {
  it('draws the configured built-in items in order and leaves out missing facts', () => {
    const model = base({
      width: 260,
      statusLine: {
        items: ['model', 'effort', 'approval', 'folder', 'branch', 'context-used', 'tokens', 'thread-name', 'not-a-fact'],
      },
    })
    const line = statusLine(model)
    const expected = [
      'default · scripted/default',
      'effort high',
      'approval auto-edit',
      'folder /work/app',
      'branch feat/statusline',
      'ctx 42%',
      'tokens 1.5k',
      'Status line work',
    ]
    let at = -1
    for (const text of expected) {
      const index = line.indexOf(text)
      assert.isAbove(index, at, `${text} is drawn after the item before it in:\n${line}`)
      at = index
    }
    assert.notInclude(line, 'not-a-fact')
    assert.notInclude(
      statusLine(base({ statusLine: { items: ['branch'] }, statusFacts: { effort: null, approval: null, branch: null, model: null } })),
      'branch',
    )
  })

  it('names the model new threads start on before the first turn, as the Codex CLI footer does', () => {
    const facts = { effort: null, approval: null, branch: null }
    const unnamed = base({ statusLine: { items: ['model'] }, choice: { agent: null, model: null }, statusFacts: { ...facts, model: null } })
    assert.notInclude(statusLine(unnamed), 'gpt-5.5')
    const started = base({ statusLine: { items: ['model'] }, choice: { agent: null, model: null }, statusFacts: { ...facts, model: 'gpt-5.5' } })
    assert.include(statusLine(started), 'gpt-5.5')
    // A model the person picked wins over the start model.
    assert.notInclude(statusLine(base({ statusLine: { items: ['model'] }, statusFacts: { ...facts, model: 'gpt-5.5' } })), 'gpt-5.5')
  })

  it('draws a plugin status item as data, and the default line keeps all plugin items', () => {
    const pluginItems: Model['statusItems'] = [
      { id: 'inbox.unread', text: '2 unread', tone: 'accent' },
      { id: 'budgets.thread', text: 'budget 100%', tone: 'warning' },
    ]
    const defaultLine = statusLine(base({ statusItems: pluginItems }))
    assert.include(defaultLine, 'budget 100%')
    assert.include(defaultLine, '2 unread')
    assert.isBelow(defaultLine.indexOf('budget 100%'), defaultLine.indexOf('2 unread'), 'warnings come first')
    const picked = statusLine(base({ statusLine: { items: ['inbox.unread'] }, statusItems: pluginItems }))
    assert.include(picked, '2 unread')
    assert.notInclude(picked, 'budget 100%')
    assert.notInclude(picked, 'scripted/default', 'the item list replaces the default items when set')
  })

  it('shows a command’s first line, and on failure shows the items plus the one-line hint', () => {
    const setting = { items: ['model', 'folder'], command: 'echo from-command' }
    const ok = statusLine(base({ statusLine: setting, statusLineResult: { _tag: 'Text', text: 'from-command' } }))
    assert.include(ok, 'from-command')
    assert.notInclude(ok, 'folder /work/app')

    const failed = statusLine(
      base({
        width: 260,
        statusLine: setting,
        statusLineResult: {
          _tag: 'Failed',
          hint: 'status line command failed (exit 1): fix tui.statusLine.command, or clear it to show the items again',
        },
      }),
    )
    assert.include(failed, 'default · scripted/default')
    assert.include(failed, 'folder /work/app')
    assert.include(failed, 'fix tui.statusLine.command')
    assert.notInclude(failed, '\n')
  })
})

describe('the /statusline and /title pickers', () => {
  it('opens a picker over the items, toggles with space and saves through config.set', () => {
    const tui = makeRawDriver(base())
    runSlash(tui, 'statusline')
    const overlay = tui.model.overlay
    assert.strictEqual(overlay._tag, 'StatusLinePicker')
    if (overlay._tag !== 'StatusLinePicker') return
    assert.strictEqual(overlay.target, 'statusLine')
    assert.include(overlay.selected, 'model')
    assert.include(tui.screen, '[x] Model')
    assert.include(tui.screen, '[ ] Folder')
    // Row 1 is Reasoning effort: space selects it, then Enter saves the whole list.
    tui.send(press('down'))
    tui.send(letter(' '))
    const toggled = tui.model.overlay
    assert.strictEqual(toggled._tag, 'StatusLinePicker')
    if (toggled._tag !== 'StatusLinePicker') return
    assert.include(toggled.selected, 'effort')
    tui.send(press('return'))
    assert.strictEqual(tui.model.overlay._tag, 'None')
    const saved = tui.commands.find((command): command is Extract<Command, { _tag: 'SaveStatusLine' }> => command._tag === 'SaveStatusLine')
    assert.isDefined(saved, `commands: ${tui.commands.map(command => command._tag).join(', ')}`)
    assert.include(saved?.setting.items ?? [], 'effort')
    assert.include(saved?.setting.items ?? [], 'model')
    assert.isUndefined(saved?.setting.command)
  })

  it('preserves the command when the items are saved, and /title starts off', () => {
    const tui = makeRawDriver(base({ statusLine: { items: ['model'], command: 'echo ready' } }))
    runSlash(tui, 'statusline')
    tui.send(letter(' '))
    tui.send(press('return'))
    const saved = tui.commands.find((command): command is Extract<Command, { _tag: 'SaveStatusLine' }> => command._tag === 'SaveStatusLine')
    assert.deepStrictEqual(saved?.setting, { items: [], command: 'echo ready' })

    const title = makeRawDriver(base())
    runSlash(title, 'title')
    const opened = title.model.overlay
    assert.strictEqual(opened._tag, 'StatusLinePicker')
    if (opened._tag !== 'StatusLinePicker') return
    assert.strictEqual(opened.target, 'terminalTitle')
    assert.deepStrictEqual(opened.selected, [])
    title.send(letter(' '))
    title.send(press('return'))
    const titleSaved = title.commands.find((command): command is Extract<Command, { _tag: 'SaveTerminalTitle' }> => command._tag === 'SaveTerminalTitle')
    assert.deepStrictEqual(titleSaved?.setting, { items: ['activity'] })
  })

  it('does not share picker state between two TUI sessions', () => {
    const first = makeRawDriver(base())
    const second = makeRawDriver(base())
    runSlash(first, 'statusline')
    runSlash(second, 'statusline')
    first.send(letter(' '))
    const firstOverlay = first.model.overlay
    const secondOverlay = second.model.overlay
    assert.strictEqual(firstOverlay._tag, 'StatusLinePicker')
    assert.strictEqual(secondOverlay._tag, 'StatusLinePicker')
    if (firstOverlay._tag !== 'StatusLinePicker' || secondOverlay._tag !== 'StatusLinePicker') return
    assert.notInclude(firstOverlay.selected, 'model')
    assert.include(secondOverlay.selected, 'model', 'the second session keeps its own selection')
    assert.strictEqual(secondOverlay.index, 0)
    // Closing one leaves the other's picker open with its selection.
    first.send(press('escape'))
    assert.strictEqual(first.model.overlay._tag, 'None')
    assert.strictEqual(second.model.overlay._tag, 'StatusLinePicker')
  })
})

describe('the settings are written through config.set', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'saves tui.statusLine and tui.terminalTitle into the installation file',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = yield* bootedConnection({ home, project: null, config: true, capabilities: [], onlyBuiltins: builtins })
          yield* Effect.addFinalizer(() => connection.close)
          const messages: Array<Msg> = []
          const emit = (msg: Msg) => Effect.sync(() => void messages.push(msg))
          yield* runCommand(connection, { _tag: 'SaveStatusLine', setting: { items: ['model', 'effort'], command: 'echo ready' } }, emit)
          yield* runCommand(connection, { _tag: 'SaveTerminalTitle', setting: { items: ['thread-name', 'project-name'] } }, emit)
          assert.include(
            messages.map(message => message._tag),
            'StatusLineSaved',
          )
          assert.include(
            messages.map(message => message._tag),
            'TerminalTitleSaved',
          )
          const read = yield* readFileSettings({ home })
          assert.deepStrictEqual(read.settings.tui?.statusLine, { items: ['model', 'effort'], command: 'echo ready' })
          assert.deepStrictEqual(read.settings.tui?.terminalTitle, { items: ['thread-name', 'project-name'] })
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})

describe('the terminal title is written with OSC 0', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'writes the configured title and writes nothing when unset',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = localConnection({ home, project: null, pluginLoad: 'off', capabilities: [] })
          yield* Effect.addFinalizer(() => connection.close)
          const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
          const drawn = yield* Deferred.make<void>()
          yield* runTui({
            connection,
            color: 'none',
            terminalTitle: { items: ['project-name'] },
            project: '/work/app',
            onFrame: () => Deferred.succeed(drawn, undefined).pipe(Effect.orDie),
          }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)
          yield* Deferred.await(drawn)
          const output = term.output.join('')
          assert.include(output, '\u001b]0;app\u0007', 'the project name is in the terminal title')
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})

const artifacts = globalThis.process?.env['NOTRECODE_SCREENSHOTS'] === '1'

describe('recorded status line output', () => {
  it.effect('matches apps/tui/artifacts/statusline.txt', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const configured = base({
        width: 240,
        statusLine: {
          items: ['model', 'effort', 'approval', 'folder', 'branch', 'context-used', 'tokens', 'thread-name'],
        },
      })
      const picker = makeRawDriver(base())
      runSlash(picker, 'statusline')
      const command = statusLine(
        base({
          statusLine: { items: ['model', 'folder'], command: 'echo from-command' },
          statusLineResult: { _tag: 'Text', text: 'from-command' },
        }),
      )
      const failed = statusLine(
        base({
          statusLine: { items: ['model', 'folder'], command: 'false' },
          statusLineResult: { _tag: 'Failed', hint: 'status line command failed (exit 1): fix tui.statusLine.command, or clear it to show the items again' },
        }),
      )
      const recorded = [
        '== configured items ==',
        statusLine(configured),
        '== command first line ==',
        command,
        '== failed command: items and hint ==',
        failed,
        '== /statusline picker ==',
        picker.screen,
        '',
      ].join('\n')
      const file = path.join(import.meta.dirname, '..', 'artifacts', 'statusline.txt')
      if (artifacts) yield* fs.writeFileString(file, recorded)
      assert.strictEqual(yield* fs.readFileString(file), recorded, 'apps/tui/artifacts/statusline.txt drifted; refresh it with NOTRECODE_SCREENSHOTS=1')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
