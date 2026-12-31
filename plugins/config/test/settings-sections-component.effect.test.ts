// @vitest-environment happy-dom
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { SettingsSections, SettingsSectionsEvents, SettingsSectionsMessage } from '../src/ui/settings-sections-component.ts'
import { type SettingsSectionsFacts, settingsSectionsFacts } from '../src/ui/settings-sections-facts.ts'

/**
 * Settings' section list as an Effect UI island (`plugins/config`): the shell keeps the search, the filters, the
 * focused row and the phone's push (`plugins/config/src/ui/settings-sections-part.ts`), because its commands and the
 * address bar act on them, and draws the search and the shown section's panel itself. The island draws the All /
 * NOTREcode / Plugins switch, the grouped tablist with an icon per row and the phone's Back, and reports every choice up.
 */

const facts = (seed: Partial<SettingsSectionsFacts> = {}): SettingsSectionsFacts => ({
  groups: [
    {
      title: 'General',
      category: 'general',
      sections: [
        { value: 'general', label: 'General', icon: 'i-settings', index: 0, opens: '', plugin: '' },
        { value: 'profile', label: 'Profile', icon: 'i-users', index: 1, opens: '', plugin: '' },
      ],
    },
    { title: 'Data', category: 'data', sections: [{ value: 'usage', label: 'Usage', icon: 'i-clock', index: 2, opens: '', plugin: '' }] },
  ],
  folders: [],
  rail: [],
  counts: { all: 3, harness: 2, plugins: 1 },
  origin: 'all',
  query: '',
  modified: false,
  focused: 'general',
  selected: 'general',
  activeLabel: 'General',
  phone: false,
  chrome: 'full',
  pushed: false,
  asked: [],
  ...seed,
})

const opened = (seed: Partial<SettingsSectionsFacts> = {}) =>
  Effect.gen(function* () {
    settingsSectionsFacts.publish(facts(seed))
    return yield* HtmlScene.make(SettingsSections, {})
  })

const row = (value: string) => Locator.attr('data-settings-section', value)

