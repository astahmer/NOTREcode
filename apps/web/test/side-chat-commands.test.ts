// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import type { ComposerCommand } from '@notrecode/runtime-contracts/ui-contribution'
import { type Message, ThreadTitles } from '@notrecode/threads/contracts'
import { ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { ThreadViewMessage, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { WebItems, webPlaceOf, webUiSnapshot } from '../src/web/ui-control/snapshot.ts'
import { pageRegistry as viewRegistry } from '@notrecode/web-plugin/page-registry'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { ShellRead } from '../src/web/shell/shell-read.ts'
import { OpenSideChat, SideChatKey, sideChatLabel } from '../src/web/shell/side-chat-state.ts'
import { commandMessages, shellUpdate } from './fixtures/shell-root.ts'

/** The typed commands every way to a side chat runs: its keys, its bar, the header's button, the palette, `/btw`. */

const shell = shellUpdate()
const applied = (model: ShellModel, ...messages: ReadonlyArray<ShellMessage>): ShellModel =>
  messages.reduce((current, message) => shell.update(current, message).model, model)

const main = 'tA'
const chat = OpenSideChat.make({ main, threadId: 's1', after: 4, at: 1, leftOut: false, title: 'A question' })

/** One tab showing thread `tA`, the side chat plugin on. */
const withThread = (): ShellModel => {
  const boot: ShellModel = { ...shell.init('').model, pluginsLoaded: true, enabledPlugins: ['side-chat'] }
  const open = LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: main, title: 'A' } })
  return applied(boot, ShellMessage.GotPanelsMessage({ message: open }), ShellMessage.SyncedThreadPanels())
}
const withSide = () => applied(withThread(), ShellMessage.OpenedSideChat({ chat, draft: '', send: false }))
const ask = (more: Partial<{ side: string; fresh: boolean; draft: string; send: boolean }>) =>
  ShellMessage.AskedSideChat({ main, side: '', fresh: false, draft: '', send: false, ...more })
const refused = (name: string, model: ShellModel, input = {}) => {
  try {
    commandMessages(name, model, input)
  } catch (error) {
    return error instanceof Error ? error.message : ''
  }
  return ''
}

