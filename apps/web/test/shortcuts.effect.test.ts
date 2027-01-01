// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { BrowserHost } from '@effect/ui/html'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import '@notrecode/web-plugin/testing-popover-api'
import { Effect, FileSystem, Path } from 'effect'
import { bindingOf, listsBinding, shortcutGroups } from '../src/web/views/shortcuts-list.ts'
import { ChromeParts, ShortcutsMessage } from '../src/web/shell/chrome-parts.ts'
import { Shortcuts, ShortcutsEvents } from '../src/web/views/shortcuts-component.ts'
import { appeared } from '@notrecode/web-testing/appeared'

/**
 * The `?` shortcut sheet (`plans/onboarding.md`, chunk G): the bindings the shell really answers, grouped and
 * searchable; Escape or Close closes it. The drift case reads the shell's key handlers and fails when the sheet misses
 * one, so the list is derived from the handlers instead of drifting beside them (the shell's own keys are in
 * `shell/shell-subscriptions.ts`, the sheet's `?` in `shell/chrome-parts.ts`).
 */

const group = (title: string) => Locator.attr('data-shortcut-group', title)
const row = (binding: string) => Locator.attr('data-shortcut', binding)
const close = () => Locator.attr('id', 'shortcuts-close')
const search = () => Locator.attr('id', 'shortcuts-search')

/** The handler literals the sheet's rows rest on: a changed key in any of them fails the drift case below. */
const handlers: ReadonlyArray<{ readonly file: string; readonly binding: string; readonly source: string }> = [
  { file: 'shell/shell-subscriptions.ts', binding: 'Mod+K', source: "plainMod && (event.key.toLowerCase() === 'k'" },
  { file: 'shell/shell-subscriptions.ts', binding: 'Mod+F', source: 'such as Mod+F for' },
  { file: 'ui-control/key-bindings.ts', binding: 'Mod+Alt+I', source: "keys: 'Mod+Alt+I'" },
  { file: 'ui-control/key-bindings.ts', binding: 'Mod+Alt+S', source: "keys: 'Mod+Alt+S'" },
  { file: 'ui-control/key-bindings.ts', binding: 'Mod+Alt+Shift+S', source: "keys: 'Mod+Alt+Shift+S'" },
  { file: 'shell/shell-subscriptions.ts', binding: 'Mod+.', source: "event.key === '.' && !open.palette" },
  { file: 'shell/shell-subscriptions.ts', binding: 'Escape', source: "event.key === 'Escape'" },
  { file: 'shell/chrome-parts.ts', binding: '?', source: "event.key === '?'" },
  { file: 'shell/shell-subscriptions.ts', binding: '/', source: "event.key === '/' && !isMod(event) && !event.altKey && !editable(event.target)" },
  { file: 'shell/shell-subscriptions.ts', binding: 'Alt+ArrowUp', source: "(event.key === 'ArrowUp' || event.key === 'ArrowDown')" },
  { file: 'shell/shell-subscriptions.ts', binding: 'Alt+ArrowDown', source: "(event.key === 'ArrowUp' || event.key === 'ArrowDown')" },
  // Replay's keys answer only while the focused thread replays: the listener sends them then, and the frame-scoped
  // bindings in `WebCommands.keys` pick the command.
  { file: 'shell/shell-subscriptions.ts', binding: ',', source: "open.replay && (event.key === ',' || event.key === '.')" },
  { file: 'shell/shell-subscriptions.ts', binding: '.', source: "open.replay && (event.key === ',' || event.key === '.')" },
  { file: 'shell/shell-subscriptions.ts', binding: 'Escape', source: "open.replay && event.key === 'Escape'" },
  // A sequence, not a chord: the two keys are read one after the other, so the row names the second key's table.
  { file: 'shell/key-sequence.ts', binding: 'G N', source: "sequenceKeys: ReadonlyArray<string> = ['N', 'S', 'M']" },
  { file: 'shell/key-sequence.ts', binding: 'G S', source: "sequenceKeys: ReadonlyArray<string> = ['N', 'S', 'M']" },
  { file: 'shell/key-sequence.ts', binding: 'G M', source: "sequenceKeys: ReadonlyArray<string> = ['N', 'S', 'M']" },
  { file: '../../../../plugins/threads/src/ui/composer-component.ts', binding: 'Enter', source: "key !== 'Enter'" },
  // `/` on an empty composer opens the command list; typed mid-sentence it stays a slash.
  { file: '../../../../plugins/threads/src/ui/composer-component.ts', binding: 'Shift+Enter', source: 'shift || alt' },
  { file: '../../../../plugins/threads/src/ui/composer-component.ts', binding: 'Alt+Enter', source: "key === 'Enter' && alt && !shift && facts.busy" },
  { file: '../../../../plugins/threads/src/ui/composer-component.ts', binding: 'Mod+Enter', source: 'meta || ctrl' },
  // The message box's suggestion keys, which answer only while an offer is drawn.
  { file: '../../../../packages/runtime-contracts/src/composer-suggestions.ts', binding: 'Tab', source: "press.key === 'Tab'" },
  { file: '../../../../packages/runtime-contracts/src/composer-suggestions.ts', binding: 'Mod+ArrowRight', source: "press.key === 'ArrowRight' && press.ctrl !== press.meta" },
  { file: '../../../../packages/runtime-contracts/src/composer-suggestions.ts', binding: 'Escape', source: "press.key === 'Escape'" },
  { file: 'views/palette-component.ts', binding: 'ArrowDown', source: "key === 'ArrowDown'" },
  { file: 'views/palette-component.ts', binding: 'ArrowUp', source: "key === 'ArrowUp'" },
  { file: 'views/palette-component.ts', binding: 'Enter', source: "key === 'Enter'" },
  { file: 'views/palette-component.ts', binding: 'Escape', source: "key === 'Escape'" },
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'Mod+Enter', source: 'meta || ctrl' },
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'Escape', source: "key === 'Escape'" },
  // The thread list's own keys (Linear's list keys, DSH's row keys): they act on the focused row, no page command.
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'J', source: "key === 'ArrowDown' || lower === 'j'" },
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'K', source: "key === 'ArrowUp' || lower === 'k'" },
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'Home', source: "key === 'Home'" },
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'End', source: "key === 'End'" },
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'P', source: "p: facts?.pinned === true ? 'unpin' : 'pin'" },
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'E', source: "e: facts?.done === true ? 'undone' : 'done'" },
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'H', source: "h: 'snooze-hour'" },
  { file: '../../../../plugins/threads/src/ui/thread-list.ts', binding: 'U', source: "u: 'unread'" },
]

