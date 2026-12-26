// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { ShellRead } from '../src/web/shell/shell-read.ts'
import { OpenSideChat, sideChatColumnKey, SideChatKey } from '../src/web/shell/side-chat-state.ts'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, until } from './fixtures/shell-root.ts'

/** A side chat drawn beside its thread: the thread's own view twice, told apart by their bars, their ids and one line.
 * No operation answers here, so both views show the same error: parts of one kind on one page, each under its own key. */
describe('a side chat beside its thread', () => {
  const chat = OpenSideChat.make({ main: 'tA', threadId: 's1', after: 4, at: 1_796_490_000_000, leftOut: true, title: 'Why two retries?' })

  const opened = Effect.gen(function* () {
    globalThis.localStorage.removeItem(sideChatColumnKey)
    const page = yield* bootShell()
    yield* appeared(page.element, '#thread-title')
    page.root.send(ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['side-chat'] }))
    page.root.send(ShellMessage.RequestedThreadPanel({ request: { threadId: 'tA', title: 'Fix login', newTab: false, panel: '' } }))
    yield* appeared(page.element, '[data-thread-panel="tA"]')
    page.root.send(ShellMessage.OpenedSideChat({ chat, draft: '', send: false }))
    const side = yield* appeared(page.element, '[data-part="side-chat"] [data-thread-panel="s1"]')
    const column = side.closest('[data-part="side-chat"]')
    assert.isNotNull(column)

    return { page, column: column ?? side }
  })

  it.effect('names itself, says what it knows, and offers its bar in place of the tab’s own controls', () =>
    Effect.gen(function* () {
      const { page, column } = yield* opened
      assert.strictEqual(column.getAttribute('aria-label'), 'Side chat')
      assert.strictEqual(column.querySelector('h2')?.textContent, 'Side chat')
      assert.strictEqual(column.querySelector('[data-part="side-label"]')?.textContent, 'Main thread: Fix login')
      const line = yield* appeared(page.element, '[data-part="side-chat-shared"]')
      assert.match(line.textContent ?? '', /^Knows the main thread up to .+, without the step that was running/u)
      assert.include(line.textContent ?? '', 'Show history')
      const bar = yield* appeared(page.element, '[data-part="side-chat-bar"]')
      assert.deepStrictEqual(
        [...bar.querySelectorAll('button')].map(button => button.getAttribute('aria-label')),
        ['Other side chats', 'Side chat actions', 'Close side chat'],
      )
      assert.isNull(column.querySelector('[data-part="thread-launchers"]'), 'the panels open for its thread, not for it')
      const toggle = page.element.querySelector('[data-side-chat-toggle]')
      assert.strictEqual(toggle?.getAttribute('aria-pressed'), 'true')
    }).pipe(Effect.scoped),
  )

  it.effect('leaves no id on the page twice, whichever of the two has the cursor', () =>
    Effect.gen(function* () {
      const { page } = yield* opened
      const twice = () => {
        const ids = [...page.element.querySelectorAll('[id]')].map(element => element.id)
        return ids.filter((id, index) => ids.indexOf(id) !== index)
      }
      // The message box and the messages take the new ids with the draw after the one that moved the cursor.
      yield* appeared(page.element, '[data-thread-panel="s1"] #message-draft')
      yield* appeared(page.element, '[data-thread-panel="tA"] [id^="message-draft--"]')
      yield* until(page.element, () => twice().length === 0)
      const tab = ShellRead.currentTab(page.model())
      page.root.send(ShellMessage.MovedToThreadView({ key: tab }))
      yield* until(page.element, () => page.element.querySelector(`[data-part="side-chat"] #thread-title`) === null)
      yield* appeared(page.element, '[data-thread-panel="tA"] #message-draft')
      yield* until(page.element, () => twice().length === 0)
    }).pipe(Effect.scoped),
  )

  it.effect('its ✕ closes it and the thread has the tab to itself again', () =>
    Effect.gen(function* () {
      const { page } = yield* opened
      const close = yield* appeared(page.element, '[data-part="side-chat-bar"] [aria-label="Close side chat"]')
      if (close instanceof HTMLElement) close.click()
      yield* until(page.element, () => page.element.querySelector('[data-part="side-chat"]') === null)
      assert.isNotNull(page.element.querySelector('[data-thread-panel="tA"]'))
      assert.isUndefined(page.model().threads[SideChatKey.of(ShellRead.currentTab(page.model()))])
    }).pipe(Effect.scoped),
  )
})
