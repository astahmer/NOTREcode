// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { KeymapBinding } from '@notrecode/runtime-contracts/keymap'
import { Effect } from 'effect'
import { ConfigKeybindingsNoDeps, KeybindingsMessage, LoadKeymap, SaveBindings } from '../src/ui/keybindings.ts'

/**
 * Settings › Keybindings as scenes: one row per action of the active preset grouped by its title, Record turning the next
 * chord pressed into the person's own binding in `web.keymapBindings`, Escape cancelling, a refused chord saying why and
 * writing nothing, Unassign writing an empty key, Reset taking the person's binding out, and two actions on one key
 * naming each other.
 */

const preset: ReadonlyArray<KeymapBinding> = [
  { key: 'Mod+B', command: 'page.sidebar.collapse', surface: 'web', title: 'Sidebar: Toggle' },
  { key: 'Mod+J', command: 'page.terminal.toggle', surface: 'web', title: 'Terminal: Toggle' },
  { key: 'Mod+Shift+J', command: 'page.terminal.new', surface: 'web', title: 'Terminal: New', when: 'terminalFocus' },
]

const row = (command: string) => Locator.attr('data-keybinding-command', command)
const inRow = (command: string, action: string) => Locator.inside(row(command), Locator.attr('data-keybinding-action', action))

describe('Keybindings settings on Effect UI', () => {
  it.effect('scene: Record turns the next chord into the person’s binding, Escape cancels and a bare key is refused', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigKeybindingsNoDeps, {})
      s.expectExact(LoadKeymap.make({}))
        .resolve(LoadKeymap, KeybindingsMessage.Loaded({ preset, presetName: 'Studio', overrides: [] }))
        .expect(Locator.attr('data-keybinding-group', 'Sidebar'))
        .toExist()
        .expect(Locator.attr('data-keybinding-group', 'Terminal'))
        .toExist()
        .expect(Locator.inside(row('page.sidebar.collapse'), Locator.attr('data-keybinding-badge', 'Default')))
        .toExist()
        .click(inRow('page.sidebar.collapse', 'record'))
        .expect(inRow('page.sidebar.collapse', 'record'))
        .toHaveAttribute('data-recording', 'true')
        .keydown(inRow('page.sidebar.collapse', 'record'), 'Escape')
        .expect(inRow('page.sidebar.collapse', 'record'))
        .toHaveAttribute('data-recording', 'false')
        .click(inRow('page.sidebar.collapse', 'record'))
        .keydown(inRow('page.sidebar.collapse', 'record'), 'k')
        .expect(HtmlLocator.role('alert'))
        .toExist()
        .expectNone()
        .keydown(inRow('page.sidebar.collapse', 'record'), 'Shift', { shift: true })
        .expectIgnored()
        .keydown(inRow('page.sidebar.collapse', 'record'), '{', { ctrl: true, shift: true })
        .expectExact(SaveBindings.make({ bindings: [{ key: 'Mod+Shift+[', command: 'page.sidebar.collapse', surface: 'web' }] }))
        .resolve(SaveBindings, KeybindingsMessage.Saved())
        .expect(Locator.inside(row('page.sidebar.collapse'), Locator.attr('data-keybinding-badge', 'Custom')))
        .toExist()
        .expect(Locator.inside(row('page.sidebar.collapse'), Locator.attr('data-keys', 'Mod+Shift+[')))
        .toExist()
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Unassign writes an empty key, Reset takes it out, and a shared key names the other action', () =>
    Effect.gen(function* () {
      const mine: ReadonlyArray<KeymapBinding> = [{ key: 'Mod+J', command: 'page.sidebar.collapse', surface: 'web' }]
      const s = yield* HtmlScene.make(ConfigKeybindingsNoDeps, {})
      s.expectExact(LoadKeymap.make({}))
        .resolve(LoadKeymap, KeybindingsMessage.Loaded({ preset, presetName: 'Studio', overrides: mine }))
        .expect(Locator.inside(row('page.sidebar.collapse'), Locator.attr('data-keybinding-conflict', '')))
        .toHaveText('Also bound: Terminal: Toggle')
        .expect(Locator.inside(row('page.terminal.new'), Locator.attr('data-keybinding-when', '')))
        .toHaveText('when terminalFocus')
        .click(inRow('page.terminal.toggle', 'unassign'))
        .expectExact(
          SaveBindings.make({
            bindings: [...mine, { key: '', command: 'page.terminal.toggle', surface: 'web' }],
          }),
        )
        .resolve(SaveBindings, KeybindingsMessage.Saved())
        .expect(Locator.inside(row('page.terminal.toggle'), Locator.attr('data-keybinding-unassigned', '')))
        .toExist()
        .expect(Locator.inside(row('page.sidebar.collapse'), Locator.attr('data-keybinding-conflict', '')))
        .toBeAbsent()
        .click(inRow('page.sidebar.collapse', 'reset'))
        .expectExact(SaveBindings.make({ bindings: [{ key: '', command: 'page.terminal.toggle', surface: 'web' }] }))
        .resolve(SaveBindings, KeybindingsMessage.Saved())
        .expect(Locator.inside(row('page.sidebar.collapse'), Locator.attr('data-keys', 'Mod+B')))
        .toExist()
        .click(Locator.attr('id', 'keybindings-reset-all'))
        .expectExact(SaveBindings.make({ bindings: [] }))
        .resolve(SaveBindings, KeybindingsMessage.Saved())
        .expect(Locator.attr('id', 'keybindings-reset-all'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: with no preset active the section says so, and a failed save reads the settings again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigKeybindingsNoDeps, {})
      const mine: ReadonlyArray<KeymapBinding> = [{ key: 'Mod+K', command: 'page.palette.open', surface: 'web' }]
      s.expectExact(LoadKeymap.make({}))
        .resolve(LoadKeymap, KeybindingsMessage.Loaded({ preset: [], presetName: '', overrides: mine }))
        .expect(Locator.attr('id', 'keybindings-preset'))
        .toHaveText(/No keymap preset is active/u)
        .expect(Locator.inside(row('page.palette.open'), Locator.attr('data-keybinding-badge', 'Custom')))
        .toExist()
        .click(Locator.attr('id', 'keybindings-reset-all'))
        .expectExact(SaveBindings.make({ bindings: [] }))
        .expect(Locator.attr('data-keybindings-empty', ''))
        .toExist()
        .resolve(SaveBindings, KeybindingsMessage.Failed({ message: 'config.set refused' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('config.set refused')
        .expectExact(LoadKeymap.make({}))
        .resolve(LoadKeymap, KeybindingsMessage.Loaded({ preset: [], presetName: '', overrides: mine }))
        .expect(Locator.attr('data-keybinding-command', 'page.palette.open'))
        .toExist()
    }),
  )
})