describe('the shortcut sheet', () => {
  it('the shell opens and closes the sheet, and its list is data', () => {
    const opened = ChromeParts.shortcutsUpdate({ open: false, from: '' }, ShortcutsMessage.Toggled({ from: 'open-settings' }))
    assert.isTrue(opened.open)
    // The control `?` was pressed on outlives the close, so the shell can give the focus back to it.
    assert.deepStrictEqual(ChromeParts.shortcutsUpdate(opened, ShortcutsMessage.Closed()), { open: false, from: 'open-settings' })
    assert.deepStrictEqual(ChromeParts.shortcutsUpdate(opened, ShortcutsMessage.Toggled({ from: '' })), { open: false, from: 'open-settings' })
    assert.deepStrictEqual(ChromeParts.shortcutsUpdate({ open: false, from: 'open-settings' }, ShortcutsMessage.Opened()), { open: true, from: '' })
    assert.isAtLeast(shortcutGroups.length, 2)
  })

  it.effect('scene: every group and binding the shell answers is listed, the modifier named for the platform', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Shortcuts, {})
      const palette = yield* Effect.promise(() => Promise.resolve(globalThis.navigator?.platform ?? ''))
      const mod = /mac|iphone|ipad/iu.test(palette) ? '⌘' : 'Ctrl'
      s.expect(Locator.attr('id', 'shortcuts-title'))
        .toHaveText('Keyboard shortcuts')
        .expect(group('Anywhere'))
        .toExist()
        .expect(row('Mod+K'))
        .toHaveText(`${mod}+KOpen the command palette`)
        .expect(group('Composer'))
        .toExist()
        .expect(row('Shift+Enter'))
        .toHaveText(/Start a new line/u)
        .expect(group('Palette and pickers'))
        .toExist()
        .expect(row('ArrowUp'))
        .toHaveText(/Move up through the rows/u)
        .expect(row('ArrowDown'))
        .toHaveText(/Move down through the rows/u)
        // Linear's list keys on the thread list, where only the palette answered the arrows before.
        .expect(group('Thread list'))
        .toExist()
        .expect(row('J'))
        .toHaveText(/Next thread in the list/u)
        .expect(row('K'))
        .toHaveText(/Previous thread in the list/u)
        .expect(row('P'))
        .toHaveText(/Pin or unpin/u)
        // A sequence reads as the two keys in turn, so nobody presses G and N together and expects a thread.
        .expect(group('Go to'))
        .toExist()
        .expect(row('G N'))
        .toHaveText('G then NStart a new thread')
        .expect(row('G S'))
        .toHaveText('G then SOpen Settings')
        .expect(row('G M'))
        .toHaveText('G then MOpen the list of your messages')
    }),
  )

  it.effect('scene: the filter narrows the groups, and a query that matches nothing says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Shortcuts, {})
      // `steer` is in one action only: the filter narrows to the group that carries it.
      s.fire(search(), 'input', { value: 'steer' })
        .expect(group('Composer'))
        .toExist()
        .expect(group('Anywhere'))
        .toBeAbsent()
        .expect(group('Palette and pickers'))
        .toBeAbsent()
        // A command id is searchable too: the filter finds the row to copy it from.
        .fire(search(), 'input', { value: 'page.composer.queue' })
        .expect(group('Composer'))
        .toExist()
        .expect(group('Anywhere'))
        .toBeAbsent()
        .fire(search(), 'input', { value: 'zzz' })
        .expect(Locator.attr('id', 'shortcuts-empty'))
        .toHaveText('No shortcut matches.')
        .expect(Locator.attr('id', 'shortcuts-groups'))
        .toBeAbsent()
        .expect(search())
        .toHaveAttribute('aria-label', 'Filter shortcuts')
    }),
  )

  it.effect('scene: Close and Escape both tell the shell the sheet is closed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Shortcuts, {})
      s.expect(close()).toExist()
      s.childEmit(Dialog, 'shortcuts-dialog', DialogEvents.RequestedClose({ reason: 'close-press' })).emitted(ShortcutsEvents.Closed())
      s.childEmit(Dialog, 'shortcuts-dialog', DialogEvents.RequestedClose({ reason: 'escape-key' })).emitted(ShortcutsEvents.Closed())
      // The backdrop closes it too, as every dialog in the app does.
      s.expect(Locator.attr('data-shortcuts-backdrop', ''))
        .toExist()
        .childEmit(Dialog, 'shortcuts-dialog', DialogEvents.RequestedClose({ reason: 'outside-press' }))
        .emitted(ShortcutsEvents.Closed())
      s.fire(search(), 'input', { value: 'enter' }).expect(Locator.attr('data-shortcut', 'Enter')).toExist()
    }),
  )

  it.effect('the sheet takes the focus into its filter as it opens, as a modal dialog must', () =>
    Effect.gen(function* () {
      const launcher = document.body.appendChild(document.createElement('button'))
      launcher.id = 'sheet-launcher'
      yield* Effect.addFinalizer(() => Effect.sync(() => launcher.remove()))
      const host = document.body.appendChild(document.createElement('div'))
      yield* Effect.addFinalizer(() => Effect.sync(() => host.remove()))
      launcher.focus()
      const focusedSearch = Effect.callback<void>(resume => {
        const check = () => {
          if (document.activeElement?.id === 'shortcuts-search') resume(Effect.void)
        }
        document.addEventListener('focusin', check)
        check()
        return Effect.sync(() => document.removeEventListener('focusin', check))
      })
      yield* BrowserHost.mountEffect(Shortcuts, {}, host, { head: false })
      yield* appeared(host, '[data-shortcuts-sheet]')
      yield* focusedSearch
      assert.strictEqual(document.activeElement?.id, 'shortcuts-search', 'a modal sheet holds the focus, in its filter')
    }).pipe(Effect.scoped),
  )

  it.effect('Tab past either end of the sheet wraps inside it, never onto the page behind the modal', () =>
    Effect.gen(function* () {
      const host = document.body.appendChild(document.createElement('div'))
      yield* Effect.addFinalizer(() => Effect.sync(() => host.remove()))
      const focusedOn = (id: string) =>
        Effect.callback<void>(resume => {
          const check = () => {
            if (document.activeElement?.id === id) resume(Effect.void)
          }
          document.addEventListener('focusin', check)
          check()
          return Effect.sync(() => document.removeEventListener('focusin', check))
        })
      yield* BrowserHost.mountEffect(Shortcuts, {}, host, { head: false })
      yield* appeared(host, '[data-shortcuts-sheet]')
      yield* focusedOn('shortcuts-search')
      const tab = (shiftKey: boolean) =>
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }))
      // The filter is the last stop: Tab from it wraps to Close, the first; Shift+Tab from Close wraps back to the filter.
      tab(false)
      yield* focusedOn('shortcuts-close')
      tab(true)
      yield* focusedOn('shortcuts-search')
      assert.isTrue(host.querySelector('[data-shortcuts-sheet]')?.contains(document.activeElement), 'focus stays inside the sheet')
    }).pipe(Effect.scoped),
  )

  it.layer(NodeServices.layer)(it => {
    it.effect('the sheet lists the shell’s real bindings, and no row names a key no handler answers', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const web = path.join(import.meta.dirname, '..', 'src', 'web')
        // Declared: each handler literal exists in the view it belongs to, and its binding is on the sheet.
        const sources = new Map<string, string>()
        for (const handler of handlers) {
          const source = sources.get(handler.file) ?? (yield* fs.readFileString(path.join(web, handler.file)))
          sources.set(handler.file, source)
          assert.include(source, handler.source, `${handler.file} still binds ${handler.binding}`)
          assert.isTrue(listsBinding(handler.binding), `the sheet lists ${handler.binding}, which ${handler.file} binds`)
        }
        // Nothing invented: every row is bound by the shell or by the sheet itself.
        const bound = new Set(handlers.map(handler => handler.binding))
        for (const shortcut of shortcutGroups.flatMap(entry => entry.shortcuts))
          assert.isTrue(bound.has(bindingOf(shortcut)), `${bindingOf(shortcut)} (${shortcut.action}) has no handler`)
        for (const shortcut of shortcutGroups.flatMap(entry => entry.shortcuts)) assert.isTrue(shortcut.action.trim() !== '')
      }),
    )
  })
})
