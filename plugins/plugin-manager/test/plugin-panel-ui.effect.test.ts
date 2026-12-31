import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { PluginAnatomy, PluginDetail } from '../src/contracts.ts'
import { AnatomyCard } from '../src/ui/anatomy-card.ts'
import { AskRevertVersion, LoadPlugin, LoadShot, LoadVersions, PluginPanelMessage, PluginPanelNoDeps, RevertVersion } from '../src/ui/plugin.ts'

const detail = (id: string, extra: Partial<PluginDetail> = {}): PluginDetail => ({
  id,
  name: id,
  description: `${id} does a thing`,
  kind: 'builtin',
  status: 'enabled',
  version: '1.0.0',
  source: 'builtin',
  exposes: [],
  calls: [],
  permissions: [],
  missing: [],
  placement: 'local',
  configurable: false,
  area: 'general',
  icon: null,
  screenshots: 0,
  core: false,
  hosts: [],
  tags: [],
  onboarding: 0,
  diagnostics: [],
  config: null,
  configSchema: null,
  settings: { installation: { enabled: null, config: null }, project: null },
  requires: [],
  lock: null,
  steps: [],
  gallery: [],
  pitch: null,
  useCases: [],
  ...extra,
})

const anatomy = (id: string, extra: Partial<PluginAnatomy> = {}): PluginAnatomy => ({
  id,
  name: id,
  area: 'general',
  status: 'enabled',
  operations: [],
  contributions: [],
  ui: [],
  cli: [],
  tui: [],
  settings: [],
  requires: [],
  calls: [],
  dependents: { turnsOff: [], degrades: [] },
  ...extra,
})

const inbox = PluginPanelMessage.Loaded({
  detail: detail('inbox', { configurable: true }),
  anatomy: anatomy('inbox', {
    operations: ['inbox.list'],
    ui: [{ plugin: 'inbox', kind: 'slot', id: 'inbox.badge', title: 'Unread notices', slot: 'thread.row.badges' }],
    settings: ['inbox.directory'],
    requires: [{ id: 'threads', range: null, found: '0.3.0', on: true }],
  }),
  impact: null,
})

const noVersions = PluginPanelMessage.VersionsLoaded({ notes: [], unread: [], entries: [] })

const usage = PluginPanelMessage.Loaded({ detail: detail('usage'), anatomy: anatomy('usage', { operations: ['usage.report'] }), impact: null })

