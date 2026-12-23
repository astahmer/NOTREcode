// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { Effect, type Schema } from 'effect'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { ShellRead } from '../src/web/shell/shell-read.ts'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'
import { pageActions } from '../src/web/shell-actions.ts'
import { bootModel, shellRegistry, shellUpdate } from './fixtures/shell-root.ts'

/**
 * What a plugin's island may ask of the page beyond the layout's own events (`IslandEvents`): run a page command or
 * apply a look. Each reaches the shell as the layout's `BodyEmitted`, so the shell names no plugin: Usage and Traces
 * start a thread, Settings › Profiles repaints the page. (Settings › Budgets tells its own header chip, page-locally.)
 */

const shell = shellUpdate()

const emitted = (event: Schema.Json) =>
  ShellMessage.GotPanelsMessage({ message: LayoutMessage.BodyEmitted({ instance: 'settings', body: 'slot:settings.sections:x', event }) })

/** Settings open as the dialog, as an island in one of its sections is drawn. */
const inSettings = (model: ShellModel): ShellModel => ({ ...model, settings: { ...model.settings, isOpen: true } })

describe('web: a plugin island asks the page through IslandEvents', () => {
  it('RunCommand runs the named page command (queued until the actions load) and Settings makes way for it', () => {
    const open = inSettings(bootModel())
    assert.isTrue(open.settings.isOpen)
    const next = shell.update(open, emitted({ _tag: 'RunCommand', command: 'thread.new', input: {} }))
    assert.deepStrictEqual(next.model.pageRun, { id: pageCommandId('thread.new'), input: {} })
    assert.isFalse(next.model.settings.isOpen)
  })

  // A thread row clicked on a fresh page, then ⌘K before the actions' chunk is in: the click used to run last and close it.
  const openThread = emitted({ _tag: 'RunCommand', command: 'thread.open', input: { threadId: 'tA' } })
  const pressedPalette = ShellMessage.PressedShortcut({ keys: 'Mod+K', from: 'row-tA' })
  const coldPage = (messages: ReadonlyArray<ShellMessage>) =>
    Effect.gen(function* () {
      const shellActions = makeShellActions(Effect.succeed(pageActions))
      const cold = makeShellUpdate({ registry: shellRegistry(), shellActions, dialogs: makeDialogHost() })
      const waiting = messages.reduce((model, message) => cold.update(model, message).model, bootModel())
      yield* shellActions.load

      return cold.update(waiting, ShellMessage.LoadedShellActions())
    })

  it.effect('⌘K after a command that waits for the actions keeps the palette open, and its caret, as that command runs', () =>
    Effect.gen(function* () {
      const { model, commands } = yield* coldPage([openThread, pressedPalette])
      assert.strictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.isNull(model.pageRun)
      assert.isTrue(model.palette.open)
      assert.strictEqual(model.paletteFocus, 'row-tA')
      assert.notInclude(
        commands.map(command => command.name),
        'MoveFocus',
      )
    }),
  )

  it.effect('a command asked for from an open palette still closes it once the actions are in', () =>
    Effect.gen(function* () {
      const { model } = yield* coldPage([pressedPalette, openThread])
      assert.strictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.isFalse(model.palette.open)
    }),
  )

  it('LookAsked is the look the page applies, and its owner keys the once-per-browser preset', () => {
    const next = shell.update(bootModel(), emitted({ _tag: 'LookAsked', owner: 'tester', theme: 'dusk', layout: 'focus' }))
    assert.deepStrictEqual(next.model.look, { owner: 'tester', theme: 'dusk', layout: 'focus' })
  })

  it('an event the page does not know stays the layout’s own and changes nothing else', () => {
    const before = bootModel()
    const next = shell.update(before, emitted({ _tag: 'Unknown' }))
    assert.strictEqual(next.model.look, before.look)
    assert.strictEqual(next.model.pageRun, before.pageRun)
  })
})