describe('web: Settings sections island', () => {
  /** Owner round 36 (image 12): a long section list with no way to find one but scrolling (VS Code's and Linear's settings filter). */
  it.effect('a filter at the top narrows the sections and their headings, and Escape clears it (r36-img12)', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const filter = Locator.attr('id', 'settings-sections-filter')
      s.expect(filter)
        .toHaveAttribute('aria-label', 'Filter sections')
        .type(filter, 'usa')
        .expect(row('usage'))
        .toExist()
        .expect(row('general'))
        .toBeAbsent()
        .expect(Locator.attr('data-settings-group', 'General'))
        .toBeAbsent()
        .type(filter, 'zzz')
        .expect(Locator.attr('id', 'settings-sections-empty'))
        .toHaveText('No section matches.')
        .keydown(filter, 'Escape')
        .expect(filter)
        .toHaveValue('')
        .expect(row('general'))
        .toExist()
    }),
  )

  it.effect('draws one vertical tablist, grouped, with the shown section as the tab stop', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(HtmlLocator.role('tablist', { name: 'Settings sections' }))
        .toHaveAttribute('aria-orientation', 'vertical')
        .expect(Locator.attr('data-settings-group', 'General'))
        .toExist()
        .expect(Locator.attr('data-settings-group', 'Data'))
        .toExist()
        .expect(Locator.attr('id', 'settings-section-0'))
        .toHaveAttribute('aria-selected', 'true')
        .expect(Locator.attr('id', 'settings-section-0'))
        .toHaveAttribute('tabindex', '0')
        .expect(Locator.attr('id', 'settings-section-0'))
        .toHaveAttribute('aria-controls', 'settings-section-panel')
        .expect(row('usage'))
        .toHaveAttribute('tabindex', '-1')
        .expect(row('usage'))
        .toHaveAttribute('aria-selected', 'false')
        .expect(row('usage'))
        .toHaveText('Usage')
        .expect(Locator.attr('data-settings-origin-filter', 'all'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-settings-origin-filter', 'harness'))
        .toHaveText('NOTREcode2')
        // The switch sits in its own wrapper, which `web.settingsFrame: wide` hides.
        .expect(Locator.attr('data-part', 'settings-origins'))
        .toHaveText(/^All.*NOTREcode.*Plugins/u)
        .expect(Locator.attr('id', 'settings-section-back'))
        .toBeAbsent()
    }),
  )

  it.effect("a Plugins row's glyph wears its plugin's view tone, the one its rail icon, tab and palette row wear", () =>
    Effect.gen(function* () {
      const plugins = [
        { value: 'plugin:webmcp', label: 'WebMCP', icon: 'i-globe', index: 0, opens: '', plugin: 'webmcp' },
        { value: 'config:docklayout', label: 'Layout', icon: 'i-columns', index: 1, opens: '', plugin: 'docklayout' },
      ]
      const s = yield* opened({ groups: [{ title: 'Plugins', category: 'plugins', sections: plugins }], focused: 'plugin:webmcp', selected: 'plugin:webmcp' })
      const glyph = (value: string) => s.get(Locator.inside(row(value), Locator.attr('aria-hidden', 'true')))?.attrs?.['class'] ?? ''
      assert.include(glyph('plugin:webmcp'), viewToneOf('webmcp').ink)
      assert.include(glyph('config:docklayout'), viewToneOf('docklayout').ink)
    }),
  )

  it.effect('Modified with nothing modified says nothing differs, not that a search missed (dogfood 2026-12-04 #16)', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.subscription('facts', SettingsSectionsMessage.Received({ facts: facts({ groups: [], modified: true, query: '', selected: '' }) }))
      s.expect(Locator.attr('id', 'settings-sections-empty')).toHaveText('Nothing differs from the defaults.')
      s.subscription('facts', SettingsSectionsMessage.Received({ facts: facts({ groups: [], modified: true, query: 'zzz', selected: '' }) }))
      s.expect(Locator.attr('id', 'settings-sections-empty')).toHaveText('No section matches.')
    }),
  )

  it.effect('the All / NOTREcode / Plugins switch reports the origin, and a narrowed list that matches nothing says so', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-settings-origin-filter', 'plugins')).emitted(SettingsSectionsEvents.ChoseOrigin({ origin: 'plugins' }))
      s.subscription('facts', SettingsSectionsMessage.Received({ facts: facts({ groups: [], origin: 'plugins', selected: '' }) }))
      s.expect(Locator.attr('data-settings-origin-filter', 'plugins'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('id', 'settings-sections-empty'))
        .toHaveText('No section matches.')
    }),
  )

  it.effect('the arrows, Home and End move the focus through the rows and wrap; Enter and a click open a section', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.keydown(row('general'), 'ArrowDown').emitted(SettingsSectionsEvents.Focused({ value: 'profile' }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(row('profile')).toHaveAttribute('tabindex', '0')
      s.keydown(row('profile'), 'End').emitted(SettingsSectionsEvents.Focused({ value: 'usage' }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.keydown(row('usage'), 'ArrowDown').emitted(SettingsSectionsEvents.Focused({ value: 'general' }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.keydown(row('general'), 'ArrowUp').emitted(SettingsSectionsEvents.Focused({ value: 'usage' }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.keydown(row('usage'), 'Home').emitted(SettingsSectionsEvents.Focused({ value: 'general' }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.keydown(row('general'), 'Tab').expectIgnored()
      s.keydown(row('usage'), 'Enter').emitted(SettingsSectionsEvents.Opened({ value: 'usage', push: false }))
      // A click starts with the pointerdown that lets a row be dragged onto the rail.
      s.click(row('profile'))
        .emitted(SettingsSectionsEvents.PressedSource({ kind: 'settings-section', section: 'profile', title: 'Profile', x: 0, y: 0 }))
        .emitted(SettingsSectionsEvents.Opened({ value: 'profile', push: false }))
    }),
  )

  /**
   * Owner r70 council: a phone stacked "Search settings" over "Filter sections", two fields for one search. As VS Code's
   * single settings search does, the phone keeps the one above the list, which already narrows the sections by their
   * names and by the settings they hold (`SettingsFilters.matches`); the list's own filter is the wide screen's.
   */
  it.effect('a phone draws no second filter over its list: the settings search above it narrows the sections', () =>
    Effect.gen(function* () {
      const phone = yield* opened({ phone: true })
      phone.expect(Locator.attr('id', 'settings-sections-filter')).toBeAbsent().expect(row('general')).toExist()
      const wide = yield* opened()
      wide.expect(Locator.attr('id', 'settings-sections-filter')).toExist()
    }),
  )

  /** NOTREt3 third pass (^n3t3s3wp): t3code's settings list, one "Search" with its `/`, no origin switch, an icon rail on a phone. */
  it.effect('the crumb chrome keeps one Search with its / and no origin switch; a phone shows an icon rail that opens in place', () =>
    Effect.gen(function* () {
      const wide = yield* opened({ chrome: 'crumb', groups: [{ ...facts().groups[0]!, title: '' }, facts().groups[1]!] })
      const filter = Locator.attr('id', 'settings-sections-filter')
      wide
        .expect(filter)
        .toHaveAttribute('placeholder', 'Search')
        .expect(filter)
        .toHaveAttribute('aria-keyshortcuts', '/')
        .expect(Locator.attr('data-settings-origin-filter', 'all'))
        .toBeAbsent()
        .expect(Locator.text('Data'))
        .toExist()
      wide.keydown(row('general'), '/').expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      const phone = yield* opened({ chrome: 'crumb', phone: true })
      phone
        .expect(Locator.attr('data-settings-group-toggle', 'Data'))
        .toBeAbsent()
        .expect(row('usage'))
        .toHaveAttribute('aria-label', 'Usage')
        .expect(Locator.attr('data-settings-origin-filter', 'all'))
        .toBeAbsent()
      phone.keydown(row('usage'), 'Enter').emitted(SettingsSectionsEvents.Opened({ value: 'usage', push: false }))
    }),
  )

  it.effect('a phone folds the groups, opens a section pushed under Back alone, and Back returns the focus to the row', () =>
    Effect.gen(function* () {
      const s = yield* opened({ phone: true })
      const data = Locator.attr('data-settings-group-toggle', 'Data')
      // The group of the section read last is open; the others are one line each, with their count.
      s.expect(row('general')).toExist()
      s.expect(row('usage')).toBeAbsent()
      s.expect(data).toHaveText('Data1').expect(data).toHaveAttribute('aria-expanded', 'false')
      s.click(data)
      s.expect(data).toHaveAttribute('aria-expanded', 'true')
      s.click(row('usage'))
        .emitted(SettingsSectionsEvents.PressedSource({ kind: 'settings-section', section: 'usage', title: 'Usage', x: 0, y: 0 }))
        .emitted(SettingsSectionsEvents.Opened({ value: 'usage', push: true }))
      s.subscription(
        'facts',
        SettingsSectionsMessage.Received({ facts: facts({ phone: true, pushed: true, selected: 'usage', focused: 'usage', activeLabel: 'Usage' }) }),
      )
      s.expect(HtmlLocator.role('tablist', { name: 'Settings sections' }))
        .toBeAbsent()
        .expect(Locator.attr('id', 'settings-section-back'))
        .toHaveText('Back')
        // The section's own panel writes its title.
        .expect(Locator.text('Usage'))
        .toBeAbsent()
      s.click(Locator.attr('id', 'settings-section-back')).emitted(SettingsSectionsEvents.Back())
      s.subscription('facts', SettingsSectionsMessage.Received({ facts: facts({ phone: true, selected: 'usage', focused: 'usage', activeLabel: 'Usage' }) }))
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.expect(row('usage')).toHaveAttribute('aria-selected', 'true')
    }),
  )
})
