// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { ThreadViewMessage } from '@notrecode/threads/web/thread-view-part'
import { Effect, type Schema } from 'effect'
import { pageActions } from '../src/web/shell-actions.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { ShellRead } from '../src/web/shell/shell-read.ts'
import { makeShellActions, makeShellUpdate, type ShellUpdate } from '../src/web/shell/shell-update.ts'
import { shellRegistry } from './fixtures/shell-root.ts'

/**
 * A plugin's view opens a thread with its text (`thread.open` with `draft`) on a page whose command chunk is not loaded
 * yet. The view sends one command, so nothing can be split: the thread opens and its message box holds the text once the
 * page can act, or nothing happens at all when the person went elsewhere first. A box that already holds text is kept.
 */

/** A view in the panel `instance` emitted `event`: its press is the sender of the command the event asks for. */
const emittedBy = (instance: string, event: Schema.Json) =>
  ShellMessage.GotPanelsMessage({ message: LayoutMessage.BodyEmitted({ instance, body: `slot:${instance}:x`, event }) })

const emitted = (event: Schema.Json) => emittedBy('settings', event)

const openWithText = (threadId: string, draft: string, newTab = true) =>
  emitted({ _tag: 'RunCommand', command: 'thread.open', input: { threadId, newTab, draft } })

/** A view in the thread list (`p2`) opens a thread, with a text or without one. */
const openFromList = (threadId: string, draft?: string) =>
  emittedBy('p2', { _tag: 'RunCommand', command: 'thread.open', input: draft === undefined ? { threadId, newTab: true } : { threadId, newTab: true, draft } })

/** Every thread tab's message box, as the page holds them. */
const drafts = (model: ShellModel): ReadonlyArray<string> => Object.values(model.threads).map(panel => panel.threadView.draft)

const send = (shell: ShellUpdate, model: ShellModel, ...messages: ReadonlyArray<ShellMessage>) =>
  messages.reduce((current, message) => shell.update(current, message).model, model)

/** A page whose command chunk is not loaded: the messages come first, then the chunk arrives and the page can act. */
const coldPage = (messages: ReadonlyArray<ShellMessage>, search = '', settingsInDialog = false) =>
  Effect.gen(function* () {
    const shellActions = makeShellActions(Effect.succeed(pageActions))
    const shell = makeShellUpdate({ registry: shellRegistry(), shellActions, dialogs: makeDialogHost() })
    const booted = shell.init(search).model
    const waiting = send(shell, settingsInDialog ? { ...booted, settingsOpensIn: 'overlay' } : booted, ...messages)
    yield* shellActions.load

    const ready = shell.update(waiting, ShellMessage.LoadedShellActions())
    return { model: ready.model, commands: ready.commands, shell, shellActions }
  })

