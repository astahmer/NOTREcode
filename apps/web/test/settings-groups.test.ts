import { assert, describe, it } from '@effect/vitest'
import { islands } from '../src/web/effect-ui/islands.ts'
import { SettingsGroups, type SettingsIndex, type SettingsSection } from '../src/web/settings-groups.ts'

const section = (value: string, label: string, over: Partial<SettingsSection> = {}): SettingsSection => ({
  value,
  label,
  group: 'harness',
  category: 'general',
  plugin: '',
  icon: '',
  keywords: '',
  description: '',
  ...over,
})

const index: SettingsIndex = {
  plugins: [
    { id: 'web', title: 'Web', description: '', settings: [{ key: 'web.busyEnter', description: 'What Enter does in a thread while a turn runs.' }] },
    { id: 'webmcp', title: 'WebMCP', description: '', settings: [{ key: 'webmcp.pageActions', description: 'Register the page actions as tools.' }] },
    { id: 'budgets', title: 'Budgets', description: 'Spend limits.', settings: [{ key: 'budgets.enabled', description: 'Load the budgets plugin.' }] },
    { id: 'runtime', title: 'Runtime', description: '', settings: [{ key: 'approvals.mode', description: 'When agents ask before acting.' }] },
    { id: 'empty', title: 'Empty', description: '', settings: [] },
  ],
  modified: ['webmcp.pageActions'],
}

const listed = [
  section('general', 'General', { plugin: 'web' }),
  section('plugins', 'Plugins'),
  section('island:health', 'Health', { category: 'advanced' }),
  section('plugin:webmcp.settings', 'WebMCP', { group: 'plugins', category: 'plugins', plugin: 'webmcp', keywords: 'browser agent pair' }),
]

const values = (sections: ReadonlyArray<SettingsSection>) => sections.map(entry => entry.value)
const none = { origin: 'all', query: '', modified: false } as const

describe('Settings sections grouping', () => {
  it('puts the sections under their headings in a fixed order and leaves an empty heading out', () => {
    const groups = SettingsGroups.group([
      section('island:health', 'Health', { category: 'advanced' }),
      section('config:x', 'X', { group: 'plugins', category: 'plugins' }),
      section('general', 'General'),
      section('island:models', 'Models', { category: 'models' }),
      section('plugin:members', 'Members', { category: 'people' }),
    ])
    assert.deepStrictEqual(
      groups.map(group => group.title),
      ['General', 'People & sharing', 'Agents & models', 'Advanced', 'Plugins'],
    )
  })

  it('adds a settings form for each enabled plugin with settings and no section of its own', () => {
    assert.deepStrictEqual(values(SettingsGroups.generic(listed, index, undefined)), ['config:budgets', 'config:runtime'])
    assert.deepStrictEqual(
      values(SettingsGroups.generic(listed, index, ['web', 'webmcp'])),
      ['config:runtime'],
      'a plugin the page knows is off gets no section; one with no switch is always on',
    )
    const [budgets] = SettingsGroups.generic(listed, index, ['budgets'])
    assert.deepInclude(budgets, { label: 'Budgets', group: 'plugins', category: 'plugins', plugin: 'budgets', description: 'Spend limits.' })
    // A title the server made from an id (`mcp` → Mcp) reads with its acronym in capitals (dogfood 2026-12-04 #17).
    const mcp = { id: 'mcp', title: 'Mcp', description: '', settings: [{ key: 'mcp.port', description: 'The port.' }] }
    assert.strictEqual(SettingsGroups.generic([], { plugins: [mcp], modified: [] }, undefined)[0]?.label, 'MCP')
  })

  it('a row that only opens a panel leaves its plugin’s settings form a page of its own', () => {
    const linked = [...listed, section('plugin:budgets.view', 'Budgets', { plugin: 'budgets', opens: 'budgets' })]
    assert.deepStrictEqual(values(SettingsGroups.generic(linked, index, undefined)), ['config:budgets', 'config:runtime'])
  })

  it('names a plugin’s settings page apart from its link row, so the two never share one name', () => {
    const linked = [...listed, section('plugin:budgets.view', 'Budgets', { plugin: 'budgets', opens: 'budgets' })]
    const labels = SettingsGroups.generic(linked, index, undefined).map(entry => entry.label)
    assert.deepStrictEqual(labels, ['Budgets settings', 'Runtime'])
  })

  it('the search finds a section by its words or by a setting’s label, key or description', () => {
    const found = (query: string) => values(listed.filter(entry => SettingsGroups.matches(entry, { ...none, query }, index)))
    assert.deepStrictEqual(found('BROWSER'), ['plugin:webmcp.settings'], 'by keyword, case-insensitively')
    assert.deepStrictEqual(found('turn runs'), ['general'], 'by a setting’s description: every word must match')
    assert.deepStrictEqual(found('page actions'), ['plugin:webmcp.settings'], 'by the label a person reads')
    assert.deepStrictEqual(found('webmcp.pageActions'), ['plugin:webmcp.settings'], 'by the key')
    assert.deepStrictEqual(found(''), values(listed))
  })

  it('Modified keeps the sections whose plugin has a changed setting, and the search then reads only those', () => {
    const modified = (query: string) => values(listed.filter(entry => SettingsGroups.matches(entry, { ...none, modified: true, query }, index)))
    assert.deepStrictEqual(modified(''), ['plugin:webmcp.settings'])
    assert.deepStrictEqual(modified('turn runs'), [])
    assert.isTrue(SettingsGroups.searching({ query: '', modified: true }))
    assert.isFalse(SettingsGroups.searching({ query: '  ', modified: false }))
  })

  it('the origin switch keeps notrecode’s own or the plugins’ sections, and counts each', () => {
    assert.deepStrictEqual(values(listed.filter(entry => SettingsGroups.inOrigin(entry, 'plugins'))), ['plugin:webmcp.settings'])
    assert.deepStrictEqual(SettingsGroups.counts(listed), { all: 4, harness: 3, plugins: 1 })
  })

  it('names a setting for a person from its key', () => {
    assert.strictEqual(SettingsGroups.labelOf('webmcp.pageActions'), 'Page actions')
    assert.strictEqual(SettingsGroups.labelOf('budgets.enabled'), 'Budgets enabled')
    assert.strictEqual(SettingsGroups.labelOf('runs.poll-interval'), 'Poll interval')
    // Acronyms read in capitals (dogfood 2026-12-04 #17).
    assert.strictEqual(SettingsGroups.labelOf('ai-accounts.enabled'), 'AI accounts enabled')
    assert.strictEqual(SettingsGroups.labelOf('mcp.serverUrl'), 'Server URL')
    assert.strictEqual(SettingsGroups.labelOf('tools.idle'), 'Idle')
  })

  it('never lets two Settings tabs differ only by a trailing s', () => {
    // A tab is picked by reading its label: `Session` and `Sessions` would read as one tab spelled two ways, so the two
    // labels name what each tab is about instead of the noun they share.
    const labels = new Map<string, { id: string; label: string }>()
    for (const entry of islands.filter(island => island.place === 'settings')) {
      const stem = entry.label.toLowerCase().replace(/s$/u, '')
      const taken = labels.get(stem)
      assert.isUndefined(taken, `Settings tabs ${taken?.id} ("${taken?.label}") and ${entry.id} ("${entry.label}") differ only by a trailing s`)
      labels.set(stem, entry)
    }
  })
})