describe('the plugin panel (VS Code extension editor, JetBrains plugin page)', () => {
  it.effect('names its tab after the plugin and leaves empty tabs out', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(LoadPlugin, usage)
        .emitted(IslandEvents.TitleChanged({ title: 'usage' }))
        .resolve(LoadVersions, noVersions)
        .expect(Locator.attr('data-plugin-tab', 'contributions'))
        .toExist()
        .expect(Locator.attr('data-plugin-tab', 'settings'))
        .toBeAbsent()
        .expect(Locator.attr('data-plugin-tab', 'dependencies'))
        .toBeAbsent()
    }),
  )

  it.effect('two panels keep their own plugin and tab: switching one leaves the other where it was', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(PluginPanelNoDeps, {})
      const second = yield* HtmlScene.make(PluginPanelNoDeps, {})
      first
        .resolve(LoadPlugin, inbox)
        .emitted(IslandEvents.TitleChanged({ title: 'inbox' }))
        .resolve(LoadVersions, noVersions)
      second
        .resolve(LoadPlugin, usage)
        .emitted(IslandEvents.TitleChanged({ title: 'usage' }))
        .resolve(LoadVersions, noVersions)
      first
        .click(Locator.attr('data-plugin-tab', 'dependencies'))
        .expect(Locator.attr('id', 'plugin-panel'))
        .toHaveAttribute('data-tab', 'dependencies')
        .expect(Locator.attr('data-plugin-section', 'requires'))
        .toHaveText('Needsthreads · on · 0.3.0')
      second
        .expect(Locator.attr('id', 'plugin-panel'))
        .toHaveAttribute('data-tab', 'overview')
        .expect(Locator.attr('id', 'plugin-panel'))
        .toHaveAttribute('data-plugin', 'usage')
    }),
  )

  /** Owner r26 #4 (golden rule 15): the Settings tab is Settings' own form for the plugin, never a JSON dump. */
  it.effect('the Settings tab draws Settings’ own form for the plugin', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(LoadPlugin, inbox)
        .emitted(IslandEvents.TitleChanged({ title: 'inbox' }))
        .resolve(LoadVersions, noVersions)
        .click(Locator.attr('data-plugin-tab', 'settings'))
        .expect(Locator.attr('data-plugin-settings', 'inbox'))
        .toExist()
        .expect(Locator.tag('pre'))
        .toBeAbsent()
    }),
  )

  /**
   * Owner round 35 (image 12, Policies): the Overview opened on a facts table and a box of "700 admit contributions" and
   * never said what the plugin is for. Like VS Code's extension page and Raycast's store page it now leads with the
   * catalog pitch and the numbered real-world use cases, facts in a quiet aside, and the anatomy moves to Contributions.
   */
  it.effect('the Overview leads with what the plugin is for: its pitch and real-world use cases, facts aside (r35-img12)', () =>
    Effect.gen(function* () {
      const policies = PluginPanelMessage.Loaded({
        detail: detail('policies', {
          name: 'Policies',
          pitch: 'Deny policies: a call matching a rule is refused whatever the approval mode.',
          useCases: [
            '**Never let an agent force-push**: a rule on `shell.run` refuses it even in full-access mode.',
            '**Test a rule before saving it**: `notre policies check` says whether a call would be refused.',
          ],
        }),
        anatomy: anatomy('policies', { operations: ['policies.list', 'policies.check'], contributions: [{ operation: 'tools.call', phase: 'admit' }] }),
        impact: null,
      })
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(LoadPlugin, policies)
        .emitted(IslandEvents.TitleChanged({ title: 'Policies' }))
        .resolve(LoadVersions, noVersions)
        .expect(Locator.attr('data-plugin-pitch', ''))
        .toHaveText('Deny policies: a call matching a rule is refused whatever the approval mode.')
        .expect(Locator.attr('data-plugin-use-case', '0'))
        .toHaveText('Never let an agent force-push: a rule on shell.run refuses it even in full-access mode.')
        .expect(Locator.inside(Locator.attr('data-plugin-use-case', '0'), Locator.tag('strong')))
        .toHaveText('Never let an agent force-push')
        .expect(Locator.inside(Locator.attr('data-plugin-use-case', '1'), Locator.tag('code')))
        .toHaveText('notre policies check')
        .expect(Locator.attr('data-plugin-facts', ''))
        .toExist()
        .expect(Locator.attr('id', 'plugin-anatomy'))
        .toBeAbsent()
        .click(Locator.attr('data-plugin-tab', 'contributions'))
        .expect(Locator.attr('id', 'plugin-anatomy'))
        .toExist()
    }),
  )

  it.effect('Contributions draws the generated anatomy: needs → plugin → reaches', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(LoadPlugin, inbox)
        .emitted(IslandEvents.TitleChanged({ title: 'inbox' }))
        .resolve(LoadVersions, noVersions)
        .click(Locator.attr('data-plugin-tab', 'contributions'))
        .expect(Locator.attr('data-anatomy-column', 'needs'))
        .toHaveText('NeedsPluginsthreads')
        .expect(Locator.attr('data-anatomy-column', 'plugin'))
        .toHaveText('inboxinbox.list')
        .expect(Locator.attr('data-anatomy-column', 'reaches'))
        .toHaveText('ReachesUIUnread notices · thread.row.badges')
    }),
  )

  it.effect('over 40 nodes each group folds to a count with an expander; the diagram is a mermaid block, code while no plugin draws it', () =>
    Effect.gen(function* () {
      const operations = Array.from({ length: 45 }, (_, index) => `big.op${index}`)
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(LoadPlugin, PluginPanelMessage.Loaded({ detail: detail('big'), anatomy: anatomy('big', { operations }), impact: null }))
        .emitted(IslandEvents.TitleChanged({ title: 'big' }))
        .resolve(LoadVersions, noVersions)
        .click(Locator.attr('data-plugin-tab', 'contributions'))
        .expect(Locator.attr('data-anatomy-group', 'operations'))
        .toHaveText('45 operations')
        .click(Locator.attr('data-anatomy-expand', 'operations'))
        .expect(Locator.attr('data-anatomy-group', 'operations'))
        .toHaveText(`45 operations${operations.join('')}`)
        .click(Locator.attr('id', 'plugin-anatomy-diagram'))
        .expect(Locator.attr('data-language', 'mermaid'))
        .toHaveText(AnatomyCard.mermaid(anatomy('big', { operations })).replaceAll(/\s+/gu, ' '))
    }),
  )

  it('offers the diagram only under 60 nodes, and draws one mermaid node per group', () => {
    const small = anatomy('inbox', { operations: ['inbox.list'], requires: [{ id: 'threads', range: null, found: '0.3.0', on: true }] })
    assert.isTrue(AnatomyCard.diagramOffered(small))
    assert.isFalse(AnatomyCard.diagramOffered(anatomy('big', { operations: Array.from({ length: 60 }, (_, index) => `big.op${index}`) })))
    const source = AnatomyCard.mermaid(small)
    assert.include(source, 'flowchart LR')
    assert.include(source, 'threads')
    assert.include(source, 'plugin["inbox · inbox.list"]')
    assert.include(source, 'need0["threads"] --> plugin')
    assert.include(
      AnatomyCard.mermaid(anatomy('big', { operations: ['a.b', 'a.c'], contributions: [{ operation: 'runs.start', phase: 'observe' }] })),
      'plugin --> reach0["observe · runs.start"]',
    )
  })

  it.effect('a plugin with screenshots shows them in a carousel on its Overview (Raycast Store)', () =>
    Effect.gen(function* () {
      const gallery = [
        { file: 'artifacts/greeter-desktop-1.png', caption: 'The greeting', surface: 'desktop' as const },
        { file: 'artifacts/greeter-desktop-2.png', caption: 'Its settings', surface: 'desktop' as const },
      ]
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(
        LoadPlugin,
        PluginPanelMessage.Loaded({ detail: detail('greeter', { kind: 'installed', screenshots: 2, gallery }), anatomy: anatomy('greeter'), impact: null }),
      )
        .emitted(IslandEvents.TitleChanged({ title: 'greeter' }))
        .resolve(LoadVersions, noVersions)
        .expectExact(LoadShot.make({ id: 'greeter', file: 'artifacts/greeter-desktop-1.png' }))
        .resolve(LoadShot, PluginPanelMessage.ShotLoaded({ file: 'artifacts/greeter-desktop-1.png', src: 'data:image/png;base64,AAAA' }))
        .expect(Locator.attr('id', 'plugin-shot-caption'))
        .toHaveText('The greeting · 1 of 2')
        .expect(Locator.attr('id', 'plugin-anatomy'))
        .toBeAbsent()
        .click(Locator.attr('id', 'plugin-shot-next'))
        .expectExact(LoadShot.make({ id: 'greeter', file: 'artifacts/greeter-desktop-2.png' }))
        .resolve(LoadShot, PluginPanelMessage.ShotLoaded({ file: 'artifacts/greeter-desktop-2.png', src: 'data:image/png;base64,BBBB' }))
        .expect(Locator.attr('id', 'plugin-shot-caption'))
        .toHaveText('Its settings · 2 of 2')
        .expect(Locator.attr('id', 'plugin-shot'))
        .toHaveAttribute('src', 'data:image/png;base64,BBBB')
    }),
  )

  /**
   * Owner round 33 items 16/17, lead review (VS Code's Feature Contributions, Chrome's extension details, Raycast's
   * extension page): what a plugin provides reads by what a person meets first — what turning it off does, its UI on
   * screen (Highlight or Open), its commands by prefix (runnable), its agent tools and CLI, what it changes in other
   * plugins by target operation in words, then the plugins it uses and that use it, each linked.
   */
  it.effect('Contributions leads with what turning it off does, then screen, commands, CLI, changes to others and uses / used by', () =>
    Effect.gen(function* () {
      const accounts = PluginPanelMessage.Loaded({
        detail: detail('ai-accounts'),
        anatomy: anatomy('ai-accounts', {
          operations: ['accounts.list', 'accounts.add', 'harness.versions'],
          contributions: [
            { operation: 'models.list', phase: 'finalize' },
            { operation: 'tools.exposed', phase: 'finalize' },
            { operation: 'runs.start', phase: 'observe' },
            { operation: 'runs.start', phase: 'admit' },
          ],
          ui: [
            { plugin: 'ai-accounts', kind: 'panel', id: 'accounts', title: 'AI accounts', slot: null },
            { plugin: 'ai-accounts', kind: 'slot', id: 'accounts.status', title: 'AI accounts', slot: 'statusbar.items' },
            { plugin: 'ai-accounts', kind: 'settings', id: 'accounts', title: 'Accounts', slot: null },
          ],
          cli: [{ command: 'notre accounts list', summary: 'List the accounts' }],
          requires: [{ id: 'secrets', range: null, found: '0.1.0', on: true }],
          dependents: { turnsOff: ['fleet'], degrades: ['usage'] },
        }),
        impact: {
          id: 'ai-accounts',
          core: false,
          turnsOff: ['fleet'],
          degrades: ['usage'],
          ui: [
            { plugin: 'ai-accounts', kind: 'slot', id: 'accounts.status', title: 'AI accounts', slot: 'statusbar.items' },
            { plugin: 'fleet', kind: 'panel', id: 'fleet', title: 'Fleet', slot: null },
          ],
        },
      })
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(LoadPlugin, accounts)
        .emitted(IslandEvents.TitleChanged({ title: 'ai-accounts' }))
        .resolve(LoadVersions, noVersions)
        .click(Locator.attr('data-plugin-tab', 'contributions'))
        .expect(Locator.attr('data-plugin-impact', 'ai-accounts'))
        .toHaveText('If you disable this… 2 things leave the UI · fleet is disabled too · usage loses a feature')
        // The sections in the order a person meets them, none of them a raw id list.
        .expect(Locator.attr('data-plugin-sections', 'ai-accounts'))
        .toHaveAttribute('data-order', 'ui operations cli contributions used-by')
        .expect(Locator.attr('data-reach', 'slot:accounts.status'))
        .toHaveText('AI accountsStatus barHighlight')
        .click(Locator.attr('data-reach-show', 'slot:accounts.status'))
        .emitted(IslandEvents.RunCommand({ command: 'ui.locate', input: { slot: 'statusbar.items', item: 'accounts.status' } }))
        .click(Locator.attr('data-reach-show', 'panel:accounts'))
        .emitted(IslandEvents.OpenPanel({ kind: 'accounts', params: {} }))
        .click(Locator.attr('data-reach-show', 'settings:accounts'))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:accounts' } }))
        // Commands fold by their first word, each prefix a count; opened, each one runs from its palette form.
        .expect(Locator.attr('data-operation-area', 'accounts'))
        .toHaveText('accounts2')
        .expect(Locator.attr('data-run-operation', 'accounts.list'))
        .toBeAbsent()
        .click(Locator.attr('data-operation-area', 'accounts'))
        .click(Locator.attr('data-run-operation', 'accounts.list'))
        .emitted(IslandEvents.RunCommand({ command: 'palette.tool', input: { operation: 'accounts.list' } }))
        .expect(Locator.attr('data-plugin-section', 'cli'))
        .toHaveText('Agent tools and CLI3 agent toolsnotre accounts listList the accounts')
        // Changes to other plugins read by the operation they change, each phase in plain words.
        .expect(Locator.attr('data-hook-target', 'runs.start'))
        .toHaveText('runs.startChecks it first · Watches it')
        .expect(Locator.attr('data-hook-target', 'models.list'))
        .toHaveText('models.listAdjusts its result')
        .click(Locator.attr('data-uses', 'secrets'))
        .emitted(IslandEvents.OpenPanel({ kind: 'plugin', params: { plugin: 'secrets' } }))
        .click(Locator.attr('data-used-by', 'fleet'))
        .emitted(IslandEvents.OpenPanel({ kind: 'plugin', params: { plugin: 'fleet' } }))
    }),
  )

  it.effect('a core plugin says it stays on instead of what turning it off does', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(
        LoadPlugin,
        PluginPanelMessage.Loaded({
          detail: detail('threads', { core: true }),
          anatomy: anatomy('threads', { operations: ['threads.list'] }),
          impact: { id: 'threads', core: true, turnsOff: [], degrades: [], ui: [] },
        }),
      )
        .emitted(IslandEvents.TitleChanged({ title: 'threads' }))
        .resolve(LoadVersions, noVersions)
        .click(Locator.attr('data-plugin-tab', 'contributions'))
        .expect(Locator.attr('data-plugin-impact', 'threads'))
        .toHaveText('Always on: notrecode needs it.')
    }),
  )

  it.effect('Versions lists its change notes newest first with the unread ones marked, and its file versions with a revert that asks first', () =>
    Effect.gen(function* () {
      const notes = [
        { plugin: 'greeter', version: '1.1.0', date: '2026-12-03', lines: ['Greets in French.'] as const },
        { plugin: 'greeter', version: '1.0.0', date: '2026-12-01', lines: ['First release.'] as const },
      ]
      const entry = (id: number, status: 'active' | 'good', hash: string) => ({
        id,
        at: Date.UTC(2026, 11, id),
        manifest: `m${id}`,
        files: { 'installation/greeter.plugin.ts': hash },
        status,
      })
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(
        LoadPlugin,
        PluginPanelMessage.Loaded({ detail: detail('greeter', { kind: 'hot', version: '1.1.0+bbbbbbbbbbbbbbbb' }), anatomy: anatomy('greeter'), impact: null }),
      )
        .emitted(IslandEvents.TitleChanged({ title: 'greeter' }))
        .expectExact(LoadVersions.make({ id: 'greeter', hot: true }))
        .resolve(
          LoadVersions,
          PluginPanelMessage.VersionsLoaded({
            notes: notes.map(note => ({ ...note, lines: [...note.lines] })),
            unread: ['1.1.0@2026-12-03'],
            entries: [entry(2, 'active', 'bbbbbbbbbbbbbbbbbbbb'), entry(1, 'good', 'aaaaaaaaaaaaaaaaaaaa')],
          }),
        )
        .click(Locator.attr('data-plugin-tab', 'versions'))
        .expect(Locator.attr('data-note', '1.1.0@2026-12-03'))
        .toHaveAttribute('data-unread', 'true')
        .expect(Locator.attr('data-note', '1.0.0@2026-12-01'))
        .toHaveAttribute('data-unread', 'false')
        .expect(Locator.attr('data-version', '2'))
        .toHaveAttribute('data-version-status', 'active')
        .click(Locator.attr('data-version-revert', '1'))
        .expectExact(AskRevertVersion.make({ id: 'greeter', to: 1 }))
        .resolve(AskRevertVersion, PluginPanelMessage.ConfirmedRevert({ to: 1 }))
        .expectExact(RevertVersion.make({ to: 1 }))
        .resolve(RevertVersion, PluginPanelMessage.Retried())
        .expectExact(LoadPlugin.make())
        .resolve(LoadPlugin, PluginPanelMessage.Failed({ message: 'scene' }))
    }),
  )

  it.effect('Versions lists two notes of one version, as every plugin before a first release has, each marked by its own day', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(LoadPlugin, PluginPanelMessage.Loaded({ detail: detail('greeter'), anatomy: anatomy('greeter'), impact: null }))
        .emitted(IslandEvents.TitleChanged({ title: 'greeter' }))
        .resolve(
          LoadVersions,
          PluginPanelMessage.VersionsLoaded({
            notes: [
              { plugin: 'greeter', version: '0.1.0', date: '2026-12-06', lines: ['Greets in French.'] },
              { plugin: 'greeter', version: '0.1.0', date: '2026-11-29', lines: ['First release.'] },
            ],
            unread: ['0.1.0@2026-12-06'],
            entries: [],
          }),
        )
        .click(Locator.attr('data-plugin-tab', 'versions'))
        .expect(Locator.attr('data-note', '0.1.0@2026-12-06'))
        .toHaveAttribute('data-unread', 'true')
        .expect(Locator.attr('data-note', '0.1.0@2026-11-29'))
        .toHaveAttribute('data-unread', 'false')
    }),
  )

  it.effect('a plugin that could not be read says why, and Retry reads it again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PluginPanelNoDeps, {})
      s.resolve(LoadPlugin, PluginPanelMessage.Failed({ message: 'boom' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/^Couldn’t read the plugin\. Nothing was changed\.\s*Boom\.\s*Retry$/u)
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectExact(LoadPlugin.make())
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.resolve(LoadPlugin, PluginPanelMessage.Failed({ message: 'boom' }))
    }),
  )
})
