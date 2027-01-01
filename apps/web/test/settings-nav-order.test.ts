import { assert, describe, it } from '@effect/vitest'
import { accountsSettingsSection, harnessesSettingsSection } from '@notrecode/ai-accounts/ui-metadata'
import { agentsSettingsLink } from '@notrecode/agents/ui-metadata'
import { keybindingsSettingsSection, portableSettingsSection, profileSettingsSection } from '@notrecode/config/ui-metadata'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { forkSettingsSection } from '@notrecode/fork-sync/ui-metadata'
import { mcpServersSettingsSection } from '@notrecode/mcp/ui-metadata'
import { membersSettingsSection } from '@notrecode/members/ui-metadata'
import { modelsSettingsSection } from '@notrecode/models/ui-metadata'
import { settingsSection as multiplayerSettingsSection } from '@notrecode/multiplayer/ui-metadata'
import { notificationRulesSection } from '@notrecode/notification-routing/ui-metadata'
import { profileSection } from '@notrecode/participants/ui-metadata'
import { pluginsSettingsSection, setupSettingsSection, sharingSettingsSection } from '@notrecode/plugin-manager/ui-metadata'
import { presenceSettings } from '@notrecode/presence/ui-metadata'
import { devicesSettingsSection } from '@notrecode/relay/ui-metadata'
import { secretsSettingsLink } from '@notrecode/secret-stores/ui-metadata'
import { browsersSettingsSection, signOutTimerSettingsSection } from '@notrecode/web-auth/ui-metadata'
import { SettingsFilters } from '@notrecode/web-plugin/settings-filter'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { SettingsSectionsPart } from '@notrecode/config/web/settings-sections-part'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'

/**
 * Settings' left list, read the way a person reads it: the sections the built-in plugins declare, registered as
 * `registerContributions` registers them (the fields without tag and source), grouped under their headings. Everything
 * about people and sharing sits under one heading right after General, in the order a person reaches for it (who you are,
 * who is in, whether this installation shares at all, what is shared, who is here, which browsers and devices hold a sign-in, then the rarely changed timer), and
 * no section is lost: the search still finds each by its title.
 */
const declared = [
  // Registered in an order unlike the list's: the order a person reads comes from each section's rank, never from which
  // plugin loaded first.
  signOutTimerSettingsSection,
  setupSettingsSection,
  devicesSettingsSection,
  multiplayerSettingsSection,
  notificationRulesSection,
  presenceSettings,
  forkSettingsSection,
  browsersSettingsSection,
  membersSettingsSection,
  sharingSettingsSection,
  pluginsSettingsSection,
  profileSection,
  secretsSettingsLink,
  portableSettingsSection,
  mcpServersSettingsSection,
  keybindingsSettingsSection,
  profileSettingsSection,
  harnessesSettingsSection,
  modelsSettingsSection,
  agentsSettingsLink,
  accountsSettingsSection,
]

const index = { plugins: [], modified: [] }

const listed = () => {
  const registry = createRegistry<ShellBodyRequirements>()
  for (const entry of declared) {
    const { _tag, source: _source, ...section } = { source: undefined, ...entry }
    registry.registerSettingsSection(section)
  }
  return SettingsSectionsPart.sections(registry, index, undefined)
}

const headings = () => SettingsFilters.group(listed()).map(group => [group.title, group.sections.map(section => section.label)] as const)

describe('Settings’ left list order', () => {
  it('puts people and sharing under one heading right after General, You first and the sign-out timer last', () => {
    assert.deepStrictEqual(headings(), [
      ['General', ['General', 'Keybindings', 'Plugins', 'Notification rules', 'Fork', 'Setup']],
      ['People & sharing', ['You', 'Members', 'Sharing', 'Multiplayer', 'Presence', 'Signed-in browsers', 'Devices', 'Sign-out timer']],
      ['Agents & models', ['Accounts', 'Models', 'Agent list', 'Agent CLIs', 'MCP servers', 'Secrets', 'Profiles', 'Export and import']],
    ])
  })

  it('gives each People & sharing row a glyph of its own, so the rows read apart at a glance', () => {
    const people = SettingsFilters.group(listed()).find(group => group.category === 'people')
    assert.isDefined(people)
    const glyphs = people.sections.map(section => section.icon)
    assert.strictEqual(new Set(glyphs).size, glyphs.length, `one glyph per row (${people.sections.map(section => section.label).join(', ')})`)
  })

  // Settings draws a plugin's settings form under its lowest-ranked section: the plugin manager's belongs under Plugins,
  // never under Sharing (M36), which it also owns.
  it('keeps the plugin manager’s settings form under Plugins', () => {
    assert.strictEqual(listed().find(section => section.plugin === 'plugin-manager')?.label, 'Plugins')
  })

  it('loses no section: each is still found by its title', () => {
    const all = listed()
    assert.strictEqual(all.length, declared.length + 1, 'every declared section and the shell’s General')
    for (const section of all) {
      const found = all.filter(entry => SettingsFilters.matches(entry, { origin: 'all', query: section.label, modified: false }, index))
      assert.include(
        found.map(entry => entry.value),
        section.value,
        `searching “${section.label}” finds it`,
      )
    }
  })
})

describe('Settings’ list arranged by `web.settingsNav`', () => {
  const values = () => new Map(listed().map(section => [section.label, section.value]))

  it('draws the named headings in order, under their labels, and gathers the rest under one trailing heading', () => {
    const byLabel = values()
    const at = (label: string) => byLabel.get(label) ?? ''
    const nav = [
      { title: '', sections: [{ section: 'general' }, { section: at('Keybindings') }] },
      { title: 'Agents', sections: [{ section: at('Accounts'), label: 'Providers' }, { section: 'plugin:nowhere' }] },
    ]
    const arranged = SettingsFilters.arrange(listed(), nav)
    assert.deepStrictEqual(
      arranged.slice(0, 2).map(group => [group.title, group.sections.map(section => section.label)]),
      [
        ['', ['General', 'Keybindings']],
        ['Agents', ['Providers']],
      ],
    )
    const rest = arranged[2]
    assert.strictEqual(rest?.title, 'Plugins')
    assert.strictEqual(arranged.length, 3)
    assert.strictEqual(rest?.sections.length, listed().length - 3, 'every section the headings leave out, once')
  })

  it('gives a named section the icon the arrangement maps it to', () => {
    const arranged = SettingsFilters.arrange(listed(), [{ title: '', sections: [{ section: 'general', icon: 'palette' }] }])
    assert.strictEqual(arranged[0]?.sections[0]?.icon, iconMasks.palette)
  })

  it('keeps the built-in headings while nothing is arranged', () => {
    assert.deepStrictEqual(SettingsFilters.arrange(listed(), []), SettingsFilters.group(listed()))
  })
})
