// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutStore } from '@notrecode/docklayout'
import { builtinKeymapPresets, type KeymapPreset, resolveKeymap, t3codeKeymapPreset } from '@notrecode/runtime-contracts/keymap'
import { builtinLayoutPresets, type LayoutDocument, t3codeLayoutPreset } from '@notrecode/runtime-contracts/layout'
import { KernelClient } from '@notrecode/web-plugin/client'
import { viewer } from '@notrecode/web-plugin/viewer'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { Effect, Layer, Option } from 'effect'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { pageActions } from '../src/web/shell-actions.ts'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { layoutStoreLayer } from '../src/web/shell/layout-store.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'
import { keymapCommandOf } from '../src/web/ui-control/keymap-command.ts'
import { WebCommands } from '../src/web/ui-control/commands.ts'
import { WebKeys } from '../src/web/ui-control/key-bindings.ts'

const custom: LayoutDocument = {
  version: 2,
  layout: {
    root: { _tag: 'Leaf', group: 'g1' },
    groups: {
      g1: { id: 'g1', panels: ['p1'], active: 'p1' },
      g2: { id: 'g2', panels: ['p2'], active: 'p2' },
      g3: { id: 'g3', panels: ['p3'], active: 'p3' },
      g4: { id: 'g4', panels: ['p4'], active: 'p4' },
    },
    panels: {
      p1: { id: 'p1', kind: 'thread', params: { threadId: '' } },
      p2: { id: 'p2', kind: 'threads', params: {} },
      p3: { id: 'p3', kind: 'review', params: {} },
      p4: { id: 'p4', kind: 'files', params: {} },
    },
    floating: [],
    active: 'g1',
    maximized: null,
    docks: {
      left: { group: 'g2', collapsed: false, width: 280 },
      right: { group: 'g3', collapsed: false, width: 320 },
    },
    bottom: { group: 'g4', collapsed: false, height: 220 },
    seq: 6,
  },
  states: {},
}

const shellFor = async () => {
  const registry = createRegistry<ShellBodyRequirements>()
  ShellLayout.registerKinds(registry)
  const shellActions = makeShellActions(Effect.succeed(pageActions))
  await Effect.runPromise(shellActions.load)
  return makeShellUpdate({ registry, shellActions, dialogs: makeDialogHost() })
}

const memoryStorage = (): Storage => {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    clear: () => items.clear(),
    getItem: key => items.get(key) ?? null,
    key: index => [...items.keys()][index] ?? null,
    removeItem: key => void items.delete(key),
    setItem: (key, value) => void items.set(key, value),
  }
}

