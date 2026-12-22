import { assert, describe, it } from '@effect/vitest'
import type { PanelKindForLink } from '@notrecode/web-plugin/settings-panel-link'
import { settingsPanelLink } from '@notrecode/web-plugin/settings-panel-link'
import type { SettingsSection } from '@notrecode/web-plugin/settings-groups'
import { SettingsGroups } from '@notrecode/web-plugin/settings-groups'

/**
 * r85 forms, item 5: a settings section ends with an `Open …` row for a view its plugin declares, read from the panel
 * kinds the layout registered. Nothing here lists a view: the registry's declarations decide, so a plugin that adds one
 * gets its row and one that declares none gets none.
 */
const section = (seed: Partial<SettingsSection> = {}): SettingsSection => ({
  value: 'plugin:backlog',
  label: 'Backlog',
  group: 'plugins',
  category: 'plugins',
  plugin: 'backlog',
  icon: '',
  keywords: '',
  description: '',
  opens: '',
  draws: [],
  ...seed,
})

const pluginTitle = (id: string) => (id === 'plugin-manager' ? 'Plugin manager' : undefined)

const link = (plugin: string, kinds: ReadonlyArray<PanelKindForLink> = []) => settingsPanelLink({ plugin, kinds, pluginTitle })

describe('web: a settings section opens a view its plugin declares', () => {
  it("offers its plugin's bare view, by the view's own name, and never another plugin's", () => {
    const kinds: ReadonlyArray<PanelKindForLink> = [
      // Another plugin's view comes first in the registry: a section only opens its own plugin's.
      { id: 'usage', title: 'Usage', plugin: 'usage' },
      { id: 'backlog.ready', title: 'Ready work', plugin: 'backlog' },
      { id: 'backlog.board', title: 'Board', plugin: 'backlog' },
    ]
    assert.deepStrictEqual(link('backlog', kinds), { kind: 'backlog.ready', label: 'Open Ready work', params: {} })
  })

  it("leaves out a view that needs a param the settings cannot name, and a tab strip's launcher", () => {
    // Every view of the plugin needs a value a settings section has none of: a link that would refuse is not drawn.
    assert.isUndefined(link('plugin-manager', [{ id: 'plugin', title: 'Plugin', plugin: 'plugin-manager', params: ['plugin'] }]))
    // The bare view beside it is what the section opens instead, and a launcher is no view.
    assert.deepStrictEqual(
      link('plugin-manager', [
        { id: 'launcher', title: 'New tab', plugin: 'plugin-manager', newTab: true },
        { id: 'packs', title: 'Packs', plugin: 'plugin-manager' },
      ]),
      { kind: 'packs', label: 'Open Packs', params: {} },
    )
  })

  it("names a plugin's page by the plugin it shows, not by the page's own generic title", () => {
    assert.deepStrictEqual(link('plugin-manager', [{ id: 'plugin', title: 'Plugin', plugin: 'plugin-manager' }]), {
      kind: 'plugin',
      label: 'Open Plugin manager',
      params: {},
    })
  })

  it('a section of no plugin offers nothing, and one the shell does not know offers nothing', () => {
    const kinds: ReadonlyArray<PanelKindForLink> = [{ id: 'settings', title: 'Settings', plugin: '' }]
    assert.isUndefined(link('', kinds))
    assert.isUndefined(link('backlog', kinds))
  })
})

describe('web: which plugin a settings section is about', () => {
  it("a plugin's own section names it; the shell's page for a plugin's settings is about that plugin", () => {
    assert.strictEqual(SettingsGroups.shownPlugin(section({ plugin: 'mcp', value: 'plugin:mcp-servers' })), 'mcp')
    // `config:<plugin>` draws a plugin's settings, so the plugin is what the page is about (the shell owns the page).
    assert.strictEqual(SettingsGroups.shownPlugin(section({ plugin: '', value: 'config:host-monitor' })), 'host-monitor')
  })

  it("the shell's own pages are about no plugin, and neither is nothing shown", () => {
    assert.strictEqual(SettingsGroups.shownPlugin(section({ plugin: '', value: 'general' })), '')
    assert.strictEqual(SettingsGroups.shownPlugin(section({ plugin: '', value: 'plugin:health.settings' })), '')
    assert.strictEqual(SettingsGroups.shownPlugin(undefined), '')
  })
})
