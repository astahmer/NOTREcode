import { SettingsCategory, settingsCategoryTitles, type SettingsNav } from '@notrecode/runtime-contracts/settings-category'
import { settingLabel } from '@notrecode/web-plugin/settings-form/labels'
import { iconMasks, isMask } from './icons.ts'
import type { SettingsIndex, SettingsSection } from './settings-groups.ts'

/**
 * Finding a section in Settings' list, as data a unit test pins without a page: the headings, the origin filter
 * (All / notrecode / Plugins), the search over section words and every setting's key and description, and the Modified
 * filter. Apart from `settings-groups.ts`, so the first page load does not carry it.
 */

interface SettingsSectionGroup {
  readonly title: string
  readonly category: SettingsCategory
  readonly sections: ReadonlyArray<SettingsSection>
}

interface SettingsFilter {
  readonly origin: 'all' | 'harness' | 'plugins'
  readonly query: string
  readonly modified: boolean
}

const wordsOf = (query: string) =>
  query
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')

const hasEvery = (text: string, words: ReadonlyArray<string>) => {
  const haystack = text.toLowerCase()
  return words.every(word => haystack.includes(word))
}

/**
 * The plugin whose views a shown section's `Open …` row offers (r85 forms, item 5). A plugin's own section
 * (`plugin:<id>`) names it; the shell's page for a plugin's settings (`config:<plugin>`) draws that plugin's settings, so
 * it is what the page is about; `general`, the checklist and an island name none.
 */
const shownPlugin = (section: SettingsSection | undefined): string => {
  if (section === undefined) return ''
  if (section.plugin !== '') return section.plugin
  return section.value.startsWith('config:') ? section.value.slice('config:'.length) : ''
}

type SettingsIndexSetting = SettingsIndex['plugins'][number]['settings'][number]

const settingMatches = (setting: SettingsIndexSetting, filter: SettingsFilter, index: SettingsIndex, words: ReadonlyArray<string>) =>
  (!filter.modified || index.modified.includes(setting.key)) && hasEvery(`${settingLabel(setting.key)} ${setting.key} ${setting.description}`, words)

/** Whether a section stays listed under the search and the Modified filter. */
const matches = (section: SettingsSection, filter: SettingsFilter, index: SettingsIndex): boolean => {
  const settings = index.plugins.find(plugin => plugin.id === section.plugin)?.settings ?? []
  if (filter.modified && !settings.some(setting => index.modified.includes(setting.key))) return false
  const words = wordsOf(filter.query)
  if (words.length === 0) return true
  return (
    hasEvery(`${section.label} ${section.keywords} ${section.description}`, words) || settings.some(setting => settingMatches(setting, filter, index, words))
  )
}

/**
 * Whether the search results draw any of this section's settings, so a pick from the narrowed list can scroll to them.
 * A section found by its own words alone (Phone lock by `pin`) draws nothing there: a pick shows the section itself.
 */
const inResults = (section: SettingsSection, filter: SettingsFilter, index: SettingsIndex): boolean => {
  const plugin = shownPlugin(section)
  const settings = index.plugins.find(entry => entry.id === plugin)?.settings ?? []
  const words = wordsOf(filter.query)
  return settings.some(setting => settingMatches(setting, filter, index, words))
}

const inOrigin = (section: SettingsSection, origin: SettingsFilter['origin']) => origin === 'all' || section.group === origin

/** How many sections each origin holds, under the search: what the segmented control's counts say. */
const counts = (sections: ReadonlyArray<SettingsSection>) => ({
  all: sections.length,
  harness: sections.filter(section => section.group === 'harness').length,
  plugins: sections.filter(section => section.group === 'plugins').length,
})

/** The sections under their headings, in the fixed heading order; an empty heading is left out. */
const group = (sections: ReadonlyArray<SettingsSection>): ReadonlyArray<SettingsSectionGroup> =>
  SettingsCategory.literals.flatMap(category => {
    const grouped = sections.filter(section => section.category === category)
    return grouped.length === 0 ? [] : [{ title: settingsCategoryTitles[category], category, sections: grouped }]
  })

/**
 * The sections under the headings `web.settingsNav` names, in its order and under its labels; the heading marked `rest`
 * (or a trailing `Plugins` one) gathers every section the others leave out. An empty arrangement keeps `group`'s headings.
 * A heading takes its first section's category, which only tones its rows' glyphs.
 */
const arrange = (sections: ReadonlyArray<SettingsSection>, nav: SettingsNav): ReadonlyArray<SettingsSectionGroup> => {
  if (nav.length === 0) return group(sections)
  const named = new Set(nav.flatMap(heading => heading.sections.map(entry => entry.section)))
  const rest = sections.filter(section => !named.has(section.value))
  const headings = nav.some(heading => heading.rest === true) ? nav : [...nav, { title: settingsCategoryTitles.plugins, sections: [], rest: true }]
  return headings.flatMap(heading => {
    const listed = heading.sections.flatMap(entry => {
      const section = sections.find(each => each.value === entry.section)
      if (section === undefined) return []
      const icon = entry.icon === undefined || !isMask(entry.icon) ? section.icon : iconMasks[entry.icon]
      return [entry.label === undefined && icon === section.icon ? section : { ...section, ...(entry.label === undefined ? {} : { label: entry.label }), icon }]
    })
    const grouped = heading.rest === true ? [...listed, ...rest] : listed
    const first = grouped[0]
    return first === undefined ? [] : [{ title: heading.title, category: first.category, sections: grouped }]
  })
}

/** A search or the Modified filter is on: the page shows the matching settings rather than one section. */
const searching = (filter: Pick<SettingsFilter, 'query' | 'modified'>) => filter.modified || filter.query.trim() !== ''

/** The list's headings and filters, as one entry point: the Settings part reads it, the unit test pins it. */
export class SettingsFilters {
  static readonly matches = matches
  static readonly inResults = inResults
  static readonly inOrigin = inOrigin
  static readonly counts = counts
  static readonly group = group
  static readonly arrange = arrange
  static readonly searching = searching
  static readonly labelOf = settingLabel
  /** The plugin whose views a shown section's `Open …` row offers. */
  static readonly shownPlugin = shownPlugin
}
