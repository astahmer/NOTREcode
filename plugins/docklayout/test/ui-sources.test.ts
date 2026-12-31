// @vitest-environment happy-dom
import { describe, expect, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { IslandParams } from '@notrecode/web-plugin'
import { loadPluginModuleEffectUi } from '@notrecode/web-plugin/module'
import { Deferred, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { settingControls } from '@notrecode/runtime-contracts/setting-controls'
import { contributeUi, type UiSource } from '@notrecode/runtime-contracts/ui'
import { uiContributions, UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { documentVersion, emptyLayout, type Layout, Layouts } from '@notrecode/runtime-contracts/layout'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { layoutPlugin } from '../src/plugin.ts'
import type { Invoke } from '../src/store.ts'
import { createRegistry, slotItemKey } from '../src/ui/body.ts'
import { type PluginEffectUi, PluginUi } from '../src/ui/sources.ts'
import { exposureBase, services } from './harness.ts'
import { appeared } from '@notrecode/web-testing/appeared'
import { labelBody, mounted } from './ui-host.ts'

/**
 * Plugin UI sources on the registry (`src/ui/sources.ts`): the grants, the refusals, and every kind of contribution served from a real `ui/` folder over a real kernel, drawn by the
 * layout part as a child component.
 */

/** The page's half of the plugin UI API, as this package's own Effect UI. */
const effectUi: PluginEffectUi = {
  load: loadPluginModuleEffectUi,
}

const clicksModule = `export default api => {
  const Message = api.ui.UiSchema.TaggedEnum({ Clicked: {} })
  const Events = api.ui.UiSchema.TaggedEnum({})
  const Clicks = api.html.Html.component({ name: 'Clicks', model: api.Schema.Int, message: Message, events: Events }).make({
    init: () => 0,
    update: { Clicked: $ => $.set($.model + 1) },
    view: (h, clicks) => h.button.attr('data-clicks', '').on('click', Message.Clicked()).children('clicks ' + clicks),
  })
  return { component: Clicks, events: Events }
}
`

/** A module that loads its data when it starts: its Command calls `api.invoke`, its Message fills the model. */
const loaderModule = `export default api => {
  const Message = api.ui.UiSchema.TaggedEnum({ Loaded: { presets: api.Schema.Int } })
  const Events = api.ui.UiSchema.TaggedEnum({})
  class Load extends api.ui.Command.Service()('graph/LoadPresets', { args: {}, success: Message }) {}
  const Loader = api.html.Html.component({ name: 'Loader', model: api.Schema.NullOr(api.Schema.Int), message: Message, events: Events }).make({
    init: $ => $.set(null).run(Load.make()),
    update: { Loaded: ($, { presets }) => $.set(presets) },
    view: (h, presets) => h.p.attr('data-loader', '').children(presets === null ? 'Loading' : presets + ' presets'),
  })
  const layer = Load.toLayer(api.Effect.succeed(() => api.Effect.map(api.Effect.orDie(api.invoke('docklayout.presets.list', {})), output => Message.Loaded({ presets: output.presets.length }))))
  return { component: Loader.pipe(api.ui.Component.provide([layer])), events: Events }
}
`

/**
 * A module that follows a subscription (`api.stream`) from its component's subscriptions: each element it decodes with
 * its own Schema replaces the model; a stream that fails says why.
 */
const followerModule = `export default api => {
  const Tick = api.Schema.Struct({ count: api.Schema.Int })
  const decodeTick = api.Schema.decodeUnknownEffect(Tick)
  const Message = api.ui.UiSchema.TaggedEnum({ Ticked: { count: api.Schema.Int }, Failed: { why: api.Schema.String } })
  const Events = api.ui.UiSchema.TaggedEnum({})
  const ticks = api.stream('graph.ticks', { from: 1 }).pipe(
    api.Stream.mapEffect(tick => decodeTick(tick)),
    api.Stream.map(tick => Message.Ticked({ count: tick.count })),
    api.Stream.catch(error => api.Stream.make(Message.Failed({ why: error._tag + ': ' + error.message }))),
  )
  const Follower = api.html.Html.component({ name: 'Follower', model: api.Schema.String, message: Message, events: Events }).make({
    init: () => 'waiting',
    update: { Ticked: ($, { count }) => $.set('tick ' + count), Failed: ($, { why }) => $.set(why) },
    subscriptions: () => [api.ui.Subscription.make('ticks', ticks)],
    view: (h, text) => h.p.attr('data-follower', '').children(text),
  })
  return { component: Follower, events: Events }
}
`

/** A layout with each kind open in its own group, so every body draws at once. */
const openEach = (kinds: ReadonlyArray<{ readonly kind: string; readonly params?: Layout['panels'][string]['params'] }>) =>
  kinds.reduce<Layout>(
    (layout, panel, index) => (index === 0 ? Layouts.openPanel(layout, panel) : Layouts.openPanel(layout, { ...panel, to: { _tag: 'Root', edge: 'right' } })),
    emptyLayout,
  )

describe('plugin UI sources on the Effect UI registry', () => {
  it('grants exact ids and prefix wildcards only', () => {
    expect(PluginUi.granted(['threads.list', 'backlog.*'], 'threads.list')).toBe(true)
    expect(PluginUi.granted(['threads.list', 'backlog.*'], 'backlog.create')).toBe(true)
    expect(PluginUi.granted(['threads.list', 'backlog.*'], 'threads.create')).toBe(false)
    expect(PluginUi.granted(['backlog.*'], 'backlogs.list')).toBe(false)
    expect(PluginUi.granted([], 'threads.list')).toBe(false)
  })

  it('grants a frame what its plugin serves plus the cross-plugin operations it declares it calls', () => {
    const table = PluginUi.grantTable([
      { id: 'compositions', exposes: ['compositions.get'], calls: ['operations.explain', 'operations.list'] },
      { id: 'backlog', exposes: ['backlog.*'], calls: [] },
    ])
    expect(table['compositions']).toEqual(['compositions.get', 'operations.explain', 'operations.list'])
    expect(table['backlog']).toEqual(['backlog.*'])
    expect(PluginUi.granted(table['backlog'] ?? [], 'operations.list')).toBe(false)
  })

  it('names an operation once when a plugin both serves and declares it', () => {
    const table = PluginUi.grantTable([{ id: 'graph', exposes: ['graph.list'], calls: ['graph.list', 'threads.list'] }])
    expect(table['graph']).toEqual(['graph.list', 'threads.list'])
  })

  it('refuses a module without a default export, or whose default export throws or does not answer { component, events }', async () => {
    const api = { ...PluginUi.sharedApi({ invoke: () => Effect.die('unused'), plugin: 'graph' }), ...(await effectUi.load()) }
    await expect(PluginUi.importModuleBody({ source: 'export const body = 1', plugin: 'graph', name: 'graph/ui/a.js', api })).rejects.toMatchObject({
      _tag: 'UiModuleUnavailable',
      message: expect.stringContaining('has no default export'),
      hint: expect.stringContaining('{ component, events }'),
    })
    const refusal = "The plugin graph's UI module graph/ui/a.js did not load: its default export must be a function that returns { component, events }"
    await expect(PluginUi.importModuleBody({ source: 'export default () => ({})', plugin: 'graph', name: 'graph/ui/a.js', api })).rejects.toThrow(refusal)
    const thrown = await PluginUi.importModuleBody({ source: 'export default api => api.hosted({})', plugin: 'graph', name: 'graph/ui/a.js', api }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({ message: expect.stringContaining('docs/guide/plugin-author.md §4b'), cause: expect.any(TypeError) })
  })

  it('decodes a Module source that still carries a version key, and drops it', () => {
    const entry: UiContribution = { _tag: 'PanelKind', plugin: 'graph', id: 'graph.view', title: 'View', source: { _tag: 'Module', path: 'ui/view.js' } }
    expect(Schema.encodeSync(UiContribution)(entry)).toEqual(entry)
    expect(Schema.decodeUnknownSync(UiContribution)({ ...entry, source: { _tag: 'Module', path: 'ui/view.js', version: 2 } })).toEqual(entry)
  })

  it('refuses a module when the page has no Effect UI, before it reads the file', async () => {
    const registry = createRegistry<IslandParams>()
    PluginUi.registerContributions({
      registry,
      entries: [{ _tag: 'PanelKind', plugin: 'graph', id: 'graph.view', title: 'View', source: { _tag: 'Module', path: 'ui/view.js' } }],
      invoke: () => Effect.die('the page never reads a module it cannot host'),
    })
    await expect(registry.load('graph.view')).rejects.toThrow('this page cannot host the module graph/ui/view.js: update the web app')
  })

  it('keeps the registration of an entry a generation left as it was, and replaces a changed or removed one', () => {
    const registry = createRegistry<IslandParams>()
    const view = (title: string): UiContribution => ({
      _tag: 'PanelKind',
      plugin: 'graph',
      id: 'graph.view',
      title,
      source: { _tag: 'Module', path: 'ui/view.js' },
    })
    const bell: UiContribution = {
      _tag: 'SlotItem',
      plugin: 'inbox',
      slot: 'rail.end',
      id: 'bell',
      title: 'Bell',
      source: { _tag: 'Island', module: '@notrecode/inbox/ui/bell' },
    }
    // Code the page already holds (an Island bundled with it): a new version on the server cannot change it.
    const chip: UiContribution = {
      _tag: 'SlotItem',
      plugin: 'graph',
      slot: 'thread.composer.popover',
      id: 'chip',
      title: 'Chip',
      source: { _tag: 'Island', module: '@notrecode/graph/ui/chip' },
    }
    const sync = (entries: ReadonlyArray<UiContribution>, versions: ReadonlyArray<readonly [string, string]>, grants: ReadonlyArray<string> = []) =>
      PluginUi.syncContributions({
        registry,
        versions: versions.map(([id, version]) => ({ id, version })),
        entries,
        invoke: () => Effect.die('unused'),
        grants: { graph: grants },
      })
    sync(
      [view('View'), bell, chip],
      [
        ['graph', '1'],
        ['inbox', '1'],
      ],
    )
    const kind = registry.kind('graph.view')
    const item = registry.slotItems('rail.end')[0]
    const held = registry.slotItems('thread.composer.popover')[0]
    // A live setting written elsewhere: the same entries and versions, so nothing registers again and nothing remounts.
    sync(
      [view('View'), bell, chip],
      [
        ['graph', '1'],
        ['inbox', '1'],
      ],
    )
    expect(registry.kind('graph.view')).toBe(kind)
    expect(registry.slotItems('rail.end')[0]).toBe(item)
    // Its plugin's version moved: the module it loads from its folder registers again, while the other plugin's item and
    // the code the page holds stay mounted (an MCP server added moves mcp's version; its open popover keeps its state).
    sync(
      [view('View'), bell, chip],
      [
        ['graph', '2'],
        ['inbox', '1'],
      ],
    )
    expect(registry.kind('graph.view')).not.toBe(kind)
    expect(registry.slotItems('rail.end')[0]).toBe(item)
    expect(registry.slotItems('thread.composer.popover')[0]).toBe(held)
    // The plugin's grants grew (its own new operations): only a frame's calls are filtered by them.
    sync(
      [view('View'), bell, chip],
      [
        ['graph', '2'],
        ['inbox', '1'],
      ],
      ['graph.newTool'],
    )
    expect(registry.slotItems('thread.composer.popover')[0]).toBe(held)
    // A changed entry replaces the old one, and an entry no longer listed leaves.
    sync([view('Renamed')], [['graph', '2']])
    expect(registry.kind('graph.view')?.title).toBe('Renamed')
    expect(registry.slotItems('rail.end')).toEqual([])
  })

  it('tells the listeners of a generation once, when every entry of it can be read', () => {
    const registry = createRegistry<IslandParams>()
    const kind = (id: string): UiContribution => ({
      _tag: 'PanelKind',
      plugin: 'graph',
      id,
      title: id,
      source: { _tag: 'Module', path: 'ui/view.js' },
    })
    const item: UiContribution = {
      _tag: 'SlotItem',
      plugin: 'graph',
      slot: 'rail.end',
      id: 'bell',
      title: 'Bell',
      source: { _tag: 'Island', module: '@notrecode/graph/ui/bell' },
    }
    const page: UiContribution = {
      _tag: 'SettingsSection',
      plugin: 'graph',
      id: 'graph',
      title: 'Graph',
      group: 'plugins',
      source: { _tag: 'Island', module: '@notrecode/graph/ui/settings' },
    }
    const heard: Array<{ readonly kinds: ReadonlyArray<string>; readonly bells: number; readonly pages: number; readonly version: number }> = []
    registry.subscribe(() =>
      heard.push({
        kinds: registry.kinds().map(({ id }) => id),
        bells: registry.slotItems('rail.end').length,
        pages: registry.settingsSections().length,
        version: registry.version(),
      }),
    )
    const sync = (entries: ReadonlyArray<UiContribution>) =>
      PluginUi.syncContributions({ registry, versions: [{ id: 'graph', version: '1' }], entries, invoke: () => Effect.die('unused') })
    // A slot read before the generation must not answer from what it held then.
    expect(registry.slotItems('rail.end')).toEqual([])
    sync([kind('b'), item, kind('a'), page])
    expect(heard).toEqual([{ kinds: ['b', 'a'], bells: 1, pages: 1, version: registry.version() }])
    sync([kind('b'), item, kind('a'), page])
    expect(heard, 'a generation that changes nothing says nothing').toHaveLength(1)
    // What leaves and what comes are one change.
    sync([kind('a'), kind('c')])
    expect(heard.slice(1)).toEqual([{ kinds: ['a', 'c'], bells: 0, pages: 0, version: registry.version() }])
    // Outside a batch each registration still tells at once.
    registry.registerKind({ id: 'd', title: 'd' })
    expect(heard).toHaveLength(3)
  })

  it('tells the listeners what was registered before a registration threw, and works on after it', () => {
    const registry = createRegistry<IslandParams>()
    const heard: Array<ReadonlyArray<string>> = []
    registry.subscribe(() => heard.push(registry.kinds().map(({ id }) => id)))
    const kind = (id: string): UiContribution => ({
      _tag: 'PanelKind',
      plugin: 'graph',
      id,
      title: id,
      icon: id,
      source: { _tag: 'Module', path: 'ui/view.js' },
    })
    const sync = (icons: (name: string) => string | undefined) =>
      PluginUi.syncContributions({
        registry,
        versions: [],
        entries: [kind('a'), kind('b'), kind('c'), kind('d')],
        invoke: () => Effect.die('unused'),
        icons,
      })
    expect(() =>
      sync(name => {
        if (name === 'c') throw new Error('no icon c')
        return undefined
      }),
    ).toThrow('no icon c')
    expect(heard).toEqual([['a', 'b']])
    // The next generation registers what is missing, told once again.
    sync(() => undefined)
    expect(heard).toEqual([
      ['a', 'b'],
      ['a', 'b', 'c', 'd'],
    ])
  })

  it('registers a prebuilt island again when its plugin version moves, and a bundled one never', () => {
    const registry = createRegistry<IslandParams>()
    const panel = (id: string, source: UiSource): UiContribution => ({
      _tag: 'PanelKind',
      plugin: 'cameras',
      id,
      title: id,
      source,
    })
    const entries = [
      panel('cameras.panel', { _tag: 'Island', module: '@me/cameras/ui/panel', path: 'ui/panel.js', style: 'ui/panel.css' }),
      panel('cameras.bundled', { _tag: 'Island', module: '@notrecode/cameras/ui/panel' }),
    ]
    const sync = (version: string) =>
      PluginUi.syncContributions({ registry, versions: [{ id: 'cameras', version }], entries, invoke: () => Effect.die('unused') })
    sync('1.0.0+aaa')
    const prebuilt = registry.kind('cameras.panel')
    const bundled = registry.kind('cameras.bundled')
    // A rebuilt `ui/panel.js` is a new plugin version under closure imports (plugin-host): the panel loads the new build.
    sync('1.0.0+bbb')
    expect(registry.kind('cameras.panel')).not.toBe(prebuilt)
    expect(registry.kind('cameras.bundled')).toBe(bundled)
  })

  it('imports a prebuilt island only on a page that lends its modules, naming the update otherwise', async () => {
    const registry = createRegistry<IslandParams>()
    PluginUi.syncContributions({
      registry,
      versions: [{ id: 'cameras', version: '1' }],
      entries: [
        {
          _tag: 'PanelKind',
          plugin: 'cameras',
          id: 'cameras.panel',
          title: 'Camera',
          source: { _tag: 'Island', module: '@me/cameras/ui/panel', path: 'ui/panel.js' },
        },
      ],
      island: () => Promise.reject(new Error('the page table is not asked for a prebuilt island')),
      invoke: () => Effect.die('unused: the page refuses before it reads the file'),
    })
    await expect(registry.load('cameras.panel')).rejects.toThrow(/cannot host the prebuilt island cameras\/ui\/panel\.js; update the web app/)
  })

  it("registers a SettingControl as an item of its kind's setting.control slot, and drops it with its plugin", () => {
    const registry = createRegistry<IslandParams>()
    const control: UiContribution = {
      _tag: 'SettingControl',
      plugin: 'secrets',
      id: 'secrets.reference',
      kind: 'secret-ref',
      title: 'Secret',
      source: { _tag: 'Island', module: '@notrecode/secrets/ui/control' },
    }
    expect(Schema.decodeUnknownSync(UiContribution)(control)).toEqual(control)
    const dispose = PluginUi.registerContributions({ registry, entries: [control], invoke: () => Effect.die('unused') })
    expect(registry.slotItems(settingControls.slot('secret-ref')).map(item => [item.plugin, item.id])).toEqual([['secrets', 'secrets.reference']])
    expect(registry.slotItems(settingControls.slot('path'))).toEqual([])
    dispose()
    expect(registry.slotItems(settingControls.slot('secret-ref'))).toEqual([])
  })

  it("carries a SettingControl's declared order and the operations it reads onto its slot item", () => {
    const registry = createRegistry<IslandParams>()
    const control: UiContribution = {
      _tag: 'SettingControl',
      plugin: 'themes',
      id: 'themes.picker',
      kind: 'theme',
      replace: 'shell.id-picker:theme',
      rank: -1,
      requires: ['themes.list'],
      source: { _tag: 'Island', module: '@notrecode/themes/ui/picker' },
    }
    const dispose = PluginUi.registerContributions({ registry, entries: [control], invoke: () => Effect.die('unused') })
    const [item] = registry.slotItems(settingControls.slot('theme'))
    expect(item?.replace).toBe('shell.id-picker:theme')
    expect(item?.rank).toBe(-1)
    expect(item?.requires).toEqual(['themes.list'])
    dispose()
  })

  it('registers a StatusItem as a status bar item drawn by the page, and drops it with its plugin', async () => {
    const registry = createRegistry<IslandParams>()
    const status: UiContribution = {
      _tag: 'StatusItem',
      plugin: 'watchtower',
      id: 'new',
      title: 'Watchtower',
      query: { operation: 'watchtower.diff', field: 'newCommits' },
      label: ['Watchtower · {count} new'],
      rank: 300,
    }
    const dispose = PluginUi.registerContributions({ registry, entries: [status], invoke: () => Effect.die('unused') })
    const [item] = registry.slotItems('statusbar.items')
    expect([item?.plugin, item?.id, item?.title, item?.rank]).toEqual(['watchtower', 'watchtower.new', 'Watchtower', 300])
    // Its body is the page's own generic chip: nothing of the plugin's loads.
    expect((await item?.body?.())?.component).toBeDefined()
    dispose()
    expect(registry.slotItems('statusbar.items')).toEqual([])
  })

  it('gives a StatusItem its mask for a declared icon, and no icon key when it declares none', () => {
    const registry = createRegistry<IslandParams>()
    const status = (id: string, icon?: string): UiContribution => ({
      _tag: 'StatusItem',
      plugin: 'watchtower',
      id,
      title: 'Watchtower',
      ...(icon === undefined ? {} : { icon }),
      query: { operation: 'watchtower.diff', field: 'newCommits' },
      label: ['Watchtower · {count} new'],
    })
    const dispose = PluginUi.registerContributions({
      registry,
      entries: [status('with-icon', 'bell'), status('without-icon')],
      invoke: () => Effect.die('unused'),
      icons: name => `mask-${name}`,
    })
    const items = registry.slotItems('statusbar.items')
    expect(items.find(item => item.id === 'watchtower.with-icon')?.icon).toBe('mask-bell')
    expect(items.find(item => item.id === 'watchtower.without-icon')).not.toHaveProperty('icon')
    dispose()
  })

  // Owner 2026-12-17 (i): keep-awake's own chip and its `notre status` line were both listed as "Keeping awake".
  it("registers no generic chip for a StatusItem its plugin's own slot item already draws", () => {
    const registry = createRegistry<IslandParams>()
    const chip: UiContribution = {
      _tag: 'SlotItem',
      plugin: 'keep-awake',
      slot: 'statusbar.items',
      id: 'keep-awake.chip',
      title: 'Keeping awake',
      source: { _tag: 'Island', module: '@notrecode/keep-awake/ui/chip' },
    }
    const status: UiContribution = {
      _tag: 'StatusItem',
      plugin: 'keep-awake',
      id: 'holders',
      title: 'Keeping awake',
      query: { operation: 'keepAwake.status', field: 'holders' },
      label: ['keep awake {count} holding'],
      drawnBy: 'keep-awake.chip',
    }
    PluginUi.registerContributions({ registry, entries: [chip, status], invoke: () => Effect.die('unused') })
    expect(registry.slotItems('statusbar.items').map(item => item.id)).toEqual(['keep-awake.chip'])
  })

  it('refuses an island the page cannot host, naming the update', async () => {
    const registry = createRegistry<IslandParams>()
    PluginUi.registerContributions({
      registry,
      entries: [{ _tag: 'PanelKind', plugin: 'graph', id: 'graph.island', title: 'Island', source: { _tag: 'Island', module: '@notrecode/graph/ui/view' } }],
      invoke: () => Effect.die('unused'),
    })
    await expect(registry.load('graph.island')).rejects.toThrow('this page cannot host island @notrecode/graph/ui/view; update the web app')
  })

  it.effect("registers ui.contributions entries with their plugin, icon and order, and draws a plugin's modules", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'ui', 'clicks.js'), clicksModule)
      yield* fs.writeFileString(path.join(root, 'ui', 'loader.js'), loaderModule)
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'graph',
            entries: [
              {
                _tag: 'PanelKind',
                plugin: 'graph',
                id: 'graph.clicks',
                title: 'Clicks',
                icon: 'panel',
                multiple: false,
                rail: true,
                source: { _tag: 'Module', path: 'ui/clicks.js' },
              },
              {
                _tag: 'SlotItem',
                plugin: 'graph',
                slot: 'statusbar.items',
                id: 'graph.status',
                title: 'Status',
                icon: 'unknown',
                after: ['clock'],
                before: ['zeta'],
                rank: 2,
                source: { _tag: 'Island', module: '@notrecode/graph/ui/notes' },
              },
              { _tag: 'PanelKind', plugin: 'graph', id: 'graph.loader', title: 'Loader', source: { _tag: 'Module', path: 'ui/loader.js' } },
              { _tag: 'PanelKind', plugin: 'graph', id: 'graph.island', title: 'Island', source: { _tag: 'Island', module: '@notrecode/graph/ui/view' } },
            ],
          }),
        ]),
      })
      const kernel = yield* makeKernel([exposureBase, uiHostPlugin({ folders: { graph: path.join(root, 'ui') } }), layoutPlugin(), graph])
      const invoke: Invoke = (operation, input) => kernel.invoke(operation, input)
      const registry = createRegistry<IslandParams>()
      const entries = yield* kernel.invoke(uiContributions, {})
      const notes = labelBody('notes')
      const island = labelBody('island')
      const islandsAsked: Array<{ readonly id: string; readonly module: string; readonly panel: boolean }> = []
      const dispose = PluginUi.registerContributions({
        registry,
        entries,
        invoke,
        effectUi,
        island: entry => {
          islandsAsked.push(entry)
          return Promise.resolve(entry.module === '@notrecode/graph/ui/notes' ? notes : island)
        },
        icons: name => (name === 'panel' ? 'mask-panel' : undefined),
      })
      expect(registry.kind('graph.clicks')).toMatchObject({ title: 'Clicks', multiple: false, plugin: 'graph', icon: 'mask-panel', rail: true })
      expect(registry.kind('graph.loader')).not.toHaveProperty('icon')
      expect(registry.kind('graph.loader')).not.toHaveProperty('multiple')
      expect(registry.kind('graph.loader')).not.toHaveProperty('rail')
      const [status] = registry.slotItems('statusbar.items')
      expect(status).toMatchObject({ id: 'graph.status', plugin: 'graph', title: 'Status', after: ['clock'], before: ['zeta'], rank: 2 })
      expect(status).not.toHaveProperty('icon')
      const statusLoaded = yield* Effect.promise(() => registry.load(slotItemKey({ slot: 'statusbar.items', id: 'graph.status' })))
      expect(statusLoaded?.component).toBe(notes.component)
      const islandLoaded = yield* Effect.promise(() => registry.load('graph.island'))
      expect(islandLoaded?.component).toBe(island.component)
      expect(islandsAsked).toEqual([
        { id: 'graph.status', module: '@notrecode/graph/ui/notes', panel: false, slot: 'statusbar.items' },
        { id: 'graph.island', module: '@notrecode/graph/ui/view', panel: true },
      ])

      const layout = openEach([{ kind: 'graph.clicks' }, { kind: 'graph.loader' }])
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      const button = yield* appeared(element, '[data-clicks]', 'clicks 0')
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      yield* appeared(element, '[data-clicks]', 'clicks 1')
      // The module loads its data when it starts: its Command calls the kernel through the API, its Message fills the model.
      yield* appeared(element, '[data-loader]', '0 presets')

      dispose()
      expect(registry.kinds()).toEqual([])
      expect(registry.slotItems('statusbar.items')).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.effect('a module follows a subscription by id through api.stream, and a page that cannot stream refuses it naming the update', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'ui', 'follower.js'), followerModule)
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'graph',
            entries: [{ _tag: 'PanelKind', plugin: 'graph', id: 'graph.follower', title: 'Follower', source: { _tag: 'Module', path: 'ui/follower.js' } }],
          }),
        ]),
      })
      const kernel = yield* makeKernel([exposureBase, uiHostPlugin({ folders: { graph: path.join(root, 'ui') } }), layoutPlugin(), graph])
      const entries = yield* kernel.invoke(uiContributions, {})
      const invoke: Invoke = (operation, input) => kernel.invoke(operation, input)
      const followed: Array<{ readonly operation: string; readonly input: unknown }> = []
      const layout = openEach([{ kind: 'graph.follower' }])

      const streaming = createRegistry<IslandParams>()
      PluginUi.registerContributions({
        registry: streaming,
        entries,
        invoke,
        effectUi,
        streamById: (operation, input) => {
          followed.push({ operation, input })
          return Stream.make({ count: 1 }, { count: 2 })
        },
      })
      const shown = yield* mounted({ registry: streaming, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      yield* appeared(shown, '[data-follower]', 'tick 2')
      expect(followed).toEqual([{ operation: 'graph.ticks', input: { from: 1 } }])

      const refusing = createRegistry<IslandParams>()
      PluginUi.registerContributions({ registry: refusing, entries, invoke, effectUi })
      const refused = yield* mounted({ registry: refusing, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      yield* appeared(refused, '[data-follower]', 'StreamUnavailable: this page cannot follow graph.ticks')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.effect('hands an island the URL parameters it declares, under its panel params', () =>
    Effect.gen(function* () {
      const { html, ui } = yield* Effect.promise(effectUi.load)
      const Message = ui.UiSchema.TaggedEnum({ Read: { text: Schema.String } })
      const Events = ui.UiSchema.TaggedEnum({})
      class ReadParams extends ui.Command.Service<ReadParams>()('test/ReadParams', { args: {}, success: Message }) {}
      const Reader = html.Html.component({ name: 'Reader', model: Schema.String, message: Message, events: Events }).make({
        init: $ => $.set('').run(ReadParams.make()),
        update: { Read: ($, { text }) => $.set(text) },
        view: (h, text) => h.p.attr('data-read', '').children(text),
      })
      const layer = ReadParams.toLayer(
        Effect.gen(function* () {
          const params = yield* IslandParams

          return () => Effect.succeed(Message.Read({ text: `${params['tab'] ?? ''}/${params['topic'] ?? ''}` }))
        }),
      )
      const { PluginUrl } = yield* Effect.promise(() => import('@notrecode/web-plugin/url'))
      const urlParams = Schema.Struct({ tab: Schema.String, topic: Schema.String })
      const registry = createRegistry<IslandParams>()
      PluginUi.registerContributions({
        registry,
        entries: [{ _tag: 'PanelKind', plugin: 'graph', id: 'graph.island', title: 'Island', source: { _tag: 'Island', module: '@notrecode/graph/ui/view' } }],
        invoke: () => Effect.die('unused'),
        island: () => Promise.resolve({ component: Reader.pipe(ui.Component.provide([layer])), events: Events, urlParams }),
        search: () => `?${PluginUrl.nameOf({ plugin: 'graph', name: 'tab' })}=history&${PluginUrl.nameOf({ plugin: 'graph', name: 'topic' })}=from-url`,
      })
      const layout = openEach([{ kind: 'graph.island', params: { topic: 'from-panel' } }])
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      yield* appeared(element, '[data-read]', 'history/from-panel')
    }).pipe(Effect.scoped),
  )
})

describe('a plugin frame on the Effect UI registry', () => {
  it.effect('draws a sandboxed iframe on the frame route, refuses an ungranted call in the page and answers a granted one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui', 'boards'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'ui', 'boards', 'main.html'), '<!doctype html><p>board</p>')
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'graph',
            entries: [{ _tag: 'PanelKind', plugin: 'graph', id: 'graph.board', title: 'Board', source: { _tag: 'Frame', path: 'ui/boards/main.html' } }],
          }),
        ]),
      })
      const kernel = yield* makeKernel([exposureBase, uiHostPlugin({ folders: { graph: path.join(root, 'ui') } }), layoutPlugin(), graph])
      const registry = createRegistry<IslandParams>()
      PluginUi.registerContributions({
        registry,
        entries: yield* kernel.invoke(uiContributions, {}),
        invoke: (operation, input) => kernel.invoke(operation, input),
        grants: PluginUi.grantTable([{ id: 'graph', exposes: ['graph.*'], calls: ['docklayout.presets.list'] }]),
      })
      const layout = openEach([{ kind: 'graph.board', params: { topic: 'roadmap' } }])
      const emitted = yield* Deferred.make<Schema.Json>()
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) }, message => {
        if (message._tag === 'BodyEmitted') Deferred.doneUnsafe(emitted, Effect.succeed(message.event))
      })
      const frame = yield* appeared(element, 'iframe[data-wb-frame="Board"]')
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
      expect(frame.getAttribute('src')).toBe('/ui/frame/graph/boards/main.html')
      expect(frame.getAttribute('aria-label')).toBe('Board')
      // happy-dom loads no frame page over the network: a `srcdoc` gives the frame a window of its own to talk from.
      frame.setAttribute('srcdoc', '<p>board</p>')
      const frameWindow = frame instanceof HTMLIFrameElement ? frame.contentWindow : null
      expect(frameWindow).not.toBeNull()
      if (frameWindow === null) return

      /** Posts `data` to the page as the frame would, and resolves with the page's next answer of `type`. */
      const ask = (data: Schema.Json, type: string) =>
        Effect.callback<unknown>(resume => {
          const onAnswer = (event: MessageEvent) => {
            if (typeof event.data !== 'object' || event.data === null || event.data.type !== type) return
            frameWindow.removeEventListener('message', onAnswer)
            resume(Effect.succeed(event.data))
          }
          frameWindow.addEventListener('message', onAnswer)
          window.dispatchEvent(new MessageEvent('message', { data, source: frameWindow }))
          return Effect.sync(() => frameWindow.removeEventListener('message', onAnswer))
        })

      expect(yield* ask({ type: 'notre.ready' }, 'notre.init')).toMatchObject({ type: 'notre.init', input: { topic: 'roadmap' }, theme: { name: 'default' } })
      expect(yield* ask({ type: 'notre.invoke', id: 'r1', operation: 'threads.create', input: {} }, 'notre.result')).toEqual({
        type: 'notre.result',
        id: 'r1',
        ok: false,
        error: {
          message: 'threads.create is not granted to this panel',
          hint: 'Grant the operation to the plugin in its settings, or ask the plugin author to request it.',
        },
      })
      expect(yield* ask({ type: 'notre.invoke', id: 'r2', operation: 'docklayout.presets.list', input: {} }, 'notre.result')).toEqual({
        type: 'notre.result',
        id: 'r2',
        ok: true,
        output: { presets: [] },
      })

      // A frame may open another panel (a plugin's page), as an island's `OpenPanel` does; a page command (one that may
      // act for a person) is not something a sandboxed page can send, so the page drops it unread.
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'notre.command', command: 'approval.approve', input: {} }, source: frameWindow }))
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'notre.open', kind: 'plugin', params: { plugin: 'graph' } }, source: frameWindow }))
      expect(yield* Deferred.await(emitted)).toEqual({ _tag: 'OpenPanel', kind: 'plugin', params: { plugin: 'graph' } })
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  // plans/17 WB8: a frame cannot read the page's stylesheet, so the page tells it the scheme and the named theme it
  // painted. The page repaints by setting `data-scheme` or `data-theme` on `<html>`; a frame left on its first answer
  // draws light, or the previous theme, while the page is dark or elsewhere.
  it.effect('repaints a frame when the page switches its scheme or its named theme, which the frame cannot read itself', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui', 'boards'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'ui', 'boards', 'main.html'), '<!doctype html><p>board</p>')
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'graph',
            entries: [{ _tag: 'PanelKind', plugin: 'graph', id: 'graph.board', title: 'Board', source: { _tag: 'Frame', path: 'ui/boards/main.html' } }],
          }),
        ]),
      })
      const kernel = yield* makeKernel([exposureBase, uiHostPlugin({ folders: { graph: path.join(root, 'ui') } }), layoutPlugin(), graph])
      const registry = createRegistry<IslandParams>()
      PluginUi.registerContributions({
        registry,
        entries: yield* kernel.invoke(uiContributions, {}),
        invoke: (operation, input) => kernel.invoke(operation, input),
      })
      const layout = openEach([{ kind: 'graph.board' }])
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      const frame = yield* appeared(element, 'iframe[data-wb-frame="Board"]')
      frame.setAttribute('srcdoc', '<p>board</p>')
      const frameWindow = frame instanceof HTMLIFrameElement ? frame.contentWindow : null
      expect(frameWindow).not.toBeNull()
      if (frameWindow === null) return

      const hear = (type: string, tell: () => void) =>
        Effect.callback<unknown>(resume => {
          const onAnswer = (event: MessageEvent) => {
            if (typeof event.data !== 'object' || event.data === null || event.data.type !== type) return
            frameWindow.removeEventListener('message', onAnswer)
            resume(Effect.succeed(event.data))
          }
          frameWindow.addEventListener('message', onAnswer)
          tell()
          return Effect.sync(() => frameWindow.removeEventListener('message', onAnswer))
        })

      const asked = hear('notre.init', () => window.dispatchEvent(new MessageEvent('message', { data: { type: 'notre.ready' }, source: frameWindow })))
      expect(yield* asked).toMatchObject({ type: 'notre.init', theme: { scheme: 'light', name: 'default' } })

      // The shell repaints by setting the attribute; the page keeps the page's own `<html>` clean for the next case.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          delete document.documentElement.dataset['scheme']
          delete document.documentElement.dataset['theme']
        }),
      )
      const repainted = hear('notre.theme', () => {
        document.documentElement.dataset['scheme'] = 'dark'
      })
      expect(yield* repainted).toMatchObject({ type: 'notre.theme', theme: { scheme: 'dark' } })

      const themed = hear('notre.theme', () => {
        document.documentElement.dataset['theme'] = 'nord'
      })
      expect(yield* themed).toMatchObject({ type: 'notre.theme', theme: { scheme: 'dark', name: 'nord' } })
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  // Owner round 35 #14: opening Tasks flashed the pane black. A frame page follows the system scheme (`color-scheme:
  // light dark`, `Canvas`) until `notre.init` hands it the page's theme, so a light page on a dark Mac drew a black frame
  // for a moment. The frame stays hidden, showing the pane's own background, until it loaded and was handed its theme.
  it.effect('keeps a frame hidden until it loaded and was handed the page theme, so it never paints the system scheme first', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'ui', 'tasks.html'), '<!doctype html><p>tasks</p>')
      const tasks = definePlugin({
        id: 'tasks',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'tasks',
            entries: [{ _tag: 'PanelKind', plugin: 'tasks', id: 'tasks.list', title: 'Tasks', source: { _tag: 'Frame', path: 'ui/tasks.html' } }],
          }),
        ]),
      })
      const kernel = yield* makeKernel([exposureBase, uiHostPlugin({ folders: { tasks: path.join(root, 'ui') } }), layoutPlugin(), tasks])
      const registry = createRegistry<IslandParams>()
      PluginUi.registerContributions({
        registry,
        entries: yield* kernel.invoke(uiContributions, {}),
        invoke: (operation, input) => kernel.invoke(operation, input),
      })
      const element = yield* mounted({
        registry,
        defaultDocument: () => ({ version: documentVersion, layout: openEach([{ kind: 'tasks.list' }]), states: {} }),
      })
      const frame = yield* appeared(element, 'iframe[data-wb-frame="Tasks"]')
      expect(frame.hasAttribute('data-wb-frame-ready')).toBe(false)
      frame.dispatchEvent(new Event('load'))
      yield* appeared(element, 'iframe[data-wb-frame="Tasks"][data-wb-frame-ready]')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  // Golden rule 7 for a frame: its view choice (Operations' Table | Graph) is the panel's own URL state, declared as data
  // on its source. The page decodes what the frame asks to keep with that declaration, takes it only from that panel's
  // sandboxed frame, writes it under that panel's names (a default left out), and hands it back on the next load.
  it.effect("keeps a frame's declared view state in the address bar per panel, refusing what its declaration does not allow", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'ui', 'ops.html'), '<!doctype html><p>ops</p>')
      globalThis.history.replaceState(null, '', '/')
      yield* Effect.addFinalizer(() => Effect.sync(() => globalThis.history.replaceState(null, '', '/')))
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'graph',
            entries: [
              {
                _tag: 'PanelKind',
                plugin: 'graph',
                id: 'graph.ops',
                title: 'Ops',
                source: { _tag: 'Frame', path: 'ui/ops.html', url: { view: ['table', 'graph'] } },
              },
            ],
          }),
        ]),
      })
      const kernel = yield* makeKernel([exposureBase, uiHostPlugin({ folders: { graph: path.join(root, 'ui') } }), layoutPlugin(), graph])
      const entries = yield* kernel.invoke(uiContributions, {})
      const layout = openEach([{ kind: 'graph.ops' }, { kind: 'graph.ops' }])
      const [first, second] = Object.keys(layout.panels)
      const frames = (element: HTMLElement) =>
        Effect.gen(function* () {
          yield* appeared(element, 'iframe[data-wb-frame="Ops"]')

          return [...element.querySelectorAll('iframe[data-wb-frame="Ops"]')].flatMap(frame => {
            if (!(frame instanceof HTMLIFrameElement)) return []
            frame.setAttribute('srcdoc', '<p>ops</p>')
            return frame.contentWindow === null ? [] : [frame.contentWindow]
          })
        })
      const draw = Effect.gen(function* () {
        const registry = createRegistry<IslandParams>()
        PluginUi.registerContributions({ registry, entries, invoke: (operation, input) => kernel.invoke(operation, input) })
        return yield* frames(yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) }))
      })
      const initOf = (frameWindow: Window) =>
        Effect.callback<unknown>(resume => {
          const onAnswer = (event: MessageEvent) => {
            if (typeof event.data !== 'object' || event.data === null || event.data.type !== 'notre.init') return
            frameWindow.removeEventListener('message', onAnswer)
            resume(Effect.succeed(event.data))
          }
          frameWindow.addEventListener('message', onAnswer)
          window.dispatchEvent(new MessageEvent('message', { data: { type: 'notre.ready' }, source: frameWindow }))
          return Effect.sync(() => frameWindow.removeEventListener('message', onAnswer))
        })
      const keep = (frameWindow: Window, values: Schema.Json, origin = 'null') =>
        window.dispatchEvent(new MessageEvent('message', { data: { type: 'notre.url', values }, source: frameWindow, origin }))
      const viewOf = (panel: string | undefined) => new URLSearchParams(globalThis.location.search).get(`p.graph.${panel}.view`)

      const [a, b] = yield* draw
      if (a === undefined || b === undefined) return expect.fail('two Ops frames')
      expect(yield* initOf(a)).toMatchObject({ type: 'notre.init', url: { view: 'table' } })
      keep(a, { view: 'sideways' })
      keep(a, { view: 'graph', extra: 'x' })
      keep(b, { view: 'graph' }, 'https://elsewhere.example')
      expect(globalThis.location.search).toBe('')
      keep(a, { view: 'graph' })
      expect(viewOf(first)).toBe('graph')
      expect(viewOf(second)).toBeNull()

      const [again, other] = yield* draw
      if (again === undefined || other === undefined) return expect.fail('two Ops frames after the reload')
      expect(yield* initOf(again)).toMatchObject({ url: { view: 'graph' } })
      expect(yield* initOf(other)).toMatchObject({ url: { view: 'table' } })
      keep(again, { view: 'table' })
      expect(viewOf(first)).toBeNull()
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})
