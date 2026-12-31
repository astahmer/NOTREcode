import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import type { Thread } from '@notrecode/threads/contracts'
import { Effect, FileSystem } from 'effect'
import { runCommand } from '../src/app/commands.ts'
import { step } from '../src/app/loop.ts'
import { tuiFileSection } from '../src/setting.ts'
import { Lists } from '../src/app/lists.ts'
import { type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { Slash } from '../src/app/slash.ts'
import { darkTheme } from '../src/app/theme.ts'
import { TuiControl } from '../src/app/ui-control.ts'
import { Update } from '../src/app/update.ts'
import { view } from '../src/app/view.ts'
import { Canvas } from '../src/render/screen.ts'
import { bootedConnection, loadedBuiltins } from './booted-connection.ts'
import { scratchHome } from './harness.ts'

/**
 * `/tui` is Codex's next-launch mode picker (`codex-rs/tui/src/chatwidget/tui_mode_picker.rs`): it chooses between
 * Scrollback (native terminal copy, paste and scrollback) and Fullscreen, saves the preference, and leaves this
 * session's mode alone. In NOTREcode the preference is `cli.defaultInterface`: `repl` is the scrollback line interface
 * and `tui` the full-screen terminal UI.
 */

const builtins = await loadedBuiltins(['config'])

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread: Thread = {
  id: 't1',
  title: 'Choose the next launch mode',
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt: 5,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
}

const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread],
  selected: 't1',
  focus: 'composer',
  interfaceMode: 'tui',
  ...change,
})

const char = (value: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text: value } } })
const key = (id: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id, text: '' } } })

const type = (model: Model, value: string): Model => {
  let next = model
  for (const character of value) next = Update.apply(next, char(character)).model
  return next
}

const screen = (model: Model): string => Canvas.toPlainText(view(model, darkTheme).screen)

describe('/tui', () => {
  it('is a local slash row that opens the next-launch picker on the current mode', () => {
    const rows = Slash.rows(base({ composer: { text: '/tu', caret: 3 } }))
    const row = rows.find(entry => entry.name === 'tui')
    assert.isDefined(row)
    assert.strictEqual(row?.label, '/tui')
    assert.strictEqual(row?.argument, 'none')

    const opened = Update.apply(type(base({ interfaceMode: 'tui' }), '/tui'), key('return'))
    assert.strictEqual(opened.model.overlay._tag, 'TuiModePicker')
    if (opened.model.overlay._tag === 'TuiModePicker') assert.strictEqual(opened.model.overlay.index, 1)
    const drawn = screen(opened.model)
    assert.include(drawn, 'TUI mode for next launch')
    assert.include(drawn, 'Scrollback')
    assert.include(drawn, 'Fullscreen (current)')
    assert.include(drawn, 'applies on the next launch')
  })

  it('moves with the arrows, saves the picked mode through config.set, and leaves the live mode alone', () => {
    const opened = Update.apply(type(base({ interfaceMode: 'tui' }), '/tui'), key('return'))
    const moved = Update.apply(opened.model, key('up'))
    assert.strictEqual(moved.model.overlay._tag, 'TuiModePicker')
    if (moved.model.overlay._tag === 'TuiModePicker') assert.strictEqual(moved.model.overlay.index, 0)

    const chosen = Update.apply(moved.model, key('return'))
    assert.strictEqual(chosen.model.overlay._tag, 'None')
    assert.strictEqual(chosen.model.interfaceMode, 'repl')
    assert.strictEqual(chosen.model.notice, 'Saved TUI mode: Scrollback. It applies on the next launch; launch overrides still apply.')
    assert.deepStrictEqual(chosen.commands, [{ _tag: 'SaveInterfaceMode', mode: 'repl', previous: 'tui' }])

    const current = Lists.tuiModePicker(base({ interfaceMode: 'repl' }))
    assert.deepStrictEqual(
      current.map(row => [row.label, row.action]),
      [
        ['Scrollback (current)', 'repl'],
        ['Fullscreen', 'tui'],
      ],
    )
    assert.deepStrictEqual(
      Lists.tuiModePicker(base({ interfaceMode: null })).map(row => row.label),
      ['Scrollback', 'Fullscreen'],
      'before the preference is read no row claims to be current',
    )
  })

  it('closes on Escape without changing anything, and opens on the REPL row when that is the preference', () => {
    const opened = Update.apply(type(base({ interfaceMode: 'tui' }), '/tui'), key('return'))
    const closed = Update.apply(opened.model, key('escape'))
    assert.strictEqual(closed.model.overlay._tag, 'None')
    assert.strictEqual(closed.model.interfaceMode, 'tui')
    assert.deepStrictEqual(closed.commands, [])

    const repl = Update.apply(type(base({ interfaceMode: 'repl' }), '/tui'), key('return'))
    assert.strictEqual(repl.model.overlay._tag, 'TuiModePicker')
    if (repl.model.overlay._tag === 'TuiModePicker') assert.strictEqual(repl.model.overlay.index, 0)
    assert.include(screen(repl.model), 'Scrollback (current)')
  })

  it.effect('tui.interface.set chooses the next launch mode and its state is in the snapshot', () =>
    Effect.gen(function* () {
      let current = base({ interfaceMode: 'tui' })
      const terminal = yield* TuiControl.make({
        model: () => current,
        commands: TuiControl.commands,
        dispatch: messages =>
          Effect.sync(() => {
            for (const message of messages) current = step(current, message, []).model
          }),
      })
      const paired = { _tag: 'agent' as const, name: 'tui-mcp' }
      const chosen = yield* terminal.run('tui.interface.set', { mode: 'repl' }, paired)
      assert.strictEqual(current.interfaceMode, 'repl')
      assert.deepStrictEqual(chosen.snapshot.islands['tui.interface'], { mode: 'repl' })

      const reverted = step(current, { _tag: 'InterfaceModeReverted', mode: 'tui' }, []).model
      assert.strictEqual(reverted.interfaceMode, 'tui')
      assert.strictEqual(reverted.notice, '')
    }),
  )
})

describe('the next-launch mode is saved through config.set and read at startup', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'writes cli.defaultInterface and hands the saved preference to the loop',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(home, { recursive: true })
          assert.strictEqual((yield* tuiFileSection({ NOTRECODE_HOME: home })).interfaceMode, undefined)

          const connection = yield* bootedConnection({ home, project: null, config: true, capabilities: [], onlyBuiltins: builtins })
          yield* Effect.addFinalizer(() => connection.close)
          const messages: Array<Msg> = []
          const emit = (msg: Msg) => Effect.sync(() => void messages.push(msg))

          yield* runCommand(connection, { _tag: 'SaveInterfaceMode', mode: 'tui', previous: 'repl' }, emit)
          assert.include(messages.map(message => message._tag), 'InterfaceModeSaved')
          assert.strictEqual((yield* readFileSettings({ home })).settings.cli?.defaultInterface, 'tui')
          assert.strictEqual((yield* tuiFileSection({ NOTRECODE_HOME: home })).interfaceMode, 'tui')
          assert.strictEqual(TuiModel.initial({ width: 80, height: 24, channel: 'local', interfaceMode: 'tui' }).interfaceMode, 'tui')
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})
