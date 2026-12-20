import { assert, describe, it } from '@effect/vitest'
import { accountsSettingsSection, harnessesSettingsSection } from '@notrecode/ai-accounts/ui-metadata'
import { agentsSettingsLink } from '@notrecode/agents/ui-metadata'
import { historySettingsSection, portableSettingsSection, profileSettingsSection } from '@notrecode/config/ui-metadata'
import { decisionsSettingsSection } from '@notrecode/decide/ui-metadata'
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
import { SettingsGroups } from '../src/web/settings-groups.ts'
import { SettingsSectionsPart } from '../src/web/shell/settings-sections-part.ts'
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
  historySettingsSection,
  decisionsSettingsSection,
  secretsSettingsLink,
  portableSettingsSection,
  mcpServersSettingsSection,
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
    const { _tag, source, ...section } = { source: undefined, ...entry }
    registry.registerSettingsSection(section)
  }
  return SettingsSectionsPart.sections(registry, index, undefined)
}

const headings = () => SettingsGroups.group(listed()).map(group => [group.title, group.sections.map(section => section.label)] as const)

describe('Settings’ left list order', () => {
  it('puts people and sharing under one heading right after General, You first and the sign-out timer last', () => {
    assert.deepStrictEqual(headings(), [
      ['General', ['General', 'Plugins', 'Notification rules', 'Fork', 'Setup']],
      ['People & sharing', ['You', 'Members', 'Sharing', 'Multiplayer', 'Presence', 'Signed-in browsers', 'Devices', 'Sign-out timer']],
      [
        'Agents & models',
        ['Accounts', 'Models', 'Agent directory', 'Harnesses', 'MCP servers', 'Secrets', 'Decisions', 'Profiles', 'Export and import', 'History'],
      ],
    ])
  })

  it('gives each People & sharing row a glyph of its own, so the rows read apart at a glance', () => {
    const people = SettingsGroups.group(listed()).find(group => group.category === 'people')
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
      const found = all.filter(entry => SettingsGroups.matches(entry, { origin: 'all', query: section.label, modified: false }, index))
      assert.include(
        found.map(entry => entry.value),
        section.value,
        `searching “${section.label}” finds it`,
      )
    }
  })
})
