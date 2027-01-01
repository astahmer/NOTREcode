import { assert, describe, it } from '@effect/vitest'
import { builtinLayoutPresets, type LayoutDocument, type LayoutPreset } from '@notrecode/runtime-contracts/layout'
import { builtinKeymapPresets, KeymapActive, KeymapBinding, KeymapPreset, keymapPresets } from '@notrecode/runtime-contracts/keymap'
import { Option, Schema } from 'effect'
import { webBuiltin } from '../src/builtin.ts'

const decode = Schema.decodeUnknownOption(webBuiltin.config)

const customLayout: LayoutDocument = {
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
      p4: { id: 'p4', kind: 'terminal', params: {} },
    },
    floating: [],
    active: 'g1',
    maximized: null,
    docks: {
      left: { group: 'g2', collapsed: false, width: 280 },
      right: { group: 'g3', collapsed: false, width: 320 },
    },
    bottom: { group: 'g4', collapsed: false, height: 220 },
    seq: 5,
  },
  states: {},
}

const customLayoutPreset: LayoutPreset = { id: 'custom', name: 'Custom', document: customLayout }

describe('web.layoutPresets, web.layoutPreset and the keymap settings', () => {
  it('are absent from an empty config, so today’s layout and keys stay the defaults', () => {
    const decoded = Option.getOrThrow(decode({}))
    for (const field of ['layoutPresets', 'layoutPreset', 'keymapPresets', 'keymapActive', 'keymapBindings'] as const) assert.notProperty(decoded, field)
    // SAFETY: the document's schema is the JSON schema of this config, with the properties it annotates.
    const schema = Schema.toJsonSchemaDocument(webBuiltin.config).schema as {
      readonly properties: Readonly<Record<string, { readonly description?: string }>>
    }
    assert.include(schema.properties['layoutPreset']?.description ?? '', 't3code')
    assert.include(schema.properties['keymapActive']?.description ?? '', 'web.keymapBindings')
    assert.include(schema.properties['keymapBindings']?.description ?? '', 'on top of the active preset')
  })

  it('accepts named layout presets and a selection, and refuses a broken layout document', () => {
    assert.deepStrictEqual(Option.getOrThrow(decode({ layoutPresets: [customLayoutPreset], layoutPreset: 'custom' })), {
      layoutPresets: [customLayoutPreset],
      layoutPreset: 'custom',
    })
    const broken = {
      ...customLayout,
      layout: {
        ...customLayout.layout,
        groups: { ...customLayout.layout.groups, g1: { id: 'g1', panels: ['p1'], active: 'missing' } },
      },
    }
    assert.isTrue(Option.isNone(decode({ layoutPresets: [{ ...customLayoutPreset, document: broken }] })))
    assert.isTrue(Option.isNone(decode({ layoutPreset: '' })))
  })

  it('has the t3code layout preset first and decodes it', () => {
    const first = builtinLayoutPresets[0]
    assert.strictEqual(first?.id, 't3code')
    assert.notMatch(first?.name ?? '', /T3|t3code/iu)
    for (const preset of builtinLayoutPresets) assert.isTrue(Option.isSome(decode({ layoutPresets: [preset] })), `${preset.id} decodes`)
  })

  it('accepts keymap presets, the active preset per surface and the user’s own bindings', () => {
    const custom: KeymapPreset = {
      id: 'custom',
      name: 'Custom',
      bindings: [
        { key: 'mod+b', command: 'page.sidebar.collapse', surface: 'web', input: { side: 'left' } },
        { key: 'mod+shift+a', command: 'page.composer.where', surface: 'web', input: { mode: 'folder' } },
        { key: 'ctrl+s', command: 'thread.save', surface: 'tui' },
      ],
    }
    const active = { web: 'custom', tui: 'custom' }
    const bindings = [
      { key: 'Alt+ArrowUp', command: 'page.thread.previous', surface: 'web' as const },
      { key: 'mod+k', command: 'page.palette.open', surface: 'any' as const },
    ]
    assert.deepStrictEqual(Option.getOrThrow(decode({ keymapPresets: [custom], keymapActive: active, keymapBindings: bindings })), {
      keymapPresets: [custom],
      keymapActive: active,
      keymapBindings: bindings,
    })
    assert.isTrue(Option.isNone(decode({ keymapBindings: [{ key: 'b', command: 'page.sidebar.collapse', surface: 'web' }] })))
    assert.isTrue(Option.isSome(decode({ keymapBindings: [{ key: 'Mod+B', command: 'page.sidebar.collapse', surface: 'web' }] })))
    assert.isTrue(Option.isNone(decode({ keymapBindings: [{ key: 'Mod+B', command: '', surface: 'web' }] })))
    assert.isTrue(Option.isNone(decode({ keymapPresets: [{ id: 'Bad Id', name: 'Bad', bindings: [] }] })))
    assert.isTrue(Schema.is(KeymapPreset)(builtinKeymapPresets[0]))
    assert.isTrue(Schema.is(KeymapActive)({ web: 't3code' }))
    assert.isTrue(Schema.is(KeymapBinding)({ key: 'mod+b', command: 'page.sidebar.collapse', surface: 'web' }))
  })

  it('offers the built-in keymap presets through the keymapPresets contribution point', async () => {
    const offered = await webBuiltin.offers?.()
    assert.isDefined(offered)
    const presets = (offered ?? []).filter(offer => offer.point === keymapPresets.id).map(offer => offer.value)
    assert.deepStrictEqual(presets, [...builtinKeymapPresets])
    assert.strictEqual(Schema.decodeUnknownSync(KeymapPreset)(presets[0]).id, 't3code')
  })
})