describe('a view opens a thread with its text before the page commands are loaded', () => {
  it.effect('in a new tab: once they are, the thread is open and its box holds the text', () =>
    Effect.gen(function* () {
      const { model } = yield* coldPage([openWithText('tA', 'Plan the trip')])
      assert.strictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.strictEqual(model.threads[model.currentPanel]?.threadView.draft, 'Plan the trip')
      assert.isNull(model.pageRun)
    }),
  )

  it.effect('in the focused tab, without newTab: the thread replaces it and the box holds the text', () =>
    Effect.gen(function* () {
      const { model } = yield* coldPage([openWithText('tA', 'Plan the trip', false)], 'thread=tB')
      assert.strictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.strictEqual(model.threads[model.currentPanel]?.threadView.draft, 'Plan the trip')
    }),
  )

  it.effect('the text is in no other thread’s box when the thread cannot be opened', () =>
    Effect.gen(function* () {
      // The focused tab shows tB with an empty box; the open names a group the layout does not have.
      const open = emitted({
        _tag: 'RunCommand',
        command: 'thread.open',
        input: { threadId: 'tA', newTab: true, draft: 'Plan the trip', to: { _tag: 'Center', group: 'no-such-group' } },
      })
      const { model } = yield* coldPage([open], 'thread=tB')
      // The text may sit in tA's own box only: no other thread's box holds it.
      const others = Object.values(model.threads).filter(panel => panel.threadView.threadId !== 'tA')
      assert.isFalse(others.some(panel => panel.threadView.draft.includes('Plan the trip')))
    }),
  )

  it.effect('the person goes elsewhere while it waits: no thread opens and no text is written', () =>
    Effect.gen(function* () {
      // Settings opens as its dialog here: the place the page showed changes while the command waits.
      const { model } = yield* coldPage([openWithText('tA', 'Plan the trip'), ShellMessage.OpenedSettings()], '', true)
      assert.notStrictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.isFalse(drafts(model).some(text => text.includes('Plan the trip')))
      assert.isNull(model.pageRun)
    }),
  )

  it.effect('the person focuses another tab while it waits: no thread opens and no text is written', () =>
    Effect.gen(function* () {
      // The default layout's thread list (`p2`) is another panel of the page: showing it moves the place the command was sent in.
      const focusOther = ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p2' }) })
      const { model } = yield* coldPage([openWithText('tA', 'Plan the trip'), focusOther], 'thread=tB')
      assert.notStrictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.isFalse(drafts(model).some(text => text.includes('Plan the trip')))
      assert.isNull(model.pageRun)
    }),
  )

  it.effect('the person opens the palette while it waits: the view’s command is dropped, nothing is written', () =>
    Effect.gen(function* () {
      const { model } = yield* coldPage([openWithText('tA', 'Plan the trip'), ShellMessage.OpenedPalette({ from: 'key' })])
      assert.notStrictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.isFalse(drafts(model).some(text => text.includes('Plan the trip')))
      assert.isNull(model.pageRun)
    }),
  )

  it.effect('the person presses another page command while it waits: the view’s command is replaced, nothing is written', () =>
    Effect.gen(function* () {
      const pressed = ShellMessage.PressedCommand({ command: { id: 'page.thread.new', input: {} } })
      const { model } = yield* coldPage([openWithText('tA', 'Plan the trip'), pressed])
      assert.notStrictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.isFalse(drafts(model).some(text => text.includes('Plan the trip')))
    }),
  )

  it.effect('two views each open a thread with a text: the newest one wins as a whole, its text in its own thread', () =>
    Effect.gen(function* () {
      const { model } = yield* coldPage([openWithText('tA', 'first text'), openWithText('tB', 'second text')])
      assert.strictEqual(ShellRead.currentThreadId(model), 'tB')
      assert.strictEqual(model.threads[model.currentPanel]?.threadView.draft, 'second text')
      assert.isFalse(drafts(model).some(text => text.includes('first text')))
      assert.notInclude(
        Object.values(model.threads).map(panel => panel.threadView.threadId),
        'tA',
      )
    }),
  )

  it.effect('a thread open with a text is opened again with another: its box keeps the first text', () =>
    Effect.gen(function* () {
      const { model, shell } = yield* coldPage([openWithText('tA', 'first text')])
      const again = send(shell, model, openWithText('tA', 'second text'))
      assert.strictEqual(ShellRead.currentThreadId(again), 'tA')
      assert.strictEqual(again.threads[again.currentPanel]?.threadView.draft, 'first text')
      assert.isFalse(drafts(again).includes('second text'))
    }),
  )

  it.effect('a box the person typed into is left as it is when the thread is opened again with a text', () =>
    Effect.gen(function* () {
      const { model, shell } = yield* coldPage([openWithText('tA', 'first text')])
      const typed = ShellMessage.GotThreadsMessage({
        key: model.currentPanel,
        message: { _tag: 'GotThreadViewMessage', message: ThreadViewMessage.UpdatedDraft({ value: 'mine' }) },
      })
      const drafting = send(shell, model, typed)
      const again = send(shell, drafting, openWithText('tA', 'second text'))
      assert.strictEqual(again.threads[again.currentPanel]?.threadView.draft, 'mine', 'the person typed it')
      assert.isFalse(drafts(again).includes('second text'))
    }),
  )

  it.effect('a view sends thread.open without a draft and the focus lands on its panel while it waits: the thread opens', () =>
    Effect.gen(function* () {
      // The page settles by itself after a click on a list row: the focus moves to the panel the press came from.
      const focusSender = ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p2' }) })
      const { model } = yield* coldPage([openFromList('tA'), focusSender], 'thread=tB')
      assert.strictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.isNull(model.pageRun)
    }),
  )

  it.effect('a view sends thread.open with a draft and the focus lands on its panel while it waits: the thread opens with the text', () =>
    Effect.gen(function* () {
      const focusSender = ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p2' }) })
      const { model } = yield* coldPage([openFromList('tA', 'Plan the trip'), focusSender], 'thread=tB')
      assert.strictEqual(ShellRead.currentThreadId(model), 'tA')
      assert.strictEqual(model.threads[model.currentPanel]?.threadView.draft, 'Plan the trip')
      assert.isNull(model.pageRun)
    }),
  )
})
