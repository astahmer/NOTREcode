// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { EffectiveSetting, SettingInfo } from '@notrecode/config/contracts'
import { Effect, Schema } from 'effect'
import { SettingShape } from '@notrecode/web-plugin/settings-form/shape'
import { ConfigMessage, ConfigNoDeps, SetConfigValue } from '../src/ui/settings-form.ts'

/**
 * Settings › General › Page regions after the r85 forms round (owner: a record keyed by region id, each region three token
 * lists of raw ids). `web.regions` names each of the page's regions (`x-regions`: its title and slot), and the item
 * names come from the registry (`ui.contributions`), as a plugin renaming one shows: one card per region, the names in
 * Shown, the rest in Available, the id
 * on the caption only, and an item whose plugin is not loaded kept where it is with the id it has.
 */

const jsonOf = (schema: Schema.Top): Schema.Json =>
  Schema.decodeUnknownSync(Schema.Json)(JSON.parse(JSON.stringify(Schema.toJsonSchemaDocument(schema).schema)))

/** The same JSON Schema as a record: a document's own shape, checked here rather than asserted at each use. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

const jsonRecordOf = (schema: Schema.Top): Schema.JsonObject => {
  const json = jsonOf(schema)
  if (!isJsonObject(json)) throw new Error('a JSON Schema document is an object')
  return json
}

/** `web.regions`' schema as the registry sends it: its item source and the page's own region names. */
const regionsSchema = {
  ...jsonRecordOf(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        hidden: Schema.optionalKey(Schema.Array(Schema.String)),
        order: Schema.optionalKey(Schema.Array(Schema.String)),
        shown: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
  'x-regions': {
    'statusbar.items': { title: 'Status bar', slot: 'statusbar.items' },
    'shell.notices': { title: 'Notices', slot: 'shell.notices' },
    // A region whose own items the shell draws: no plugin declares them, so the region names them itself.
    'shell.phone-bar': {
      title: 'Phone bottom bar',
      slot: 'shell.phone-bar',
      items: [
        { id: 'core:threads', title: 'Threads', rank: 100 },
        { id: 'core:search', title: 'Search', rank: 900 },
        { id: 'core:settings', title: 'Settings', rank: 950, hiddenByDefault: true },
      ],
    },
  },
} satisfies Schema.Json

const info = (fields: { readonly key: string; readonly jsonSchema: Readonly<Record<string, Schema.Json>> }): SettingInfo => ({
  plugin: 'web',
  description: '',
  path: fields.key.split('.'),
  scopes: ['installation'],
  saves: 'installation',
  apply: 'live',
  secret: false,
  hasDefault: true,
  default: {},
  env: null,
  ...fields,
})

/** One load, list of settings fresh drawn: `Loaded` keeps the previous list, so a case that must not double a setting builds its own. */
/** The slot items a load carries, as `Loaded` takes them: by slot, each with its id, title and plugin. */
type Slots = Readonly<Record<string, ReadonlyArray<{ readonly id: string; readonly title: string; readonly plugin: string }>>>

const fresh = (
  values: Readonly<Record<string, Schema.Json>>,
  extra: { readonly slotItems?: Slots; readonly pluginNames?: Readonly<Record<string, string>> } = {},
) =>
  ConfigMessage.Loaded({
    plugins: [{ id: 'web', title: 'Web', description: '', settings: infos }],
    settings: Object.entries(values).map(([key, value]) => setting(key, value)),
    themes: [],
    ...extra,
  })

const setting = (key: string, value: Schema.Json): EffectiveSetting =>
  ({
    plugin: 'web',
    source: 'installation',
    default: {},
    hasDefault: true,
    modified: true,
    layers: [],
    apply: 'live',
    scopes: ['installation'],
    secret: false,
    description: '',
    note: null,
    key,
    value,
  }) satisfies EffectiveSetting

/** `web.regions`' JSON Schema as the registry sends it: the layout record, its items' source and the page's regions. */
const infos = [info({ key: 'web.regions', jsonSchema: regionsSchema })]

/** The items the registry holds for the status bar, as their plugins declare them. */
const slotItems = [
  { id: 'host-monitor.memory', title: 'Memory', plugin: 'host-monitor' },
  { id: 'sessions', title: 'Session length', plugin: 'sessions' },
  { id: 'host-monitor.cpu', title: 'CPU', plugin: 'host-monitor' },
]

const loaded = ConfigMessage.Loaded({
  plugins: [{ id: 'web', title: 'Web', description: '', settings: infos }],
  slotItems: { 'statusbar.items': slotItems },
  pluginNames: { 'host-monitor': 'Host monitor', sessions: 'Sessions' },
  settings: [setting('web.regions', { 'statusbar.items': { hidden: ['sessions'], shown: ['host-monitor.cpu'], order: ['host-monitor.memory'] } })],
  themes: [],
})

const card = (region: string) => Locator.attr('data-region-card', region)
const zone = (region: string, shown: 'shown' | 'available') => Locator.inside(card(region), Locator.attr('data-region-zone', shown))
const zoneItem = (region: string, shown: 'shown' | 'available', id: string) => Locator.inside(zone(region, shown), Locator.attr('data-region-item', id))

describe('Settings › Page regions is one card per region with names, not three lists of ids', () => {
  it('the shape keeps each region’s own name and slot; item names come from the registry, never from here', () => {
    const shape = SettingShape.of(infos[0]?.jsonSchema ?? null)
    assert.strictEqual(shape.kind, 'record')
    if (shape.kind !== 'record') return
    assert.deepStrictEqual(
      [...(shape.regions ?? new Map())],
      [
        ['statusbar.items', { title: 'Status bar', slot: 'statusbar.items' }],
        ['shell.notices', { title: 'Notices', slot: 'shell.notices' }],
        [
          'shell.phone-bar',
          {
            title: 'Phone bottom bar',
            slot: 'shell.phone-bar',
            items: [
              { id: 'core:threads', title: 'Threads', rank: 100 },
              { id: 'core:search', title: 'Search', rank: 900 },
              { id: 'core:settings', title: 'Settings', rank: 950, hiddenByDefault: true },
            ],
          },
        ],
      ],
    )
  })

  it.effect('a card per region splits the region into Shown and Available, under each item’s own name', () =>
    Effect.gen(function* () {
      // General is the web UI's own settings: the form scoped to `web` draws it.
      const s = yield* HtmlScene.make(ConfigNoDeps, { plugin: 'web', query: '', modifiedOnly: false })
      s.subscription('config:0', loaded)
        .expect(card('statusbar.items'))
        .toExist()
        // The region's own name as the title, its technical id beside it: the card, not a token list of ids.
        // Its own name and its id head the card; the saved order comes first and the hidden item sits in Available
        // (by its raw id until the slot answers with names).
        .expect(card('statusbar.items'))
        // The name the plugin declares, then the plugin's own name; the id it was declared with stays the fallback.
        // An item added back (`shown`) is on the page, so it reads as shown after the ordered ones.
        .toHaveText(/^Status barShown \(2\)MemoryHost monitor/)
        .expect(zoneItem('statusbar.items', 'shown', 'host-monitor.cpu'))
        .toExist()
        .expect(zoneItem('statusbar.items', 'shown', 'host-monitor.memory'))
        .toExist()
        .expect(zoneItem('statusbar.items', 'available', 'sessions'))
        .toExist()
        .expect(zoneItem('statusbar.items', 'available', 'sessions'))
        .toExist()
    }),
  )

  it.effect('Hide and Add write the region’s item lists, one click each', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigNoDeps, { plugin: 'web', query: '', modifiedOnly: false })
      s.subscription('config:0', loaded)
        .click(Locator.inside(zone('statusbar.items', 'shown'), Locator.attr('data-region-item-action', 'host-monitor.memory/hide')))
        .expectExact(
          SetConfigValue.make({
            scope: null,
            key: 'web.regions',
            // Hidden by name: the page draws every item its region does not hide, whatever the order holds.
            value: { 'statusbar.items': { hidden: ['sessions', 'host-monitor.memory'], shown: ['host-monitor.cpu'], order: [] } },
          }),
        )
        .resolve(SetConfigValue, ConfigMessage.Saved({ key: 'web.regions', notice: 'Saved' }))
        .subscription('config:1', loaded)
    }),
  )

  it.effect('a region of the shell’s own items has a card before anything is saved, and its first Hide and Add hold on the page', () =>
    Effect.gen(function* () {
      const bar = 'shell.phone-bar'
      const usage = { id: 'usage', title: 'Usage', plugin: 'usage', rank: 400 }
      const open = () => fresh({ 'web.regions': {} }, { slotItems: { [bar]: [usage] }, pluginNames: { usage: 'Usage' } })
      const press = (id: string, action: 'hide' | 'add') => Locator.inside(card(bar), Locator.attr('data-region-item-action', `${id}/${action}`))
      const saved = (value: Schema.Json) => SetConfigValue.make({ scope: null, key: 'web.regions', value: { [bar]: value } })

      const hiding = yield* HtmlScene.make(ConfigNoDeps, { plugin: 'web', query: '', modifiedOnly: false })
      hiding
        .subscription('config:0', open())
        .expect(zone(bar, 'shown'))
        .toHaveText(/^Shown \(3\)ThreadsHideUsageHideSearchHide$/)
        .expect(zoneItem(bar, 'available', 'core:settings'))
        .toExist()
        .expect(card('statusbar.items'))
        .toBeAbsent()
        .click(press('usage', 'hide'))
        .expectExact(saved({ hidden: ['usage'], shown: [], order: [] }))
        .resolve(SetConfigValue, ConfigMessage.Saved({ key: 'web.regions', notice: 'Saved' }))
        .subscription('config:1', open())

      const adding = yield* HtmlScene.make(ConfigNoDeps, { plugin: 'web', query: '', modifiedOnly: false })
      adding
        .subscription('config:0', open())
        .click(press('core:settings', 'add'))
        .expectExact(saved({ hidden: [], shown: ['core:settings'], order: ['core:threads', 'usage', 'core:search', 'core:settings'] }))
        .resolve(SetConfigValue, ConfigMessage.Saved({ key: 'web.regions', notice: 'Saved' }))
        .subscription('config:1', open())
    }),
  )

  it.effect('a plugin renaming its item shows the new name, with no edit to the page', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigNoDeps, { plugin: 'web', query: '', modifiedOnly: false })
      s.subscription(
        'config:0',
        fresh(
          { 'web.regions': { 'statusbar.items': { hidden: ['sessions'], shown: [], order: ['host-monitor.memory'] } } },
          // The same item, renamed by its plugin in this build.
          {
            slotItems: { 'statusbar.items': slotItems.map(item => (item.id === 'host-monitor.memory' ? { ...item, title: 'Memory pressure' } : item)) },
            pluginNames: { 'host-monitor': 'Host monitor', sessions: 'Sessions' },
          },
        ),
      )
        .expect(card('statusbar.items'))
        .toHaveText(/Memory pressureHost monitor/)
        // An item nobody declares (a plugin turned off) reads by its id, the generic fallback.
        .expect(zoneItem('statusbar.items', 'shown', 'host-monitor.memory'))
        .toExist()
    }),
  )

  it.effect('an item the registry never declares reads by its id', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigNoDeps, { plugin: 'web', query: '', modifiedOnly: false })
      s.subscription(
        'config:0',
        fresh(
          { 'web.regions': { 'statusbar.items': { hidden: [], shown: [], order: ['gone-plugin.chip'] } } },
          { slotItems: { 'statusbar.items': [] }, pluginNames: {} },
        ),
      )
        .expect(zoneItem('statusbar.items', 'shown', 'gone-plugin.chip'))
        .toHaveText(/^gone-plugin\.chip/)
    }),
  )
})
