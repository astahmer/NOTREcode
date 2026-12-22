import { assert, describe, it } from '@effect/vitest'
import { profileSettingsSection } from '@notrecode/config/ui-metadata'
import { pushSettingsSection } from '@notrecode/inbox/ui-metadata'
import { profileSection } from '@notrecode/participants/ui-metadata'
import { setupSettingsSection } from '@notrecode/plugin-manager/ui-metadata'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { SettingsGroups } from '@notrecode/web-plugin/settings-groups'
import { SettingsSectionsPart } from '@notrecode/config/web/settings-sections-part'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'

const index = { plugins: [], modified: [] }

const contributed = (enabled: ReadonlyArray<string> | undefined) => {
  const registry = createRegistry<ShellBodyRequirements>()
  // What `registerContributions` registers for a `SettingsSection` entry: the section without its tag and source.
  registry.registerSettingsSection({
    plugin: pushSettingsSection.plugin,
    id: pushSettingsSection.id,
    title: pushSettingsSection.title,
    group: pushSettingsSection.group,
    icon: pushSettingsSection.icon,
    keywords: pushSettingsSection.keywords,
  })
  return SettingsSectionsPart.sections(registry, index, enabled).filter(entry => entry.value.startsWith('plugin:'))
}

describe('Settings lists what plugins registered', () => {
  it('lists a nested plugin’s section that plugins.list does not name, as Settings › Notifications from web-push', () => {
    assert.deepStrictEqual(
      contributed(['inbox', 'webmcp']).map(entry => [entry.value, entry.label, entry.group]),
      [['plugin:web-push.settings', 'Notifications', 'plugins']],
    )
  })
})

describe('Settings › Setup', () => {
  it('lists Setup under General, beside General and Plugins, so the first run is reachable again', () => {
    // Setup is the plugin-manager's section (5fd0935228ab moved it out of the shell): register it the way
    // `registerContributions` does, then read the list a person sees.
    const registry = createRegistry<ShellBodyRequirements>()
    registry.registerSettingsSection({
      plugin: setupSettingsSection.plugin,
      id: setupSettingsSection.id,
      title: setupSettingsSection.title,
      group: setupSettingsSection.group,
      category: setupSettingsSection.category,
      icon: setupSettingsSection.icon,
      keywords: setupSettingsSection.keywords,
    })
    const sections = SettingsSectionsPart.sections(registry, index, undefined)
    const setup = sections.find(entry => entry.value === 'plugin:setup')
    assert.deepStrictEqual([setup?.label, setup?.group, setup?.category], ['Setup', 'harness', 'general'])
  })
})

/**
 * The two sections a person may mean by "profile": yours (participants) and the configuration profiles (config). Both
 * are registered the way `registerContributions` registers a `SettingsSection`: its fields, without tag and source.
 */
const profiles = () =>
  [profileSection, profileSettingsSection].map(section => {
    const registry = createRegistry<ShellBodyRequirements>()
    registry.registerSettingsSection({
      plugin: section.plugin,
      id: section.id,
      title: section.title,
      group: section.group,
      icon: section.icon,
      keywords: section.keywords,
    })
    return SettingsSectionsPart.sections(registry, index, undefined).find(entry => entry.value === `plugin:${section.id}`)
  })

describe('Settings search tells your identity from the configuration profiles', () => {
  const found = (query: string) =>
    profiles()
      .filter(entry => entry !== undefined && SettingsGroups.matches(entry, { origin: 'all', query, modified: false }, index))
      .map(entry => entry?.label)

  it('finds “You” by participant or user profile, and “Profiles” by config profile, from their own words', () => {
    assert.deepStrictEqual(found('participant'), ['You'])
    assert.deepStrictEqual(found('user profile'), ['You'])
    assert.deepStrictEqual(found('config profile'), ['Profiles'])
  })
})
