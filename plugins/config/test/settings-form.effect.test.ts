// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { EffectiveSetting, SettingInfo } from '@notrecode/config/contracts'
import { Effect, Schema } from 'effect'
import { ConfigMessage, ConfigNoDeps, ConfigureOutside, LoadConfig, LoadOutside, SetConfigValue } from '../src/ui/settings-form.ts'

/**
 * The settings form is drawn by every view that shows a plugin's settings (the Settings section, Settings › Plugins, a
 * plugin panel's Settings tab), so two of them can be open at once: each keeps its own drafts and its own writes.
 */

const regionsSchema = {
  ...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
    JSON.parse(
      JSON.stringify(
        Schema.toJsonSchemaDocument(
          Schema.Record(
            Schema.String,
            Schema.Struct({
              hidden: Schema.optionalKey(Schema.Array(Schema.String)),
              order: Schema.optionalKey(Schema.Array(Schema.String)),
              shown: Schema.optionalKey(Schema.Array(Schema.String)),
            }),
          ),
        ).schema,
      ),
    ),
  ),
  'x-regions': { 'statusbar.items': { title: 'Status bar', slot: 'statusbar.items' } },
} satisfies Schema.Json

const regions: SettingInfo = {
  key: 'web.regions',
  plugin: 'web',
  description: '',
  path: ['web', 'regions'],
  scopes: ['installation'],
  saves: 'installation',
  apply: 'live',
  secret: false,
  hasDefault: true,
  default: {},
  env: null,
  jsonSchema: regionsSchema,
}

const value = { 'statusbar.items': { hidden: [], shown: [], order: ['host-monitor.memory', 'host-monitor.cpu'] } }

const effective: EffectiveSetting = {
  key: 'web.regions',
  plugin: 'web',
  source: 'installation',
  value,
  default: {},
  hasDefault: true,
  modified: true,
  layers: [],
  apply: 'live',
  scopes: ['installation'],
  secret: false,
  description: '',
  note: null,
}

const loaded = ConfigMessage.Loaded({
  plugins: [{ id: 'web', title: 'Web', description: '', settings: [regions] }],
  slotItems: {
    'statusbar.items': [
      { id: 'host-monitor.memory', title: 'Memory', plugin: 'host-monitor' },
      { id: 'host-monitor.cpu', title: 'CPU', plugin: 'host-monitor' },
    ],
  },
  pluginNames: { 'host-monitor': 'Host monitor' },
  settings: [effective],
  themes: [],
})

const props = { plugin: 'web', query: '', modifiedOnly: false }

const shown = (id: string) =>
  Locator.inside(
    Locator.inside(Locator.attr('data-region-card', 'statusbar.items'), Locator.attr('data-region-zone', 'shown')),
    Locator.attr('data-region-item', id),
  )

const hide = (id: string) =>
  Locator.inside(
    Locator.inside(Locator.attr('data-region-card', 'statusbar.items'), Locator.attr('data-region-zone', 'shown')),
    Locator.attr('data-region-item-action', `${id}/hide`),
  )

const flagsInfo: SettingInfo = {
  key: 'demo.flags',
  plugin: 'demo',
  description: '',
  path: ['demo', 'flags'],
  scopes: ['installation'],
  saves: 'installation',
  apply: 'live',
  secret: false,
  hasDefault: true,
  default: { on: true },
  env: null,
  jsonSchema: { type: 'object', properties: { on: { type: 'boolean', description: 'Default on.', default: true } }, additionalProperties: true },
}

const flagsSetting: EffectiveSetting = {
  ...effective,
  key: 'demo.flags',
  plugin: 'demo',
  value: null,
  default: { on: true },
  modified: false,
}

const flagsLoaded = ConfigMessage.Loaded({
  plugins: [{ id: 'demo', title: 'Demo', description: '', settings: [flagsInfo] }],
  slotItems: {},
  pluginNames: {},
  settings: [flagsSetting],
  themes: [],
})

/** One text field of an installed plugin the registry does not list: its saves carry the plugin's whole config. */
const greeterField = (name: string) => ({
  info: {
    ...flagsInfo,
    key: `greeter.${name}`,
    plugin: 'greeter',
    path: [name],
    default: '',
    jsonSchema: { type: 'string', maxLength: 10 },
  } satisfies SettingInfo,
  setting: (value: string | undefined): EffectiveSetting => ({
    ...effective,
    key: `greeter.${name}`,
    plugin: 'greeter',
    source: value === undefined ? 'default' : 'installation',
    value: value ?? '',
    default: '',
    modified: value !== undefined,
  }),
})

const greeterFields = { greeting: greeterField('greeting'), name: greeterField('name') }

/** The greeter as `plugins.info` reads it back, with the values its config sets. */
const greeterRead = (set: { readonly greeting?: string; readonly name?: string }) =>
  ConfigMessage.LoadedOutside({
    plugin: { id: 'greeter', title: 'Greeter', description: '', settings: [greeterFields.greeting.info, greeterFields.name.info] },
    settings: [greeterFields.greeting.setting(set.greeting), greeterFields.name.setting(set.name)],
  })

const nothingListed = ConfigMessage.Loaded({ plugins: [], slotItems: {}, pluginNames: {}, settings: [], themes: [] })
const greeterSaved = (name: string) => ConfigMessage.Saved({ key: `greeter.${name}`, notice: `Saved greeter.${name}.` })
const greeterSaves = (configs: ReadonlyArray<{ readonly key: string; readonly config: Schema.Json | null }>) =>
  configs.map(({ key, config }) => ({ id: 'greeter', key: `greeter.${key}`, config }))

