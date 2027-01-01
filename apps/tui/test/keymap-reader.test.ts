import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import pack from '../../../packs/notrecodex/notrecode.pack.json' with { type: 'json' }
import { type Model, type TuiKeymapBinding, TuiModel } from '../src/app/model.ts'
import { TuiControl } from '../src/app/ui-control.ts'
import { tuiKeymapOf } from '../src/setting.ts'

/**
 * The TUI reads the shared keymap settings for its own surface: `web.keymapActive.tui` picks a preset from
 * `web.keymapPresets`, `web.keymapBindings` overrides it, and a press the result binds runs the command it names before
 * the terminal's own keys. The NOTREcodex pack's `codex` preset is the case that ships.
 */

const settings = { web: { keymapPresets: pack.settings['web.keymapPresets'], keymapActive: pack.settings['web.keymapActive'] } }
const codex = await Effect.runPromise(tuiKeymapOf(settings))

const boot = (keymap: ReadonlyArray<TuiKeymapBinding>): Model => ({ ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }), keymap })

describe('the TUI keymap reader', () => {
  it('resolves the active tui preset from the shared settings, and nothing from a value that does not decode', async () => {
    assert.strictEqual(codex.length, pack.settings['web.keymapPresets'][0]?.bindings.length)
    assert.deepEqual(await Effect.runPromise(tuiKeymapOf({})), [])
    assert.deepEqual(await Effect.runPromise(tuiKeymapOf({ web: { keymapPresets: 'not a list', keymapActive: { tui: 'codex' } } })), [])
    const wordLeft = codex.find(binding => binding.key === 'alt+b')
    assert.deepEqual([wordLeft?.inComposer, wordLeft?.elsewhere], [true, false], '`when: composerFocus` holds only in the composer')
  })

  it('binds only commands this terminal declares', () => {
    const declared = new Set([...TuiControl.commands().map(binding => binding.command.id), ...TuiControl.keys.map(entry => entry.command.command.id)])
    for (const binding of codex) assert.isTrue(declared.has(binding.command), `${binding.key} names ${binding.command}, which the TUI does not declare`)
  })

  it('runs a bound press as the command the preset names', () => {
    const transcript = TuiControl.keyPress(boot(codex), { id: 'ctrl+t', text: '' })
    assert.strictEqual(transcript?.id, 'tui.panes.set')
    assert.deepEqual(transcript?.input, { mode: 'transcript' })
    // Alt arrives from the terminal as meta: `alt+b` is Codex's word-left in the composer.
    const wordLeft = TuiControl.keyPress(boot(codex), { id: 'meta+b', text: '' })
    assert.strictEqual(wordLeft?.id, 'tui.composer.edit')
    assert.deepEqual(wordLeft?.input, { _tag: 'Move', to: 'word-left', extend: false })
  })

  it('leaves composer keys to Vim editing, and a press without a keymap to the terminal', () => {
    const vim = boot(codex)
    const editing = TuiControl.keyPress({ ...vim, vim: { ...vim.vim, enabled: true } }, { id: 'ctrl+b', text: '' })
    assert.notDeepEqual(editing?.input, { _tag: 'Move', to: 'left', extend: false })
    assert.notStrictEqual(TuiControl.keyPress(boot([]), { id: 'ctrl+t', text: '' })?.id, 'tui.panes.set')
  })
})
