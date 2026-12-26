import { documentVersion, type LayoutDocument } from '@notrecode/runtime-contracts/layout'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import { ThreadViewMessage } from '@notrecode/threads/web/thread-view-part'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Schema } from 'effect'
import { pageActions } from '../src/web/shell-actions.ts'
import { DrawnLayout } from '../src/web/shell/drawn-layout.ts'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellRead } from '../src/web/shell/shell-read.ts'
import { makeShellActions, makeShellUpdate, type ShellUpdate } from '../src/web/shell/shell-update.ts'
import { shellRegistry, shellUpdate } from './fixtures/shell-root.ts'
// @vitest-environment happy-dom

/**
 * New pressed right after a page reload (seen on a phone at 390 px): the press did nothing, or its thread opened without
 * the caret. The press is kept until the page can act on it, and the caret ends in the new thread's message box however
 * late that box is drawn.
 */

/** A stored arrangement: one thread tab. */
const oneThread = (title: string, threadId: string, panel: string): LayoutDocument => ({
  version: documentVersion,
  layout: {
    root: { _tag: 'Leaf', group: 'g1' },
    groups: { g1: { id: 'g1', panels: [panel], active: panel } },
    panels: { [panel]: { id: panel, kind: 'thread', params: { threadId }, title } },
    floating: [],
    active: 'g1',
    maximized: null,
    seq: 9,
  },
  states: {},
})

/** This device's copy of the layout for one test, forgotten after it. */
const withCopy = (document: LayoutDocument | null) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      DrawnLayout.atBoot.key = document === null ? '' : 'scene'
      DrawnLayout.atBoot.document = document
    }),
    () => Effect.sync(() => DrawnLayout.clear()),
  )

const pressNew = ShellMessage.RanQuickAction({ action: 'new-thread' })
const answer = (document: LayoutDocument) => ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document, notice: '' }) })
const typed = (model: ShellModel, value: string) =>
  ShellMessage.GotThreadsMessage({ key: model.currentPanel, message: { _tag: 'GotThreadViewMessage', message: ThreadViewMessage.UpdatedDraft({ value }) } })
const titles = (model: ShellModel) => Object.values(model.panels.layout.panels).map(panel => panel.title)
const shownThread = (model: ShellModel) => {
  const panel = ShellRead.focusedPanel(model.panels.layout)
  return panel === undefined ? undefined : ShellLayout.threadOf(panel)
}
const send = (shell: ShellUpdate, model: ShellModel, ...messages: ReadonlyArray<ShellMessage>) =>
  messages.reduce((current, message) => shell.update(current, message).model, model)

describe('New pressed right after a reload', () => {
  it.effect('before the stored layout answered: the stored tabs come back, with the new thread and its text over them', () =>
    Effect.gen(function* () {
      yield* withCopy(null)
      const shell = shellUpdate()
      const pressed = send(shell, shell.init('').model, pressNew)
      const written = send(shell, pressed, typed(pressed, 'Plan the trip'))
      const answered = send(shell, written, answer(oneThread('Stored thread', 't8', 'p7')))
      assert.include(titles(answered), 'Stored thread', 'the press did not replace the stored layout')
      assert.strictEqual(shownThread(answered), '', 'the new thread is what the page shows')
      assert.strictEqual(answered.threads[answered.currentPanel]?.threadView.draft, 'Plan the trip')
    }),
  )

  it.effect('on the copy of the layout, when another arrangement answers: the new thread opens on that one', () =>
    Effect.gen(function* () {
      yield* withCopy(oneThread('Cached thread', 't7', 'p1'))
      const shell = shellUpdate()
      const answered = send(shell, shell.init('').model, pressNew, answer(oneThread('Stored thread', 't8', 'p7')))
      assert.include(titles(answered), 'Stored thread')
      assert.notInclude(titles(answered), 'Cached thread')
      assert.strictEqual(shownThread(answered), '')
    }),
  )

  it.effect('a person who went back to a thread before the answer is not sent to the new one', () =>
    Effect.gen(function* () {
      yield* withCopy(oneThread('Cached thread', 't7', 'p1'))
      const shell = shellUpdate()
      const back = ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p1' }) })
      const answered = send(shell, shell.init('').model, pressNew, back, answer(oneThread('Stored thread', 't8', 'p7')))
      assert.strictEqual(shownThread(answered), 't8')
    }),
  )

  it.live('the caret goes to the message box of the tab it opened, however late that box is drawn', () =>
    Effect.gen(function* () {
      yield* withCopy(oneThread('Cached thread', 't7', 'p1'))
      const shell = shellUpdate()
      const pressed = shell.update(shell.init('').model, pressNew)
      const panel = pressed.model.currentPanel
      assert.notStrictEqual(panel, 'p1', 'the new thread has a tab of its own')
      const host = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const element = document.createElement('div')
          // The old tab's box is there already: the caret is not for it.
          element.innerHTML = `<div data-wb-body="p1"><div data-part="thread-main"><textarea id="message-draft"></textarea></div></div><div data-wb-body="${panel}"><div data-part="thread-main"></div></div>`
          document.body.append(element)
          return element
        }),
        element => Effect.sync(() => element.remove()),
      )
      const command = pressed.commands.findLast(each => each.name === 'FocusOnceDrawn' || each.name === 'MoveFocus')
      if (command?._tag !== 'Effect') return assert.fail('the press moves the caret')
      // SAFETY: both commands only read and focus this document, so they need none of the services the shell's others name.
      const moving = yield* Effect.forkChild(command.effect as Effect.Effect<unknown>)
      yield* Effect.yieldNow
      const box = document.createElement('textarea')
      box.id = 'message-draft'
      host.querySelector(`[data-wb-body="${panel}"] [data-part="thread-main"]`)?.append(box)
      yield* Fiber.join(moving)
      assert.strictEqual(document.activeElement, box)
    }),
  )

  it.effect('a plugin’s command on the button is kept until its plugin is here, then runs once', () =>
    Effect.gen(function* () {
      yield* withCopy(null)
      const shellActions = makeShellActions(Effect.succeed(pageActions))
      const shell = makeShellUpdate({ registry: shellRegistry(), shellActions, dialogs: makeDialogHost() })
      const booted = shell.init('').model
      const action = 'page.backlog.compose'
      const bound: ShellModel = { ...booted, quickActions: { ...booted.quickActions, bound: [action], last: action } }
      const pressed = send(shell, bound, ShellMessage.RanQuickAction({ action }))
      yield* shellActions.load
      const actionsIn = send(shell, pressed, ShellMessage.LoadedShellActions())
      assert.isFalse(actionsIn.palette.open, 'not here yet is not unknown')

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          pageRegistry.registerPageCommand({
            _tag: 'PageCommand',
            plugin: 'backlog',
            id: action,
            title: 'New backlog item',
            description: 'Open the board with its composer.',
            input: PageCommands.input(Schema.Struct({})),
            authority: 'human',
            run: { _tag: 'PageEvent', event: 'notre:backlog.compose', input: {} },
          }),
        ),
        remove => Effect.sync(remove),
      )
      const ready = ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['backlog'] })
      const ran = shell.update(actionsIn, ready)
      assert.include(
        ran.commands.map(command => command.name),
        'DispatchPageEvent',
      )
      assert.isNull(ran.model.pageRun)
      assert.notInclude(
        shell.update(ran.model, ready).commands.map(command => command.name),
        'DispatchPageEvent',
      )
    }),
  )
})