describe('layout presets and keymaps in the shell', () => {
  it('has the t3code defaults as the first layout and keymap preset, with only declared page commands', () => {
    assert.strictEqual(builtinLayoutPresets[0]?.id, 't3code')
    assert.deepStrictEqual(builtinLayoutPresets[0], t3codeLayoutPreset)
    assert.strictEqual(builtinKeymapPresets[0]?.id, 't3code')
    assert.deepStrictEqual(builtinKeymapPresets[0], t3codeKeymapPreset)
    assert.notMatch(t3codeKeymapPreset.name, /T3|t3code/iu)
    assert.notMatch(t3codeLayoutPreset.name, /T3|t3code/iu)
    const declared = new Set(WebCommands.of(pageActions()).map(command => command.id))
    // A plugin's own command is declared only while its plugin is loaded; the t3code preset may name one.
    const pluginDeclared = new Set(['page.notret3stash.stash', 'page.threads.startmenu', 'page.usage.show'])
    for (const binding of t3codeKeymapPreset.bindings) {
      if (binding.command.startsWith('page.'))
        assert.isTrue(declared.has(binding.command) || pluginDeclared.has(binding.command), `${binding.command} is a declared page command`)
    }
    assert.include(t3codeLayoutPreset.document.layout.panels.p3?.kind, 'review')
  })

  it('runs the active preset’s chord through its typed page command with the entry input', async () => {
    const shell = await shellFor()
    const keymap = resolveKeymap({ presets: builtinKeymapPresets, active: { web: 't3code' }, surface: 'web' })
    assert.strictEqual(keymap.preset, 't3code')
    const started = shell.update(shell.init('').model, ShellMessage.ReceivedKeymap({ keymap })).model
    assert.isFalse(started.panels.layout.docks?.left.collapsed ?? false)
    const pressed = shell.update(started, ShellMessage.PressedShortcut({ keys: 'Mod+B', from: '' })).model
    assert.isTrue(pressed.panels.layout.docks?.left.collapsed)
  })

  it('finds a chord by its context, fills {threadId} in the input and reads punctuation chords from physical keys', async () => {
    const shell = await shellFor()
    const preset: KeymapPreset = {
      id: 'custom',
      name: 'Custom',
      bindings: [
        { key: 'mod+shift+c', command: 'page.thread.copy', surface: 'web', input: { threadId: '{threadId}', what: 'link' } },
        { key: 'mod+shift+[', command: 'page.thread.previous', surface: 'web' },
        { key: 'mod+shift+a', command: 'page.composer.where', when: 'composerFocus && !terminalFocus', surface: 'web', input: { mode: 'folder' } },
      ],
    }
    const keymap = resolveKeymap({ presets: [preset], active: { web: 'custom' }, surface: 'web' })
    const panel = (await import('@notrecode/threads/web/thread-panel-part')).ThreadPanelPart.init().model
    const tab = { ...panel, threadView: { ...panel.threadView, threadId: 'thr-7' } }
    const model = { ...shell.init('').model, currentPanel: 'p1', threads: { p1: tab } }
    assert.deepStrictEqual(keymapCommandOf({ keys: 'mod+shift+c', keymap: keymap.bindings, threadId: 'thr-7' }), {
      id: 'page.thread.copy',
      input: { threadId: 'thr-7', what: 'link' },
    })
    assert.deepStrictEqual(keymapCommandOf({ keys: 'Mod+Shift+[', keymap: keymap.bindings, threadId: 'thr-7' }), {
      id: 'page.thread.previous',
      input: {},
    })
    assert.deepStrictEqual(
      keymapCommandOf({ keys: 'Mod+Shift+A', keymap: keymap.bindings, threadId: 'thr-7', context: { composerFocus: true, terminalFocus: false } }),
      { id: 'page.composer.where', input: { mode: 'folder' } },
    )
    assert.isUndefined(
      keymapCommandOf({ keys: 'Mod+Shift+A', keymap: keymap.bindings, threadId: 'thr-7', context: { composerFocus: true, terminalFocus: true } }),
    )
    assert.strictEqual(WebKeys.chordOf({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, code: 'BracketLeft' }), 'Mod+Shift+[')
    assert.strictEqual(WebKeys.chordOf({ metaKey: false, ctrlKey: true, altKey: true, shiftKey: false, code: 'KeyB' }), 'Mod+Alt+B')
    assert.strictEqual(model.currentPanel, 'p1')
  })

  it('binds the composer, terminal and usage chords by context, and reads Enter and bare letters from physical keys', () => {
    const keymap = t3codeKeymapPreset.bindings
    const run = (keys: string, context: Readonly<Record<string, boolean>>) => keymapCommandOf({ keys, keymap, threadId: 'thr-1', context })
    assert.deepStrictEqual(run('Mod+Shift+G', {}), { id: 'page.threads.startmenu', input: { menu: 'branch' } })
    assert.isUndefined(run('Mod+Shift+G', { terminalFocus: true }))
    assert.deepStrictEqual(run('Mod+Enter', { composerFocus: true, turnRunning: true }), { id: 'page.composer.sendnow', input: {} })
    assert.isUndefined(run('Mod+Enter', { composerFocus: true, turnRunning: false }))
    assert.deepStrictEqual(run('Mod+N', { terminalFocus: true }), { id: 'page.panel.open', input: { kind: 'terminal', to: 'bottom' } })
    assert.deepStrictEqual(run('Mod+W', { terminalFocus: true }), { id: 'page.tab.close', input: {} })
    assert.deepStrictEqual(run('Mod+Shift+]', { terminalFocus: true, isMac: true }), { id: 'page.tab.step', input: { step: 1 } })
    assert.deepStrictEqual(run('Mod+Alt+[', { terminalFocus: true, isMac: false }), { id: 'page.tab.step', input: { step: -1 } })
    assert.deepStrictEqual(run('L', { usagePageOpen: true }), { id: 'page.usage.show', input: { choice: 'limits' } })
    assert.isUndefined(run('L', { usagePageOpen: true, editableFocus: true }))
    assert.isUndefined(run('L', {}))
    assert.deepStrictEqual(run('Mod+Shift+4', { usagePageOpen: true, isMac: false }), { id: 'page.usage.show', input: { choice: 'quarter' } })
    assert.deepStrictEqual(run('Mod+Alt+4', { usagePageOpen: true, isMac: true }), { id: 'page.usage.show', input: { choice: 'quarter' } })
    assert.strictEqual(WebKeys.chordOf({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, code: 'Enter' }), 'Mod+Shift+Enter')
    assert.strictEqual(WebKeys.chordOf({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, code: 'NumpadEnter' }), 'Mod+Enter')
    assert.strictEqual(WebKeys.bareKeyOf({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, code: 'KeyT' }), 'T')
    assert.isUndefined(WebKeys.bareKeyOf({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: true, code: 'KeyT' }))
    assert.isUndefined(WebKeys.bareKeyOf({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, code: 'Enter' }))
  })

  it('steps to the next and the previous tab of the focused group with page.tab.step', async () => {
    const shell = await shellFor()
    const started = shell.init('').model
    const layout = { ...custom.layout, groups: { ...custom.layout.groups, g1: { id: 'g1', panels: ['p1', 'p4'] as const, active: 'p1' } } }
    const two = { ...started, panels: { ...started.panels, layout } }
    const activeOf = (model: { readonly panels: typeof started.panels }) => {
      const group = model.panels.layout.active
      return group === null ? undefined : model.panels.layout.groups[group]?.active
    }
    const next = shell.update(two, ShellMessage.RanStatusMenu({ command: { id: 'page.tab.step', input: { step: 1 } } })).model
    assert.strictEqual(activeOf(next), 'p4')
    const back = shell.update(next, ShellMessage.RanStatusMenu({ command: { id: 'page.tab.step', input: { step: -1 } } })).model
    assert.strictEqual(activeOf(back), 'p1')
  })

  it('uses web.layoutPreset as the layout a new shell starts on and Restore default layout returns to', async () => {
    ShellLayout.setDefaultLayout(custom)
    try {
      const shell = await shellFor()
      const started = shell.init('').model
      assert.deepStrictEqual(started.panels.layout.docks?.left, { group: 'g2', collapsed: false, width: 280 })
      assert.deepStrictEqual(started.panels.layout.docks?.right, { group: 'g3', collapsed: false, width: 320 })
      assert.deepStrictEqual(started.panels.layout.bottom, { group: 'g4', collapsed: false, height: 220 })
      const reset = shell.update(started, ShellMessage.GotPanelsMessage({ message: { _tag: 'ResetLayout' } })).model
      assert.deepStrictEqual(reset.panels.layout.groups.g3?.panels, ['p3'])
    } finally {
      ShellLayout.setDefaultLayout(null)
    }
  })

  it.effect('reads web.layoutPreset and web.layoutPresets for a device with no saved layout, and leaves a saved layout alone', () =>
    Effect.gen(function* () {
      const storage = memoryStorage()
      const lent = globalThis.localStorage === undefined
      if (lent) Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
      const previous = viewer.participant
      viewer.participant = Option.none()
      ShellLayout.setDefaultLayout(null)
      const client = (saved: LayoutDocument | null, settings: ReadonlyArray<{ key: string; value: unknown }>) =>
        KernelClient.of({
          participant: { id: 'local', kind: 'human' },
          invoke: (operation: { readonly id: string }) =>
            operation.id === 'docklayout.get' ? Effect.succeed({ document: saved, updatedAt: null } as never) : Effect.die(`${operation.id} called`),
          invokeById: (operation: string) =>
            operation === 'config.values'
              ? Effect.succeed({ values: Object.fromEntries(settings.map(setting => [setting.key, setting.value])) } as never)
              : Effect.die(`${operation} called`),
        } as never)
      const load = (saved: LayoutDocument | null, settings: ReadonlyArray<{ key: string; value: unknown }>) =>
        Effect.gen(function* () {
          const store = yield* LayoutStore.pipe(Effect.provide(Layer.provide(layoutStoreLayer, Layer.succeed(KernelClient, client(saved, settings)))))
          return yield* store.load
        })
      const configured = yield* load(null, [
        { key: 'web.layoutPresets', value: [{ id: 'custom', name: 'Custom', document: custom }] },
        { key: 'web.layoutPreset', value: 'custom' },
      ])
      assert.deepStrictEqual(configured?.layout.docks?.right, { group: 'g3', collapsed: false, width: 320 })
      const byBuiltin = yield* load(null, [{ key: 'web.layoutPreset', value: 't3code' }])
      assert.deepStrictEqual(byBuiltin?.layout.docks?.right, { group: 'g3', collapsed: true, width: 420, rail: false })
      assert.deepStrictEqual(byBuiltin?.layout.bottom, { group: 'g4', collapsed: true, height: 260 })
      const kept = yield* load(custom, [{ key: 'web.layoutPreset', value: 't3code' }])
      assert.deepStrictEqual(kept?.layout.groups.g4?.panels, ['p4'])
      globalThis.localStorage.removeItem('notrecode.layout.local')
      ShellLayout.setDefaultLayout(null)
      viewer.participant = previous
      if (lent) Reflect.deleteProperty(globalThis, 'localStorage')
    }).pipe(Effect.scoped),
  )
})
