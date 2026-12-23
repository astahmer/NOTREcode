// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type ShellModel, ShellMessage } from '../src/web/shell/shell-model.ts'
import { showThread, ThreadPanelMessage, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { pageActions } from '../src/web/shell-actions.ts'
import { ThreadViewMessage } from '@notrecode/threads/web/thread-view-part'
import { WebCommands } from '../src/web/ui-control/commands.ts'
import { makeWebUiController } from '../src/web/ui-control/controller.ts'
import { WebItems, webPlaceOf, webUiSnapshot } from '../src/web/ui-control/snapshot.ts'
import { bootModel, commandMessages, shellUpdate } from './fixtures/shell-root.ts'

/**
 * The thread's click-only rows as commands (golden rule 12): "Send now", a tool row's head, "Show earlier messages" and
 * Settings' Expand button each name a declared command with the state paths it moves and the frame it applies to, so a
 * WebMCP call, a replay and the TUI MCP drive them through `run` instead of a simulated click -- and the frame reads the
 * state back, so a driver checks what it did without a selector.
 */

const place = webPlaceOf('http://127.0.0.1:7340/threads?thread=t1')

const commands = WebCommands.of(pageActions())
const byId = new Map(commands.map(command => [command.id, command]))

/** The shell with one thread tab focused on `t1`, its gates as the options name them. */
const page = (
  options: {
    readonly draft?: string
    readonly answering?: string
    readonly busy?: boolean
    readonly expanded?: ReadonlyArray<string>
    readonly earlier?: number
  } = {},
): ShellModel => {
  const shell = bootModel()
  const panel = showThread(ThreadPanelPart.init().model, {
    threadId: 't1',
    title: 'Fix the watcher',
    choice: undefined,
    runId: options.busy === true ? 'run-1' : '',
  })
  const tab = {
    ...panel,
    threadView: {
      ...panel.threadView,
      draft: options.draft ?? '',
      answering: options.answering ?? '',
      busy: options.busy ?? false,
      expanded: options.expanded ?? [],
      earlier: options.earlier ?? null,
    },
  }
  return { ...shell, currentPanel: 'p1', threads: { p1: tab } }
}

const frame = (options: Parameters<typeof page>[0] = {}) => webUiSnapshot(page(options), place, 1)

/** A controller over one model, the page's own update applying the Messages its actions send. */
const driver = (start: ShellModel) =>
  Effect.gen(function* () {
    const update = shellUpdate()
    let model = start
    const controller = yield* makeWebUiController({
      model: () => model,
      url: () => 'http://127.0.0.1:7340/threads?thread=t1',
      commands: () => WebCommands.of(pageActions()),
      action: name => pageActions().find(action => action.name === name),
      messages: ShellMessage,
      dispatch: messages =>
        Effect.sync(() => {
          for (const message of messages) model = update.update(model, message).model
        }),
    })

    return { controller, model: () => model }
  })

describe('the thread’s click-only rows as commands', () => {
  it('declares a command for send now, the tool row’s head, earlier messages and Settings’ size', () => {
    for (const name of ['composer.sendnow', 'timeline.tool.toggle', 'timeline.earlier', 'settings.expand'])
      assert.isTrue(byId.has(WebCommands.id(name)), `${name} is a command`)
    // Sending now decides what a running turn does, so a person answers it; the three reads move a row, not a decision.
    assert.equal(byId.get(WebCommands.id('composer.sendnow'))?.authority, 'human')
    for (const name of ['timeline.tool.toggle', 'timeline.earlier', 'settings.expand']) assert.equal(byId.get(WebCommands.id(name))?.authority, 'any', name)
  })

  it('names the state paths each of them moves', () => {
    assert.deepEqual(byId.get(WebCommands.id('composer.sendnow'))?.affects, ['composer.length', 'items.attachments', 'items.runs'])
    assert.deepEqual(byId.get(WebCommands.id('timeline.tool.toggle'))?.affects, [`items.${WebItems.tools}`])
    assert.deepEqual(byId.get(WebCommands.id('timeline.earlier'))?.affects, [`items.${WebItems.timeline}`])
    assert.deepEqual(byId.get(WebCommands.id('settings.expand'))?.affects, ['settings.expanded'])
  })

  it('reads its preconditions off the frame, so commands() answers without running anything', () => {
    const idle = frame()
    assert.isFalse(byId.get(WebCommands.id('composer.sendnow'))?.allows(idle))
    assert.isFalse(byId.get(WebCommands.id('timeline.earlier'))?.allows(idle))
    assert.isFalse(byId.get(WebCommands.id('settings.expand'))?.allows(idle))
    // A tool row can be opened on any focused thread: the frame lists the open ones, not the collapsed ones.
    assert.isTrue(byId.get(WebCommands.id('timeline.tool.toggle'))?.allows(idle))

    assert.isTrue(byId.get(WebCommands.id('composer.sendnow'))?.allows(frame({ draft: 'go on', busy: true })))
    assert.isTrue(byId.get(WebCommands.id('timeline.earlier'))?.allows(frame({ earlier: 41 })))
    const settings = { ...page({}), settings: { ...bootModel().settings, isOpen: true } }
    assert.isTrue(byId.get(WebCommands.id('settings.expand'))?.allows(webUiSnapshot(settings, place, 1)))
  })

  it('offers closing the Answering chip only while it is drawn', () => {
    const close = byId.get(WebCommands.id('composer.answering.close'))
    const answering = frame({ answering: 'codex' })
    assert.deepEqual(close?.affects, [`items.${WebItems.answering}`])
    assert.isFalse(close?.allows(frame()))
    assert.isTrue(close?.allows(answering))
    assert.deepEqual(
      answering.items.filter(item => item.list === WebItems.answering),
      [{ list: WebItems.answering, id: 'answering' }],
    )
  })

  it('reads back which tool rows are open, that an earlier page is left, and the dialog’s size', () => {
    const open = frame({ expanded: ['c1', 'c2'], earlier: 41 })
    assert.deepEqual(
      open.items.filter(item => item.list === WebItems.tools).map(item => `${item.id}:${String(item.selected)}`),
      ['c1:true', 'c2:true'],
    )
    assert.deepEqual(
      open.items.filter(item => item.list === WebItems.timeline).map(item => item.id),
      ['earlier'],
    )
    assert.deepEqual(
      webUiSnapshot(page({}), place, 1).items.filter(item => item.list === WebItems.timeline),
      [],
      'no earlier row once the first message is loaded',
    )
    const shell = page({})
    const dialog = webUiSnapshot({ ...shell, settings: { ...shell.settings, isOpen: true }, settingsExpanded: true }, place, 1)
    assert.deepEqual(
      dialog.items.filter(item => item.list === WebItems.settings).map(item => `${item.id}:${String(item.selected)}`),
      ['expand:true'],
    )
  })

  it.effect('expands Settings to the size asked for, and refuses while the dialog is closed', () =>
    Effect.gen(function* () {
      const closed = yield* driver(page({}))
      const refused = yield* closed.controller.run('page.settings.expand', { expanded: true }, { _tag: 'human' }).pipe(Effect.flip)
      assert.equal(refused.code, 'precondition')

      // `web.settingsOpensIn: overlay`: the dialog Expand sizes (a tab is the default).
      const open = yield* driver({ ...page({}), settingsOpensIn: 'overlay' })
      yield* open.controller.run('page.settings.open', {}, { _tag: 'human' })
      // The first open mounts the Settings frame and asks it to open once its chunk is in the page. This driver has no
      // renderer to run that deferred command, so a second open is the later-open path the frame takes once it is shown.
      yield* open.controller.run('page.settings.open', {}, { _tag: 'human' })
      const expanded = yield* open.controller.run('page.settings.expand', { expanded: true }, { _tag: 'agent', name: 'driver' })
      assert.isTrue(open.model().settingsExpanded)
      assert.deepEqual(
        expanded.snapshot.items.filter(item => item.list === WebItems.settings).map(item => `${item.id}:${String(item.selected)}`),
        ['expand:true'],
      )
      // No argument toggles, as the button does; a second explicit ask for the size already shown changes nothing.
      const restored = yield* open.controller.run('page.settings.expand', { expanded: false }, { _tag: 'human' })
      assert.isFalse(open.model().settingsExpanded)
      assert.deepEqual(
        restored.snapshot.items.filter(item => item.list === WebItems.settings).map(item => item.selected),
        [false],
      )
    }),
  )

  it.effect('opens a tool row, and reads it back in the frame', () =>
    Effect.gen(function* () {
      const view = yield* driver(page({}))
      const toggled = yield* view.controller.run('page.timeline.tool.toggle', { callId: 'c1' }, { _tag: 'human' })
      assert.deepEqual(view.model().threads.p1?.threadView.expanded, ['c1'])
      assert.deepEqual(
        toggled.snapshot.items.filter(item => item.list === WebItems.tools).map(item => `${item.id}:${String(item.selected)}`),
        ['c1:true'],
      )
      yield* view.controller.run('page.timeline.tool.toggle', { callId: 'c1' }, { _tag: 'human' })
      assert.deepEqual(view.model().threads.p1?.threadView.expanded, [])
    }),
  )

  it.effect('offers Find in thread on a focused thread, and the command opens the bar with its words', () =>
    Effect.gen(function* () {
      assert.isTrue(byId.has(WebCommands.id('thread.find')))
      const view = yield* driver(page({}))
      yield* view.controller.run(WebCommands.id('thread.find'), {}, { _tag: 'human' })
      assert.isTrue(view.model().threads.p1?.threadView.find.open, 'the bar opens in the focused thread')
      const typed = yield* view.controller.run(WebCommands.id('thread.find'), { query: 'watcher', kinds: ['user', 'agent', 'tools'] }, { _tag: 'human' })
      assert.strictEqual(typed.record.outcome, 'applied')
      assert.strictEqual(view.model().threads.p1?.threadView.find.query, 'watcher')
      assert.deepStrictEqual(view.model().threads.p1?.threadView.find.kinds, ['user', 'agent', 'tools'])
    }),
  )

  it.effect('shows and hides Status on the focused thread, and the frame says whether it is open', () =>
    Effect.gen(function* () {
      const id = WebCommands.id('thread.status')
      const view = yield* driver(page({}))
      const overlays = () => webUiSnapshot(view.model(), place, 1).overlays.map(overlay => overlay.id)
      yield* view.controller.run(id, {}, { _tag: 'human' })
      assert.isTrue(view.model().threads.p1?.status.open)
      assert.deepStrictEqual(overlays(), ['thread-status'])
      yield* view.controller.run(id, { open: true }, { _tag: 'human' })
      assert.isTrue(view.model().threads.p1?.status.open, 'asked to show it twice, it stays')
      yield* view.controller.run(id, {}, { _tag: 'human' })
      assert.isFalse(view.model().threads.p1?.status.open)
      assert.deepStrictEqual(overlays(), [])
    }),
  )

  it('sends the message the row under a long thread sends, so a driver reaches the same update', () => {
    assert.deepEqual(commandMessages('timeline.earlier', page({ earlier: 41 })), [
      ShellMessage.GotThreadsMessage({ key: 'p1', message: ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.ShowedEarlier() }) }),
    ])
  })
})