describe('the side chat’s page commands', () => {
  it('the key opens the latest one, then moves the cursor between the two', () => {
    assert.deepStrictEqual(commandMessages('thread.side.focus', withThread()), [ask({})])
    const open = withSide()
    const tab = ShellRead.currentTab(open)
    assert.deepStrictEqual(commandMessages('thread.side.focus', open), [ShellMessage.MovedToThreadView({ key: tab })])
    const back = applied(open, ShellMessage.MovedToThreadView({ key: tab }))
    assert.deepStrictEqual(commandMessages('thread.side.focus', back), [ShellMessage.MovedToThreadView({ key: SideChatKey.of(tab) })])
  })

  it('the thread’s message box is never the side chat’s, also before the next draw gives the ids back', () => {
    const open = withSide()
    const tab = ShellRead.currentTab(open)
    const place = document.createElement('div')
    place.innerHTML = `<div data-wb-body="${tab}"><div data-part="thread-main"><textarea id="message-draft-main"></textarea></div><aside data-part="side-chat" data-wb-body="${SideChatKey.of(tab)}"><textarea id="message-draft"></textarea></aside></div>`
    const inSide = place.querySelector(ShellRead.inCurrent(open, '#message-draft'))
    assert.strictEqual(inSide?.closest('aside')?.getAttribute('data-wb-body'), SideChatKey.of(tab))
    const back = applied(open, ShellMessage.MovedToThreadView({ key: tab }))
    assert.isNull(place.querySelector(ShellRead.inCurrent(back, '#message-draft')))
    for (const [box, id] of [
      ['aside textarea', 'message-draft-side'],
      ['[data-part="thread-main"] textarea', 'message-draft'],
    ] as const)
      place.querySelector(box)?.setAttribute('id', id)
    assert.isNull(place.querySelector(ShellRead.inCurrent(back, '#message-draft'))?.closest('aside'))
    assert.isNotNull(place.querySelector(ShellRead.inCurrent(back, '#message-draft')))
  })

  it('a question always starts a new one and is sent; without one the open side chat only takes the cursor', () => {
    const open = withSide()
    assert.deepStrictEqual(commandMessages('thread.side.open', open, { question: ' And why? ' }), [ask({ fresh: true, draft: 'And why?', send: true })])
    assert.deepStrictEqual(commandMessages('thread.side.open', open), [ShellMessage.MovedToThreadView({ key: open.currentPanel })])
    assert.deepStrictEqual(commandMessages('thread.side.open', open, { side: 's2' }), [ask({ side: 's2' })])
    assert.include(refused('thread.side.open', open, { side: 's2', new: true }), 'not both')
  })

  it('takes the draft along only when asked to', () => {
    const typed = applied(withSide())
    const key = typed.currentPanel
    const item = typed.threads[key]
    if (item === undefined) throw new Error('the side chat has a live view')
    const drafted = { ...typed, threads: { ...typed.threads, [key]: { ...item, threadView: { ...item.threadView, draft: 'Half a question' } } } }
    assert.deepStrictEqual(commandMessages('thread.side.open', drafted, { new: true, keepDraft: true }), [ask({ fresh: true, draft: 'Half a question' })])
    assert.deepStrictEqual(commandMessages('thread.side.open', drafted, { new: true }), [ask({ fresh: true })])
  })

  it('the header’s button shows and hides it, and closing, discarding and the shared messages need one open', () => {
    assert.deepStrictEqual(commandMessages('thread.side.toggle', withThread(), { threadId: main }), [ask({})])
    const open = withSide()
    assert.deepStrictEqual(commandMessages('thread.side.toggle', open, { threadId: main }), [ShellMessage.ClosedSideChat({ main, side: 's1' })])
    assert.deepStrictEqual(commandMessages('thread.side.close', open), [ShellMessage.ClosedSideChat({ main, side: 's1' })])
    assert.deepStrictEqual(commandMessages('thread.side.discard', open), [ShellMessage.DiscardedSideChat({ main, side: 's1' })])
    const whole = applied(open, ...commandMessages('thread.side.history', open, { shown: true }))
    assert.strictEqual(whole.threads[open.currentPanel]?.threadView.after, 0)
    assert.strictEqual(applied(whole, ...commandMessages('thread.side.history', whole, { shown: false })).threads[open.currentPanel]?.threadView.after, 4)
    for (const name of ['thread.side.close', 'thread.side.discard', 'thread.side.rename'])
      assert.include(refused(name, withThread()), 'page.thread.side.open opens one', name)
  })

  it('says what to do where there is no side chat to have: a new thread, a thread in no tab, the plugin off', () => {
    const blank: ShellModel = applied({ ...shell.init('').model, pluginsLoaded: true, enabledPlugins: ['side-chat'] }, ShellMessage.SyncedThreadPanels())
    assert.include(refused('thread.side.open', blank), 'send its first message')
    assert.include(refused('thread.side.open', withThread(), { threadId: 'tZ' }), 'page.thread.open')
    assert.include(refused('thread.side.open', { ...withThread(), enabledPlugins: [] }), 'Side chats')
  })

  it('is read as part of its thread’s tab, never as a tab of its own', () => {
    const open = withSide()
    const tab = ShellRead.currentTab(open)
    const frame = webUiSnapshot(open, webPlaceOf('http://127.0.0.1:1/threads?thread=tA'), 1)
    assert.deepStrictEqual(
      frame.items.filter(item => item.list === WebItems.tabs).map(item => [item.id, item.selected]),
      ShellRead.threadPanelsOf(open.panels.layout).map(panel => [panel.id, panel.id === tab]),
    )
    assert.strictEqual(frame.focus, tab)
  })
})

