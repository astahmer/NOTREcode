import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import {
  builtinKeymapPresets,
  decodeKeymapPreset,
  KeymapBinding,
  keymapEntryFor,
  keymapInput,
  KeymapPreset,
  normalizeWebKey,
  resolveKeymap,
  t3codeKeymapPreset,
  webKeyChordProblem,
  keymapRebind,
  keymapReset,
  keymapRows,
  keymapUnassign,
  whenHolds,
} from '../src/keymap.ts'

describe('keymap presets', () => {
  it('normalizes chords from the many ways a person writes them', () => {
    assert.strictEqual(normalizeWebKey('mod+b'), 'Mod+B')
    assert.strictEqual(normalizeWebKey('ctrl+shift+a'), 'Mod+Shift+A')
    assert.strictEqual(normalizeWebKey('Cmd+Option+B'), 'Mod+Alt+B')
    assert.strictEqual(normalizeWebKey('mod+shift+['), 'Mod+Shift+[')
    assert.strictEqual(normalizeWebKey('alt+arrowup'), 'Alt+ArrowUp')
    assert.strictEqual(normalizeWebKey('mod+1'), 'Mod+1')
  })

  it('needs a key and Mod or Alt on a web binding, and accepts a tui chord as written', () => {
    assert.isUndefined(webKeyChordProblem('mod+b'))
    assert.isUndefined(webKeyChordProblem('alt+arrowup'))
    assert.match(webKeyChordProblem('b') ?? '', /neither Mod nor Alt/u)
    assert.match(webKeyChordProblem('mod') ?? '', /names no key/u)
    // A bare letter is a web binding only when its when keeps it out of text fields (t3code's usage-page C, T, L).
    assert.isUndefined(webKeyChordProblem('c', 'usagePageOpen && !editableFocus'))
    assert.match(webKeyChordProblem('c', 'usagePageOpen || !editableFocus') ?? '', /neither Mod nor Alt/u)
    assert.match(webKeyChordProblem('shift+c', '!editableFocus') ?? '', /neither Mod nor Alt/u)
    assert.isTrue(Schema.is(KeymapBinding)({ key: 'l', command: 'page.usage.show', when: 'usagePageOpen && !editableFocus', surface: 'web' }))
    const web = { key: 'mod+b', command: 'page.sidebar.collapse', surface: 'web' as const, input: { side: 'left' } }
    assert.isTrue(Schema.is(KeymapBinding)(web))
    assert.isFalse(Schema.is(KeymapBinding)({ key: 'b', command: 'page.sidebar.collapse', surface: 'web' }))
    assert.isTrue(Schema.is(KeymapBinding)({ key: 'ctrl+s', command: 'thread.save', surface: 'tui' }))
    assert.isFalse(Schema.is(KeymapBinding)({ key: 'mod+b', command: '', surface: 'web' }))
  })

  it('evaluates a when expression over context names', () => {
    assert.isTrue(whenHolds(undefined, {}))
    assert.isTrue(whenHolds('  ', {}))
    assert.isTrue(whenHolds('composerFocus && !terminalFocus', { composerFocus: true, terminalFocus: false }))
    assert.isFalse(whenHolds('composerFocus && !terminalFocus', { composerFocus: true, terminalFocus: true }))
    assert.isTrue(whenHolds('(composerFocus || turnRunning) && isWeb', { turnRunning: true, isWeb: true }))
    assert.isTrue(whenHolds('true', {}))
    assert.isFalse(whenHolds('false', {}))
    assert.isFalse(whenHolds('unknownContext', {}), 'an unknown context name is false, never assumed')
    assert.isFalse(whenHolds('composerFocus &&', { composerFocus: true }), 'malformed syntax does not hold')
  })

  it('resolves the active preset per surface with the user’s bindings on top', () => {
    const custom: KeymapPreset = {
      id: 'custom',
      name: 'Custom',
      bindings: [
        { key: 'mod+b', command: 'page.sidebar.collapse', surface: 'web' },
        { key: 'mod+j', command: 'page.layout.bottom.toggle', surface: 'web' },
        { key: 'ctrl+s', command: 'thread.save', surface: 'tui' },
        { key: 'mod+k', command: 'page.palette.open', surface: 'any' },
      ],
    }
    const resolved = resolveKeymap({
      presets: [t3codeKeymapPreset, custom],
      active: { web: 'custom', tui: 'custom' },
      overrides: [
        { key: 'mod+shift+b', command: 'page.sidebar.collapse', surface: 'web' },
        { key: 'ctrl+s', command: 'thread.saveNow', surface: 'tui' },
      ],
      surface: 'web',
    })
    assert.strictEqual(resolved.preset, 'custom')
    assert.deepStrictEqual(
      resolved.bindings.map(binding => [binding.key, binding.command]),
      [
        ['mod+shift+b', 'page.sidebar.collapse'],
        ['mod+j', 'page.layout.bottom.toggle'],
        ['mod+k', 'page.palette.open'],
      ],
      'the override replaces the preset binding of the same command and comes first; tui bindings are left out',
    )
    const tui = resolveKeymap({
      presets: [custom],
      active: { web: 'custom', tui: 'custom' },
      overrides: [
        { key: 'ctrl+s', command: 'thread.saveNow', surface: 'tui' },
        { key: 'ctrl+q', command: 'thread.save', surface: 'tui' },
      ],
      surface: 'tui',
    })
    assert.deepStrictEqual(
      tui.bindings.map(binding => [binding.key, binding.command]),
      [
        ['ctrl+q', 'thread.save'],
        ['ctrl+s', 'thread.saveNow'],
        ['mod+k', 'page.palette.open'],
      ],
      'the last override of a command comes first and replaces the preset binding',
    )
    const none = resolveKeymap({
      presets: [custom],
      active: { web: 'missing' },
      overrides: [{ key: 'mod+b', command: 'page.sidebar.collapse', surface: 'web' }],
      surface: 'web',
    })
    assert.strictEqual(none.preset, null)
    assert.deepStrictEqual(none.bindings, [{ key: 'mod+b', command: 'page.sidebar.collapse', surface: 'web' }])
  })

  it('finds a binding by any key spelling only when its when holds', () => {
    const keymap = [{ key: 'Mod+Shift+A', command: 'page.composer.where', when: 'composerFocus', surface: 'web' as const, input: { mode: 'folder' } }]
    assert.strictEqual(keymapEntryFor(keymap, 'mod+shift+a', { composerFocus: true })?.command, 'page.composer.where')
    assert.isUndefined(keymapEntryFor(keymap, 'mod+shift+a', { composerFocus: false }))
  })

  it('fills {threadId} in a binding input and leaves other values alone', () => {
    assert.deepStrictEqual(keymapInput({ threadId: '{threadId}', what: 'link', count: 2 }, 'thr-1'), {
      threadId: 'thr-1',
      what: 'link',
      count: 2,
    })
    assert.deepStrictEqual(keymapInput(undefined, 'thr-1'), {})
  })

  it('has the t3code defaults as the first built-in preset, with no product name on it', () => {
    const first = builtinKeymapPresets[0]
    assert.strictEqual(first?.id, 't3code')
    assert.notMatch(first?.name ?? '', /T3|t3code/iu)
    for (const preset of builtinKeymapPresets) {
      assert.isTrue(Schema.is(KeymapPreset)(preset), `${preset.id} decodes as a KeymapPreset`)
      assert.deepStrictEqual(decodeKeymapPreset(preset), preset)
      for (const binding of preset.bindings) {
        assert.isUndefined(webKeyChordProblem(binding.key, binding.when), `${preset.id} ${binding.key} is a valid web chord`)
        assert.isTrue(binding.command.length > 0)
      }
    }
    // One key may hold one command per context (t3code's mod+n is New thread, and New terminal while a terminal has the focus).
    assert.strictEqual(
      new Set(first?.bindings.map(binding => `${normalizeWebKey(binding.key)} ${binding.when ?? ''}`)).size,
      first?.bindings.length,
      'no key is bound twice in the same context',
    )
    assert.deepStrictEqual(
      first?.bindings.find(binding => binding.key === 'mod+s'),
      {
        title: 'Composer: Stash',
        key: 'mod+s',
        command: 'page.notret3stash.stash',
        when: '!terminalFocus',
        surface: 'web',
      },
    )
  })

  it('lists one Keybindings row per action, and rebinds, unassigns and resets it in web.keymapBindings', () => {
    const preset: ReadonlyArray<KeymapBinding> = [
      { title: 'Chat: New', key: 'mod+n', command: 'page.thread.new', when: '!terminalFocus', surface: 'web' },
      { title: 'Chat: New', key: 'mod+shift+o', command: 'page.thread.new', when: '!terminalFocus', surface: 'web' },
      { title: 'Terminal: Next', key: 'ctrl+alt+]', command: 'page.tab.step', when: 'terminalFocus && !isMac', surface: 'web', input: { step: 1 } },
      { title: 'Terminal: Next', key: 'cmd+shift+]', command: 'page.tab.step', when: 'terminalFocus && isMac', surface: 'web', input: { step: 1 } },
      { key: 'mod+shift+4', command: 'page.usage.show', when: 'usagePageOpen', surface: 'web', input: { choice: 'quarter' } },
      { key: 'ctrl+s', command: 'thread.save', surface: 'tui' },
    ]
    const rows = keymapRows({ preset, overrides: [] })
    assert.deepStrictEqual(
      rows.map(row => [row.title, row.keys, row.source]),
      [
        ['Chat: New', ['mod+n', 'mod+shift+o'], 'Default'],
        ['Terminal: Next', ['ctrl+alt+]', 'cmd+shift+]'], 'Default'],
        ['Usage show: quarter', ['mod+shift+4'], 'Default'],
      ],
      'one row per command and input, web only, a name read from the id when the preset gives none',
    )
    const next = rows[1]
    assert.isDefined(next)
    if (next === undefined) return
    assert.strictEqual(next.when, 'terminalFocus', 'a new key works on every keyboard')
    const rebound = keymapRebind([], next, 'mod+alt+n')
    assert.deepStrictEqual(rebound, [{ key: 'mod+alt+n', command: 'page.tab.step', surface: 'web', when: 'terminalFocus', input: { step: 1 } }])
    const resolved = resolveKeymap({ presets: [{ id: 'p', name: 'P', bindings: preset }], active: { web: 'p' }, overrides: rebound, surface: 'web' })
    assert.deepStrictEqual(
      resolved.bindings.filter(binding => binding.command === 'page.tab.step').map(binding => binding.key),
      ['mod+alt+n'],
      'the person’s key replaces both platform keys of the action',
    )
    const afterRebind = keymapRows({ preset, overrides: rebound })[1]
    assert.deepStrictEqual([afterRebind?.keys, afterRebind?.source, afterRebind?.defaultKeys], [['mod+alt+n'], 'Custom', ['ctrl+alt+]', 'cmd+shift+]']])
    const unassigned = keymapUnassign(rebound, next)
    assert.deepStrictEqual(
      unassigned.map(binding => binding.key),
      [''],
    )
    assert.isTrue(Schema.is(KeymapBinding)(unassigned[0]), 'an empty key decodes: the action keeps no key')
    assert.isTrue(keymapRows({ preset, overrides: unassigned })[1]?.unassigned)
    assert.notInclude(
      resolveKeymap({ presets: [{ id: 'p', name: 'P', bindings: preset }], active: { web: 'p' }, overrides: unassigned, surface: 'web' }).bindings.map(
        binding => binding.command,
      ),
      'page.tab.step',
    )
    assert.deepStrictEqual(keymapReset(unassigned, next), [])
    const clash = keymapRows({ preset, overrides: keymapRebind([], rows[0]!, 'mod+shift+o') })
    assert.deepStrictEqual(clash[0]?.conflicts, [])
    const twice = keymapRows({
      preset,
      overrides: [{ key: 'mod+n', command: 'page.usage.show', when: '!terminalFocus', surface: 'web', input: { choice: 'quarter' } }],
    })
    assert.deepStrictEqual(twice[0]?.conflicts, ['Usage show: quarter'], 'two actions on one key in the same context are named')
  })
})