const greeterInput = (name: string) => Locator.attr('id', `setting-greeter-${name}`)

const openGreeter = (set: { readonly greeting?: string; readonly name?: string }) =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(ConfigNoDeps, { plugin: 'greeter', query: '', modifiedOnly: false })
    scene.resolve(LoadConfig, nothingListed).resolve(LoadOutside, greeterRead(set))

    return {
      scene,
      /** Answers the save the server is busy with, then the read it asks for. */
      saved: (name: string, read: { readonly greeting?: string; readonly name?: string }) =>
        scene.resolve(ConfigureOutside, greeterSaved(name)).resolve(LoadConfig, nothingListed).resolve(LoadOutside, greeterRead(read)),
      saves: () => scene.pending.filter(entry => entry.command.name === 'config-island/ConfigureOutside').map(entry => entry.command.args),
    }
  })

describe('settings form', () => {
  it.effect('an unset nested switch shows the default its Schema declares as On, not Off', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigNoDeps, { plugin: 'demo', query: '', modifiedOnly: false })
      s.resolve(LoadConfig, flagsLoaded)
        .expect(Locator.attr('id', 'setting-demo-flags--on'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('id', 'setting-demo-flags--on'))
        .toHaveText('On')
    }),
  )

  it.effect('two forms of one plugin keep their own state: a write from one leaves the other as it was', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(ConfigNoDeps, props)
      const second = yield* HtmlScene.make(ConfigNoDeps, props)
      first.resolve(LoadConfig, loaded)
      second.resolve(LoadConfig, loaded)

      first.click(hide('host-monitor.memory'))

      const writes = (scene: typeof first) => scene.pending.filter(entry => entry.command.name === 'config-island/SetConfigValue').length
      assert.strictEqual(writes(first), 1, 'the first form saved its Hide')
      assert.strictEqual(writes(second), 0, 'the second form sent nothing')
      second.expect(shown('host-monitor.memory')).toExist().expect(shown('host-monitor.cpu')).toExist()

      first.resolve(SetConfigValue, ConfigMessage.Saved({ key: 'web.regions', notice: 'Saved' })).resolve(LoadConfig, loaded)
    }),
  )

  it.effect('an installed plugin: a second edit made before the first is saved carries both', () =>
    Effect.gen(function* () {
      const { scene, saves, saved } = yield* openGreeter({})
      scene.change(greeterInput('greeting'), 'Hej')
      scene.change(greeterInput('name'), 'Ada')

      assert.deepStrictEqual(
        saves(),
        greeterSaves([
          { key: 'greeting', config: { greeting: 'Hej' } },
          { key: 'name', config: { greeting: 'Hej', name: 'Ada' } },
        ]),
      )

      saved('greeting', { greeting: 'Hej' })
      saved('name', { greeting: 'Hej', name: 'Ada' })
      scene.expect(greeterInput('greeting')).toHaveValue('Hej').expect(greeterInput('name')).toHaveValue('Ada')
    }),
  )

  it.effect('an installed plugin: reading the first save back does not drop the one still on its way', () =>
    Effect.gen(function* () {
      const { scene, saves, saved } = yield* openGreeter({})
      scene.change(greeterInput('greeting'), 'Hej')
      scene.change(greeterInput('name'), 'Ada')
      saved('greeting', { greeting: 'Hej' })
      scene.change(greeterInput('greeting'), 'Hello')

      assert.deepStrictEqual(saves().at(-1), greeterSaves([{ key: 'greeting', config: { greeting: 'Hello', name: 'Ada' } }])[0])

      saved('name', { greeting: 'Hej', name: 'Ada' })
      scene.expect(greeterInput('greeting')).toHaveValue('Hello')
      saved('greeting', { greeting: 'Hello', name: 'Ada' })
    }),
  )

  it.effect('an installed plugin: an edit made while a reset is saved leaves the reset value out', () =>
    Effect.gen(function* () {
      const { scene, saves, saved } = yield* openGreeter({ greeting: 'Hej' })
      scene.click(Locator.attr('id', 'reset-setting-greeter-greeting'))
      scene.change(greeterInput('name'), 'Ada')

      assert.deepStrictEqual(
        saves(),
        greeterSaves([
          { key: 'greeting', config: null },
          { key: 'name', config: { name: 'Ada' } },
        ]),
      )

      saved('greeting', {})
      saved('name', { name: 'Ada' })
    }),
  )

  it.effect('an installed plugin: a value the server refused is not sent again with the next edit', () =>
    Effect.gen(function* () {
      const { scene, saves, saved } = yield* openGreeter({ greeting: 'Hej' })
      scene.change(greeterInput('greeting'), 'Nope')
      scene.resolve(ConfigureOutside, ConfigMessage.Refused({ key: 'greeter.greeting', message: 'Not a greeting.' }))
      scene.change(greeterInput('name'), 'Ada')

      assert.deepStrictEqual(saves(), greeterSaves([{ key: 'name', config: { greeting: 'Hej', name: 'Ada' } }]))

      saved('name', { greeting: 'Hej', name: 'Ada' })
      scene.expect(greeterInput('greeting')).toHaveValue('Nope')
    }),
  )
})