describe('a side chat’s name', () => {
  it('is asked for once the chat was asked something, and no longer once it has one', () => {
    const unnamed = OpenSideChat.make({ ...chat, title: sideChatLabel })
    const open = applied(withThread(), ShellMessage.OpenedSideChat({ chat: unnamed, draft: '', send: false }))
    assert.strictEqual(ShellRead.unnamedSides(open), '', 'nothing was asked yet: there is no name to read')
    const item = open.threads[open.currentPanel]
    if (item === undefined) throw new Error('the side chat has a live view')
    const ownSend = { after: 4, text: 'Why two retries?', files: [], key: 'k1', posted: true }
    const asked: ShellModel = { ...open, threads: { ...open.threads, [open.currentPanel]: { ...item, threadView: { ...item.threadView, ownSend } } } }
    assert.notStrictEqual(ShellRead.unnamedSides(asked), '')
    const named = applied(asked, ShellMessage.NamedSideChat({ threadId: 's1', title: 'Why two retries' }))
    assert.strictEqual(ShellRead.unnamedSides(named), '')
    assert.strictEqual(named.sideChats.open[0]?.title, 'Why two retries')
    assert.strictEqual(
      applied(named, ShellMessage.NamedSideChat({ threadId: 'gone', title: 'Late' })).sideChats,
      named.sideChats,
      'a chat closed since then keeps out',
    )
  })
})

describe('the title in a side chat’s bar', () => {
  const said = (seq: number, text: string): Message => ({
    id: `m${String(seq)}`,
    thread: 's1',
    seq,
    parts: [{ _tag: 'Text', text }],
    author: { id: 'local', kind: 'human', installation: null },
    onBehalfOf: null,
    correlationId: `c${String(seq)}`,
    at: seq,
  })
  const named = (title: string, messages: ReadonlyArray<Message>): boolean => {
    const open = withSide()
    const key = SideChatKey.of(ShellRead.currentTab(open).replace(/-side$/u, ''))
    const item = open.threads[key]
    if (item === undefined) throw new Error('no side chat')
    return ThreadPanelPart.titleAdds({ ...item, threadView: { ...item.threadView, messages } }, { title, after: chat.after })
  }

  it('is shown when the messages do not say it already', () => {
    const shared = said(4, 'Why does it wake twice?')
    const long = `Which sweep reads first ${'and why '.repeat(12)}?`
    assert.isFalse(named('Which sweep?', []), 'its messages are still being read')
    assert.isFalse(named('Which sweep?', [shared, said(5, 'Which sweep?'), said(7, 'And then?')]), 'its first question is on the page')
    assert.isFalse(named(ThreadTitles.fromMessage(long), [said(5, long)]), 'a long question gives a cut title')
    assert.isTrue(named('Sweep order', [shared, said(5, 'Which sweep?')]), 'a person renamed it')
    assert.isTrue(named('Which sweep?', [said(205, 'And then?')]), 'its first question is above the loaded messages')
  })
})

describe('a command that takes words, sent from the message box', () => {
  const btw: ComposerCommand = {
    _tag: 'ComposerCommand',
    plugin: 'side-chat',
    id: 'side-chat.btw',
    slash: 'btw',
    title: 'Ask a side question',
    icon: 'chat',
    section: 'thread',
    run: { _tag: 'Page', command: 'page.thread.side.open', input: {} },
    words: 'question',
  }
  const sent = (draft: string, message: ThreadViewMessage = ThreadViewMessage.Submitted({})) => {
    const model = withThread()
    const item = model.threads[model.currentPanel]
    if (item === undefined) throw new Error('the thread has a live view')
    const step = ThreadViewPart.update({ ...item.threadView, draft }, message)
    return {
      draft: step.model.draft,
      runs: step.commands.flatMap(command => (command._tag !== 'Interrupt' && command.name === 'RunTypedCommand' ? [command.args] : [])),
    }
  }

  it('runs with the words in place of posting them, over any number of lines and while a turn runs', () => {
    const remove = pageRegistry.registerComposerCommand(btw)
    // Another file in this worker may have named a registry of its own.
    const release = viewRegistry.provide({ ...viewRegistry.of(), composerCommand: pageRegistry.composerCommand })
    try {
      const run = { command: { id: 'page.thread.side.open', input: { question: 'why two\nretries?' } } }
      assert.deepStrictEqual(sent('/btw why two\nretries?'), { draft: '', runs: [run] })
      assert.deepStrictEqual(sent('/btw why two\nretries?', ThreadViewMessage.SubmittedNow()).runs, [run])
      assert.deepStrictEqual(sent('what does /btw do').runs, [], 'only a message that starts with it')
      assert.deepStrictEqual(sent('/other words').runs, [])
      remove()
      assert.deepStrictEqual(sent('/btw why?').runs, [], 'with its plugin off it is a message like any other')
    } finally {
      remove()
      release()
    }
  })
})
