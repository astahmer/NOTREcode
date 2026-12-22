import { assert, describe, it } from '@effect/vitest'
import { pageRegistry } from '../src/page-registry.ts'

/**
 * The settings-registry view of the page registry (`@notrecode/web-plugin/page-registry`): a plugin's Settings view
 * reads the Settings sections and panel kinds the shell's registry holds, and registers a slot item (the default
 * setting controls), without importing the layout or the shell.
 */
describe('the settings-registry view of the page registry', () => {
  it('delegates the Settings sections, the panel kinds and a slot registration to the registry the shell names', () => {
    assert.deepStrictEqual(pageRegistry.of().settingsSections(), [])
    assert.deepStrictEqual(pageRegistry.of().kinds(), [])
    assert.strictEqual(typeof pageRegistry.of().registerSlotItem, 'function')
    assert.strictEqual(
      typeof pageRegistry.of().registerSlotItem({ slot: 'setting.control:model', id: 'shell:model', body: () => Promise.reject(new Error('unused')) }),
      'function',
    )

    const registered: Array<string> = []
    pageRegistry.provide({
      hasItems: () => false,
      groups: () => false,
      toolView: () => undefined,
      version: () => 0,
      subscribe: () => () => undefined,
      settingsSections: () => [{ id: 'profile', title: 'Profiles', group: 'harness', plugin: 'config' }],
      kinds: () => [{ id: 'usage', title: 'Usage', plugin: 'usage', params: [] }],
      registerSlotItem: item => {
        registered.push(`${item.slot}/${item.id}`)
        return () => undefined
      },
    })
    assert.deepInclude(pageRegistry.of().settingsSections()[0], { id: 'profile', title: 'Profiles' })
    assert.deepInclude(pageRegistry.of().kinds()[0], { id: 'usage', title: 'Usage' })
    pageRegistry.of().registerSlotItem({ slot: 'setting.control:model', id: 'shell:model', body: () => Promise.reject(new Error('unused')) })
    assert.deepStrictEqual(registered, ['setting.control:model/shell:model'])
  })
})
