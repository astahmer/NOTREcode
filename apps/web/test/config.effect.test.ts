import { fieldId } from '@notrecode/web-plugin/settings-form/controls'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { UiSchema } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import type { EffectiveSetting, SettingInfo } from '@notrecode/config/contracts'
import { type Body, createRegistry } from '@notrecode/docklayout/ui/body'
import { PluginUi } from '@notrecode/docklayout/sources'
import { SecretReference } from '@notrecode/runtime-contracts/secret-reference'
import { settingFallbackKey, settingKindKey } from '@notrecode/runtime-contracts/settings'
import { settingControls } from '@notrecode/runtime-contracts/setting-controls'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageOperations, pageSlots } from '@notrecode/web-plugin/page-sources'
import { Effect, Schema } from 'effect'
import type { PluginDetail } from '@notrecode/plugin-manager/contracts'
import { pageSlotSource } from '../src/web/shell/page-registry.ts'
import { registerQuickActionsControl } from '../src/web/shell/quick-actions-setting.ts'
import { registerSettingPickers } from '@notrecode/config/web/setting-pickers'
import type { ShellBodyRequirements, ShellRegistry } from '../src/web/shell/shell-layout.ts'
import {
  ConfigEvents,
  ConfigMessage,
  ConfigNoDeps,
  ConfigureOutside,
  CreateProfile,
  LoadConfig,
  LoadOutside,
  LoadSource,
  outsideRows,
  SetConfigValue,
  UnsetConfigValue,
} from '@notrecode/config/settings-form'
import { WebTheme } from '@notrecode/web-plugin/theme'
import { ThemeCards } from '@notrecode/themes/theme-cards'
import { themeCatalog } from '@notrecode/themes'

/** The JSON Schema `config.schema` sends for an Effect Schema (the registry uses `toJsonSchemaDocument(...).schema`). */
const jsonOf = (schema: Schema.Top): Schema.Json =>
  Schema.decodeUnknownSync(Schema.Json)(JSON.parse(JSON.stringify(Schema.toJsonSchemaDocument(schema).schema)))

const info = (fields: Omit<Partial<SettingInfo>, 'key' | 'jsonSchema'> & { readonly key: string; readonly jsonSchema: Schema.Json }): SettingInfo => ({
  plugin: 'x',
  description: '',
  path: [fields.key],
  scopes: ['installation'],
  saves: 'installation',
  apply: 'live',
  secret: false,
  hasDefault: true,
  default: null,
  env: null,
  ...fields,
  jsonSchema: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(fields.jsonSchema),
})

const setting = (fields: Omit<Partial<EffectiveSetting>, 'key' | 'value'> & { readonly key: string; readonly value: Schema.Json }): EffectiveSetting => ({
  plugin: 'x',
  source: 'default',
  default: null,
  hasDefault: true,
  modified: false,
  layers: [],
  apply: 'live',
  scopes: ['installation'],
  secret: false,
  description: '',
  note: null,
  ...fields,
})

const loaded = (given: { readonly infos: ReadonlyArray<SettingInfo>; readonly values: ReadonlyArray<EffectiveSetting> }) =>
  ConfigMessage.Loaded({ plugins: [{ id: 'x', description: '', settings: given.infos }], settings: given.values, themes: [] })

const poll = info({ key: 'runs.pollIntervalMillis', description: 'How often a run checks its work.', jsonSchema: jsonOf(Schema.Int) })
const pollValue = setting({ key: 'runs.pollIntervalMillis', value: 1000 })

const row = (key: string) => Locator.attr('data-key', key)

const SelectNode = Schema.Struct({
  _tag: Schema.Literal('Child'),
  key: Schema.String,
  props: Schema.Struct({ value: Schema.String, options: Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })) }),
})
/** The props a SelectField child (drawn as a stub in a scene) was handed, found by its key under `node`. */
const selectProps = (node: Locator.Node, key: string): (typeof SelectNode.Type)['props'] | undefined => {
  const select = Schema.decodeUnknownOption(SelectNode)(node)
  if (select._tag === 'Some' && select.value.key === key) return select.value.props
  for (const child of node.children ?? []) {
    const found = selectProps(child, key)
    if (found !== undefined) return found
  }
  return undefined
}

/** Settings › General: every plugin's settings, no search, every setting. */
const every = { plugin: '', query: '', modifiedOnly: false }

describe('Settings › Config on Effect UI', () => {
  it.effect('scene: the panel counts the settings it draws and saves a changed number', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [poll], values: [pollValue] }))
        // A group starts closed: its head is what a person presses first.
        .click(Locator.attr('id', 'config-group-x'))
        // General names no count once read (DSH's General, owner round 13); the search results do.
        .expect(Locator.attr('id', 'config-count'))
        .toHaveAttribute('hidden', '')
        // Dogfood 2026-12-04 #4: a one-setting group read `1 settings`.
        .expect(Locator.attr('id', 'config-group-x-count'))
        .toHaveText('1 setting')
        .expect(row('runs.pollIntervalMillis'))
        .toHaveAttribute('data-modified', 'false')
        .change(Locator.attr('id', 'setting-runs-pollIntervalMillis'), '250')
        .expectExact(SetConfigValue.make({ scope: null, key: 'runs.pollIntervalMillis', value: 250 }))
        .resolve(SetConfigValue, ConfigMessage.Saved({ key: 'runs.pollIntervalMillis', notice: 'Saved runs.pollIntervalMillis.' }))
        .expect(Locator.attr('id', 'config-notice'))
        .toHaveText('Saved runs.pollIntervalMillis.')
        // A save reads the settings again, so the row shows what was written.
        .resolve(
          LoadConfig,
          loaded({ infos: [poll], values: [setting({ key: 'runs.pollIntervalMillis', value: 250, modified: true, source: 'installation' })] }),
        )
    }),
  )

  it.effect('scene: a refused value says why under its row', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [poll], values: [pollValue] }))
        .click(Locator.attr('id', 'config-group-x'))
        .change(Locator.attr('id', 'setting-runs-pollIntervalMillis'), '1')
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'runs.pollIntervalMillis', message: 'Expected an integer ≥ 100' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Expected an integer ≥ 100')
    }),
  )

  it.effect('scene: the search Settings hands in matches a setting by the name a person reads, and opens its group', () =>
    Effect.gen(function* () {
      const other = info({ key: 'trust.reaskOnChange', jsonSchema: jsonOf(Schema.Boolean) })
      const s = yield* HtmlScene.make(ConfigNoDeps, { ...every, query: 'poll interval' })
      s.resolve(
        LoadConfig,
        loaded({ infos: [poll, other], values: [pollValue, setting({ key: 'trust.reaskOnChange', value: false, modified: true, source: 'installation' })] }),
      )
        .expect(Locator.attr('id', 'config-count'))
        .toHaveText('1 of 2 settings')
        .expect(row('runs.pollIntervalMillis'))
        .toExist()
        // The row is named for a person; its key is the tooltip.
        .expect(Locator.attr('for', 'setting-runs-pollIntervalMillis'))
        .toHaveText('Poll interval millis')
        .expect(Locator.attr('for', 'setting-runs-pollIntervalMillis'))
        .toHaveAttribute('data-tip', 'runs.pollIntervalMillis')
    }),
  )

  it.effect('scene: Modified lists only what differs from the defaults, with a Reset that unsets it', () =>
    Effect.gen(function* () {
      const other = info({ key: 'trust.reaskOnChange', jsonSchema: jsonOf(Schema.Boolean) })
      const s = yield* HtmlScene.make(ConfigNoDeps, { ...every, modifiedOnly: true })
      s.resolve(
        LoadConfig,
        loaded({ infos: [poll, other], values: [pollValue, setting({ key: 'trust.reaskOnChange', value: false, modified: true, source: 'installation' })] }),
      )
        .expect(row('runs.pollIntervalMillis'))
        .toBeAbsent()
        .expect(row('trust.reaskOnChange'))
        .toHaveAttribute('data-modified', 'true')
        .click(Locator.attr('id', `reset-${fieldId('trust.reaskOnChange')}`))
        .expectExact(UnsetConfigValue.make({ scope: null, key: 'trust.reaskOnChange' }))
        .resolve(UnsetConfigValue, ConfigMessage.Saved({ key: 'trust.reaskOnChange', notice: 'Reset trust.reaskOnChange.' }))
        // Read again: back at its default, it leaves the Modified list.
        .resolve(LoadConfig, loaded({ infos: [poll, other], values: [pollValue, setting({ key: 'trust.reaskOnChange', value: false })] }))
        .expect(row('trust.reaskOnChange'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: one plugin’s form draws its rows under its section, with no group head and no export', () =>
    Effect.gen(function* () {
      const other = info({ key: 'trust.reaskOnChange', plugin: 'trust', jsonSchema: jsonOf(Schema.Boolean) })
      const plugins = [
        { id: 'x', title: 'X', description: '', settings: [poll] },
        { id: 'trust', title: 'Trust', description: '', settings: [other] },
      ]
      const s = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'trust' })
      s.resolve(
        LoadConfig,
        ConfigMessage.Loaded({ plugins, settings: [pollValue, setting({ key: 'trust.reaskOnChange', plugin: 'trust', value: false })], themes: [] }),
      )
        .expect(row('trust.reaskOnChange'))
        .toExist()
        .expect(row('runs.pollIntervalMillis'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'config-group-trust'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a key the section above draws itself is left out of its form (owner r17-img11)', () =>
    Effect.gen(function* () {
      const sources = info({ key: 'sessions.sources', plugin: 'sessions', jsonSchema: jsonOf(Schema.Struct({ claude: Schema.Boolean })) })
      const batch = info({ key: 'sessions.batchSize', plugin: 'sessions', jsonSchema: jsonOf(Schema.Int) })
      const plugins = [{ id: 'sessions', title: 'Sessions', description: '', settings: [sources, batch] }]
      const values = [
        setting({ key: 'sessions.sources', plugin: 'sessions', value: {} }),
        setting({ key: 'sessions.batchSize', plugin: 'sessions', value: 20 }),
      ]
      const s = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'sessions', omit: ['sessions.sources'] })
      s.resolve(LoadConfig, ConfigMessage.Loaded({ plugins, settings: values, themes: [] }))
        .expect(row('sessions.sources'))
        .toBeAbsent()
        .expect(row('sessions.batchSize'))
        .toExist()
    }),
  )

  /**
   * Owner r26 #4 (golden rule 15): Settings › Plugins drew an installed plugin's config as a second, cruder form
   * (camelCase keys, a Save button). A plugin the registry does not list now draws as Settings' own rows, read from
   * `plugins.info` and applied at once through `plugins.configure`, the whole config each time.
   */
  it.effect('scene: a plugin outside the registry draws as Settings rows and applies each change through plugins.configure', () =>
    Effect.gen(function* () {
      const greeter: PluginDetail = {
        id: 'greeter',
        name: 'Greeter',
        description: 'Greets people.',
        kind: 'installed',
        status: 'enabled',
        version: '1.0.0',
        source: '/tmp/greeter',
        exposes: [],
        calls: [],
        permissions: [],
        missing: [],
        placement: 'local',
        configurable: true,
        area: null,
        icon: null,
        screenshots: 0,
        core: false,
        hosts: [],
        tags: [],
        onboarding: 0,
        diagnostics: [],
        config: { greeting: 'hi' },
        configSchema: jsonOf(
          Schema.Struct({
            greeting: Schema.optionalKey(Schema.String),
            loud: Schema.optionalKey(Schema.Boolean),
            times: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })).annotate({ description: 'How many times.' })),
          }),
        ),
        settings: { installation: { enabled: null, config: null }, project: null },
        requires: [],
        lock: null,
        steps: [],
        gallery: [],
        pitch: null,
        useCases: [],
      }
      const rows = yield* Story.make(ConfigNoDeps, { ...every, plugin: 'greeter' })
      rows
        .resolve(LoadConfig, loaded({ infos: [poll], values: [pollValue] }))
        .expectExact(LoadOutside.make({ id: 'greeter' }))
        .resolve(LoadOutside, ConfigMessage.LoadedOutside(outsideRows(greeter)))
        .send(ConfigMessage.SetAt({ key: 'greeter.loud', path: [], value: true }))
        .expectExact(ConfigureOutside.make({ id: 'greeter', key: 'greeter.loud', config: { greeting: 'hi', loud: true } }))
        // The one way this save fails: refused for its setting, which leaves the edit out of the next save.
        .resolve(ConfigureOutside, ConfigMessage.Refused({ key: 'greeter.loud', message: 'scene' }))
        .send(ConfigMessage.Reset({ key: 'greeter.greeting' }))
        .expectExact(ConfigureOutside.make({ id: 'greeter', key: 'greeter.greeting', config: null }))
        .resolve(ConfigureOutside, ConfigMessage.Refused({ key: 'greeter.greeting', message: 'scene' }))
      const view = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'greeter' })
      view
        .resolve(LoadConfig, loaded({ infos: [poll], values: [pollValue] }))
        .resolve(LoadOutside, ConfigMessage.LoadedOutside(outsideRows(greeter)))
        // The name a person reads, its description, its bounds and a switch: the Settings section's row, no Save.
        .expect(Locator.attr('for', 'setting-greeter-times'))
        .toHaveText('Times')
        .expect(Locator.attr('data-setting-description', 'greeter.times'))
        .toHaveText('How many times.')
        .expect(Locator.attr('data-setting-bounds', 'greeter.times'))
        .toHaveText('1–3')
        .expect(Locator.attr('id', 'setting-greeter-loud'))
        .toHaveAttribute('role', 'switch')
        .expect(row('runs.pollIntervalMillis'))
        .toBeAbsent()
        .change(Locator.attr('id', 'setting-greeter-times'), '9')
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/1 to 3|1–3|from 1/u)
    }),
  )

  /** Owner r26 #6: "Web enabled" inside the web UI could only pull the page out from under the person pressing it. */
  it.effect('scene: a plugin that hosts the web UI, or a core one, has no on/off row here; another plugin keeps its switch', () =>
    Effect.gen(function* () {
      const switchOf = (plugin: string) => info({ key: `${plugin}.enabled`, plugin, jsonSchema: { type: 'boolean' } })
      const enter = info({ key: 'web.busyEnter', plugin: 'web', jsonSchema: jsonOf(Schema.Literals(['queue', 'steer'])) })
      const plugins = [
        { id: 'web', title: 'Web', description: '', settings: [switchOf('web'), enter], hosts: ['web' as const] },
        { id: 'plugin-manager', title: 'Plugins', description: '', settings: [switchOf('plugin-manager')], core: true },
        { id: 'inbox', title: 'Inbox', description: '', settings: [switchOf('inbox')] },
      ]
      const values = [
        setting({ key: 'web.enabled', plugin: 'web', value: true }),
        setting({ key: 'web.busyEnter', plugin: 'web', value: 'queue' }),
        setting({ key: 'plugin-manager.enabled', plugin: 'plugin-manager', value: true }),
        setting({ key: 'inbox.enabled', plugin: 'inbox', value: true }),
      ]
      const s = yield* HtmlScene.make(ConfigNoDeps, { ...every, query: 'enabled' })
      s.resolve(LoadConfig, ConfigMessage.Loaded({ plugins, settings: values, themes: [] }))
        .expect(row('web.enabled'))
        .toBeAbsent()
        .expect(row('plugin-manager.enabled'))
        .toBeAbsent()
        .expect(row('inbox.enabled'))
        .toExist()
      const general = yield* HtmlScene.make(ConfigNoDeps, every)
      general
        .resolve(LoadConfig, ConfigMessage.Loaded({ plugins, settings: values, themes: [] }))
        .expect(Locator.attr('data-general-topic', 'More'))
        .toBeAbsent()
        .expect(row('web.busyEnter'))
        .toExist()
    }),
  )

  /** Owner r26 #5: General names which notrecode runs, the commit linked to GitHub, and when it was made. */
  it.effect('scene: General’s About shows the version, the linked commit and the release time; unknown reads as unknown', () =>
    Effect.gen(function* () {
      const commit = 'a'.repeat(40)
      const stamped = {
        version: '0.0.2',
        commit,
        commitUrl: `https://github.com/astahmer/notrecode/commit/${commit}`,
        releasedAt: '2026-12-05T09:30:00Z',
        source: 'build' as const,
      }
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(
        LoadConfig,
        ConfigMessage.Loaded({ plugins: [{ id: 'x', description: '', settings: [poll] }], settings: [pollValue], themes: [], version: stamped }),
      )
        .expect(Locator.attr('data-version', '0.0.2'))
        .toHaveText('NOTREcode 0.0.2')
        .expect(Locator.attr('id', 'config-version-commit'))
        .toHaveAttribute('href', `https://github.com/astahmer/notrecode/commit/${commit}`)
        .expect(Locator.attr('id', 'config-version-commit'))
        .toHaveText('aaaaaaaaaaaa')
        .expect(Locator.attr('id', 'config-version-released'))
        .toHaveText('2026-12-05 09:30')
      const unknown = yield* HtmlScene.make(ConfigNoDeps, every)
      unknown
        .resolve(
          LoadConfig,
          ConfigMessage.Loaded({
            plugins: [{ id: 'x', description: '', settings: [poll] }],
            settings: [pollValue],
            themes: [],
            version: { version: '0.0.2', commit: null, commitUrl: null, releasedAt: null, source: 'unknown' },
          }),
        )
        .expect(Locator.attr('id', 'config-version-released'))
        .toHaveText('Unknown')
        .expect(Locator.attr('id', 'config-version-commit'))
        .toBeAbsent()
      // A plugin's own form names no version.
      const form = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'x' })
      form
        .resolve(
          LoadConfig,
          ConfigMessage.Loaded({ plugins: [{ id: 'x', description: '', settings: [poll] }], settings: [pollValue], themes: [], version: stamped }),
        )
        .expect(Locator.attr('id', 'config-version'))
        .toBeAbsent()
    }),
  )

  /**
   * Owner r26 #7 (golden rule 16): the status bar's chips were three free-text "Add…" lists. Their Schema declares the
   * query that lists the chips, so the form draws every known chip once, in order, with Pinned and Hidden per row.
   */
  it.effect('scene: an object with a declared source is one row per known id, ordered, with a toggle per flag', () =>
    Effect.gen(function* () {
      const source = { operation: 'accounts.list', id: 'account.id', label: 'account.displayName', order: 'order', flags: ['pinned', 'hidden'] }
      const chips = info({
        key: 'web.statusChips',
        plugin: 'web',
        jsonSchema: {
          ...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
            jsonOf(
              Schema.Struct({
                order: Schema.Array(Schema.String),
                pinned: Schema.Array(Schema.String),
                hidden: Schema.Array(Schema.String),
                shortNames: Schema.Boolean,
              }),
            ),
          ),
          'x-source': source,
        },
      })
      const value = { order: ['codex'], pinned: ['codex'], hidden: [], shortNames: true }
      const plugins = [{ id: 'web', title: 'Web', description: '', settings: [chips] }]
      const s = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'web' })
      s.resolve(LoadConfig, ConfigMessage.Loaded({ plugins, settings: [setting({ key: 'web.statusChips', plugin: 'web', value })], themes: [] }))
        .expectExact(LoadSource.make({ source }))
        .resolve(
          LoadSource,
          ConfigMessage.LoadedSource({
            key: JSON.stringify(['accounts.list', null]),
            items: [
              { id: 'claude', label: 'Claude work' },
              { id: 'codex', label: 'Codex' },
            ],
          }),
        )
        // Every known chip once: the ordered one first, then the rest as the accounts list them; no free-text field left.
        .expect(Locator.attr('data-setting-pick'))
        .toHaveCount(2)
        .expect(Locator.inside(Locator.attr('data-setting-source', 'web.statusChips'), Locator.attr('placeholder', 'Add…')))
        .toBeAbsent()
        .expect(Locator.attr('data-pick-flag', 'codex/pinned'))
        .toHaveAttribute('aria-pressed', 'true')
        .click(Locator.attr('data-pick-flag', 'claude/hidden'))
        .expectExact(SetConfigValue.make({ scope: null, key: 'web.statusChips', value: { ...value, hidden: ['claude'] } }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'web.statusChips', message: 'scene' }))
        .click(Locator.attr('data-pick-up', 'claude'))
        .expectExact(SetConfigValue.make({ scope: null, key: 'web.statusChips', value: { ...value, hidden: ['claude'], order: ['claude', 'codex'] } }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'web.statusChips', message: 'scene' }))
    }),
  )

  it.effect('scene: a list with a declared source picks from the ids not chosen yet; an unreadable source keeps free text', () =>
    Effect.gen(function* () {
      const source = { operation: 'operations.list', path: 'operations', id: 'id' }
      const ops = info({ key: 'budgets.operations', plugin: 'budgets', jsonSchema: { type: 'array', items: { type: 'string' }, 'x-source': source } })
      const plugins = [{ id: 'budgets', title: 'Budgets', description: '', settings: [ops] }]
      const loadedOps = ConfigMessage.Loaded({
        plugins,
        settings: [setting({ key: 'budgets.operations', plugin: 'budgets', value: ['agent.run'] })],
        themes: [],
      })
      const s = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'budgets' })
      s.resolve(LoadConfig, loadedOps)
        .resolve(
          LoadSource,
          ConfigMessage.LoadedSource({
            key: JSON.stringify(['operations.list', null]),
            items: ['agent.run', 'models.invoke', 'codemode.run'].map(id => ({ id, label: id })),
          }),
        )
        .expect(Locator.attr('data-setting-pick', 'agent.run'))
        .toExist()
      // Every word the source knows but the value does not hold is one click away, under the name its declaration gives.
      const offered = s.all(Locator.attr('data-setting-offer')).length
      assert.strictEqual(offered, 2, 'models.invoke and codemode.run are offered; agent.run is already a chip')
      s.click(Locator.attr('data-setting-offer', 'codemode.run'))
        .expectExact(SetConfigValue.make({ scope: null, key: 'budgets.operations', value: ['agent.run', 'codemode.run'] }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'budgets.operations', message: 'scene' }))
      const again = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'budgets' })
      again
        .resolve(LoadConfig, loadedOps)
        .resolve(
          LoadSource,
          ConfigMessage.LoadedSource({ key: JSON.stringify(['operations.list', null]), items: ['agent.run'].map(id => ({ id, label: 'Run an agent' })) }),
        )
        // A chip reads the name its declaration gives it, the id quiet after it.
        .expect(Locator.attr('data-setting-pick', 'agent.run'))
        .toHaveText(/^Run an agentagent\.run/)
      s.click(HtmlLocator.role('button', { name: 'Remove agent.run' }))
        .expectExact(SetConfigValue.make({ scope: null, key: 'budgets.operations', value: ['codemode.run'] }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'budgets.operations', message: 'scene' }))
      const unreadable = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'budgets' })
      unreadable
        .resolve(LoadConfig, loadedOps)
        .resolve(LoadSource, ConfigMessage.LoadedSource({ key: JSON.stringify(['operations.list', null]), items: null }))
        // A declared source that could not be read keeps the words as chips and says what to do, never a dead picker.
        .expect(Locator.attr('data-setting-unread', 'budgets.operations'))
        .toExist()
        .expect(Locator.attr('data-setting-unread', 'budgets.operations'))
        .toHaveText(/could not be read/)
    }),
  )

  it.effect('scene: a setting with no shape keeps its raw JSON behind a closed "Edit as JSON" disclosure (owner r17 #12)', () =>
    Effect.gen(function* () {
      const raw = info({ key: 'annotations.config', plugin: 'annotations', jsonSchema: jsonOf(Schema.Unknown) })
      const plugins = [{ id: 'annotations', title: 'Annotations', description: '', settings: [raw] }]
      const disclosure = Locator.attr('data-json-disclosure', 'annotations.config')
      const s = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'annotations' })
      s.resolve(
        LoadConfig,
        ConfigMessage.Loaded({ plugins, settings: [setting({ key: 'annotations.config', plugin: 'annotations', value: null })], themes: [] }),
      )
        .expect(Locator.inside(disclosure, Locator.tag('summary')))
        .toHaveText('Edit as JSONNot set')
        // Closed by default: a person sees one quiet line, never an empty textarea (r17-img12).
        .expect(Locator.attr('open'))
        .toBeAbsent()
        .expect(Locator.inside(disclosure, Locator.tag('textarea')))
        .toHaveCount(1)
        // A refused value opens it, so the reason sits next to the text being fixed.
        .change(Locator.attr('id', 'setting-annotations-config'), '{"a":1}')
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'annotations.config', message: 'Unknown key a' }))
        .expect(disclosure)
        .toHaveAttribute('open', '')
    }),
  )

  it.effect('scene: Settings › General draws a head per group, and a group draws its rows only once opened', () =>
    Effect.gen(function* () {
      const ids = ['alpha', 'beta', 'gamma']
      const plugins = ids.map(id => ({
        id,
        title: `${id} settings`,
        description: '',
        settings: Array.from({ length: 10 }, (_, index) => info({ key: `${id}.s${index}`, plugin: id, jsonSchema: jsonOf(Schema.Int) })),
      }))
      const values = plugins.flatMap(plugin => plugin.settings.map(entry => setting({ key: entry.key, plugin: plugin.id, value: 1 })))
      const rows = Locator.inside(Locator.attr('id', 'config'), Locator.tag('li'))
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, ConfigMessage.Loaded({ plugins, settings: values, themes: [] }))
        // Closed, a group is its head: no row, so no control, nothing to paint.
        .expect(rows)
        .toHaveCount(0)
        .expect(Locator.attr('aria-expanded', 'false'))
        .toHaveCount(3)
        .expect(Locator.attr('id', 'config-group-beta'))
        .toHaveAccessibleName('beta settings 10 settings')
        .click(Locator.attr('id', 'config-group-beta'))
        .expect(Locator.inside(Locator.attr('data-plugin', 'beta'), Locator.tag('li')))
        .toHaveCount(10)
        .expect(Locator.attr('id', 'config-group-beta'))
        .toHaveAttribute('aria-expanded', 'true')
      // A search draws what it matches in every group, opened or not.
      const searched = yield* HtmlScene.make(ConfigNoDeps, { ...every, query: '.s1' })
      searched
        .resolve(LoadConfig, ConfigMessage.Loaded({ plugins, settings: values, themes: [] }))
        .expect(rows)
        .toHaveCount(3)
        .expect(Locator.attr('id', 'config-count'))
        .toHaveText('3 of 30 settings')
    }),
  )

  it.effect('scene: a list of objects gets a fieldset per row, Add and Remove, no JSON textarea', () =>
    Effect.gen(function* () {
      const columns = info({ key: 'x.columns', jsonSchema: jsonOf(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))) })
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [columns], values: [setting({ key: 'x.columns', value: [{ id: 'todo', name: 'Todo' }] })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .expect(Locator.inside(row('x.columns'), Locator.tag('fieldset')))
        .toExist()
        .expect(Locator.inside(row('x.columns'), Locator.tag('textarea')))
        .toBeAbsent()
        .click(Locator.inside(row('x.columns'), HtmlLocator.role('button', { name: 'Add' })))
        .expectExact(
          SetConfigValue.make({
            scope: null,
            key: 'x.columns',
            value: [
              { id: 'todo', name: 'Todo' },
              { id: '', name: '' },
            ],
          }),
        )
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.columns', message: 'scene' }))
    }),
  )

  /** Owner round 36 (image 11): a search drew every setting of a plugin that is off, as if it ran. */
  it.effect('scene: a search folds a plugin that is off under its name with Enable, and Enable turns it on (r36-img11)', () =>
    Effect.gen(function* () {
      const enabled = info({ key: 'x.enabled', jsonSchema: jsonOf(Schema.Boolean) })
      const mode = info({ key: 'x.mode', jsonSchema: jsonOf(Schema.String) })
      const s = yield* HtmlScene.make(ConfigNoDeps, { plugin: '', query: 'x', modifiedOnly: false })
      s.resolve(LoadConfig, loaded({ infos: [enabled, mode], values: [setting({ key: 'x.enabled', value: false }), setting({ key: 'x.mode', value: 'a' })] }))
        .expect(row('x.mode'))
        .toBeAbsent()
        .expect(Locator.attr('data-plugin-off', 'x'))
        .toHaveText('Off')
        .click(Locator.attr('id', 'config-enable-x'))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.enabled', value: true }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.enabled', message: 'scene' }))
        // Its settings stay one press away.
        .click(Locator.attr('id', 'config-group-x'))
        .expect(row('x.mode'))
        .toExist()
    }),
  )

  /** Owner round 36 (image 10): General opened with a tall empty gap above About and between its topics. */
  it.effect('scene: General keeps no empty notice line in its column, so About sits right under the search (r36-img10)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [poll], values: [pollValue] }))
        .expect(Locator.attr('id', 'config-notice'))
        .toHaveAttribute('hidden', '')
    }),
  )

  it.effect('scene: a record is key → value rows with ×, and the Key and Value row adds an entry once both are typed (r35-img16, r35-img19)', () =>
    Effect.gen(function* () {
      const shortcuts = info({ key: 'x.shortcuts', jsonSchema: jsonOf(Schema.Record(Schema.String, Schema.NullOr(Schema.String))) })
      const newKey = Locator.attr('id', fieldId('x.shortcuts', ['$new', 'key']))
      const newValue = Locator.attr('id', fieldId('x.shortcuts', ['$new', 'value']))
      const add = Locator.inside(row('x.shortcuts'), HtmlLocator.role('button', { name: 'Add' }))
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [shortcuts], values: [setting({ key: 'x.shortcuts', value: { s: 'inbox' } })] }))
        .click(Locator.attr('id', 'config-group-x'))
        // VS Code's object-setting table and dshfiles' RecordInput: the key is read, not an `entry1` field to rename.
        .expect(Locator.attr('data-setting-entry-key', 'x.shortcuts/s'))
        .toHaveText('s')
        .expect(Locator.attr('id', fieldId('x.shortcuts', ['s'])))
        .toHaveValue('inbox')
        // A text that may be null stays a text field in a record: no On/Off switch per entry.
        .expect(Locator.inside(row('x.shortcuts'), HtmlLocator.role('switch')))
        .toBeAbsent()
        .expect(add)
        .toBeDisabled()
        .type(newKey, 's')
        .type(newValue, 'search')
        // A key already in the table adds nothing.
        .expect(add)
        .toBeDisabled()
        .type(newKey, 'n')
        .type(newValue, '')
        // Nothing is sent before the value is typed, so no refusal ever lands on an empty new entry.
        .expect(add)
        .toBeDisabled()
        .type(newValue, 'threads new')
        .expect(add)
        .toBeDisabled(false)
        .keydown(newValue, 'Enter')
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.shortcuts', value: { s: 'inbox', n: 'threads new' } }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.shortcuts', message: 'scene' }))
        .click(HtmlLocator.role('button', { name: 'Remove s' }))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.shortcuts', value: { n: 'threads new' } }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.shortcuts', message: 'scene' }))
    }),
  )

  it.effect('scene: a list of objects is one folded row per item with its name and summary, nested groups without a box of their own (r35-img17)', () =>
    Effect.gen(function* () {
      const token = Schema.Struct({
        token: SecretReference,
        participant: Schema.Struct({ id: Schema.String, kind: Schema.Literals(['human', 'agent']) }),
      })
      const tokens = info({ key: 'x.tokens', jsonSchema: jsonOf(Schema.Array(token)) })
      const value = [{ token: 'secret:SERVER_OWNER', participant: { id: 'local', kind: 'human' } }]
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [tokens], values: [setting({ key: 'x.tokens', value })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .expect(Locator.attr('data-setting-item-title', 'x.tokens/0'))
        .toHaveText('SERVER_OWNER')
        .expect(Locator.attr('data-setting-item-summary', 'x.tokens/0'))
        .toHaveText('local · Human')
        .expect(Locator.attr('data-setting-item', 'x.tokens/0'))
        .toHaveAttribute('open', false)
        // The item's fields sit in its row; Participant's id and kind are no card inside a card.
        .expect(Locator.inside(row('x.tokens'), Locator.tag('fieldset')))
        .toHaveCount(1)
        .click(HtmlLocator.role('button', { name: 'Remove SERVER_OWNER' }))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.tokens', value: [] }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.tokens', message: 'scene' }))
    }),
  )

  it.effect('scene: per-kind overrides draw only the kinds set, folded to one line, with Add override for the rest (r33-img15)', () =>
    Effect.gen(function* () {
      const override = Schema.Struct({ binary: Schema.String, args: Schema.optionalKey(Schema.Array(Schema.String)) })
      const cli = info({
        key: 'x.cli',
        jsonSchema: jsonOf(Schema.Struct({ claude: Schema.optionalKey(override), codex: Schema.optionalKey(override), vibe: Schema.optionalKey(override) })),
      })
      const value = { claude: { binary: '/opt/claude', args: ['--fast', '--quiet'] } }
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      const select = (state: Locator.Node) => selectProps(state, fieldId('x.cli', ['$add']))
      s.resolve(LoadConfig, loaded({ infos: [cli], values: [setting({ key: 'x.cli', value, modified: true, source: 'installation' })] }))
        .click(Locator.attr('id', 'config-group-x'))
        // VS Code's settings editor and Raycast's preferences: an override is one folded line saying what it changes.
        .expect(Locator.attr('data-setting-override', 'x.cli/claude'))
        .toExist()
        .expect(Locator.attr('data-setting-override', 'x.cli/claude'))
        .toHaveAttribute('open', false)
        .expect(Locator.attr('data-setting-override-summary', 'x.cli/claude'))
        .toHaveText('Binary /opt/claude · Args --fast --quiet')
        // A kind nobody overrides draws no empty box: Add override lists it instead.
        .expect(Locator.attr('data-setting-override', 'x.cli/codex'))
        .toBeAbsent()
      assert.deepStrictEqual(
        select(s.get(row('x.cli')))?.options.map(option => option.label),
        ['Codex', 'Vibe'],
      )
      s.childEmit(SelectField, fieldId('x.cli', ['$add']), SelectFieldEvents.Changed({ value: 'codex' }))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.cli', value: { ...value, codex: { binary: '' } } }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.cli', message: 'scene' }))
        // A refused save keeps the last edit on show, so Reset takes Claude out of that.
        .click(HtmlLocator.role('button', { name: 'Reset the Claude override' }))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.cli', value: { codex: { binary: '' } } }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.cli', message: 'scene' }))
    }),
  )

  /**
   * The lead's review of round 33 item 15 (VS Code's settings editor, Raycast's preferences): an object of per-kind
   * overrides folds to one line saying how many kinds are overridden, each set kind and the group carry a Modified dot,
   * each kind says the layer it comes from and has its own Reset.
   */
  it.effect('scene: per-kind overrides fold under “1 of 3 kinds overridden”, each kind with its dot, its layer and its Reset', () =>
    Effect.gen(function* () {
      const override = Schema.Struct({ binary: Schema.String, args: Schema.optionalKey(Schema.Array(Schema.String)) })
      const cli = info({
        key: 'x.cli',
        jsonSchema: jsonOf(Schema.Struct({ claude: Schema.optionalKey(override), codex: Schema.optionalKey(override), vibe: Schema.optionalKey(override) })),
      })
      const value = { claude: { binary: '/opt/claude' } }
      const layers = [{ source: 'project' as const, active: true, value, location: '/repo/.notrecode/config.json' }]
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [cli], values: [setting({ key: 'x.cli', value, modified: true, source: 'project', layers })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .expect(Locator.attr('data-setting-overrides', 'x.cli'))
        .toHaveAttribute('open', false)
        .expect(Locator.attr('data-setting-overrides-summary', 'x.cli'))
        .toHaveText('1 of 3 kinds overridden')
        .expect(Locator.inside(Locator.attr('data-setting-overrides-summary', 'x.cli'), Locator.attr('data-modified-dot', '')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-setting-override', 'x.cli/claude'), Locator.attr('data-modified-dot', '')))
        .toExist()
        .expect(Locator.attr('data-setting-override-layer', 'x.cli/claude'))
        .toHaveText('Project')
        .click(HtmlLocator.role('button', { name: 'Reset the Claude override' }))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.cli', value: {} }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.cli', message: 'scene' }))
    }),
  )

  it.effect('scene: the search reads nested keys and descriptions, so “binary” finds the CLI overrides', () =>
    Effect.gen(function* () {
      const override = Schema.Struct({ binary: Schema.String.annotate({ description: 'The executable to run instead.' }) })
      const cli = info({ key: 'x.cli', jsonSchema: jsonOf(Schema.Struct({ claude: Schema.optionalKey(override) })) })
      const values = [setting({ key: 'x.cli', value: {} }), pollValue]
      const byKey = yield* HtmlScene.make(ConfigNoDeps, { ...every, query: 'binary' })
      byKey
        .resolve(LoadConfig, loaded({ infos: [cli, poll], values }))
        .expect(Locator.attr('id', 'config-count'))
        .toHaveText('1 of 2 settings')
        .expect(row('x.cli'))
        .toExist()
      const byDescription = yield* HtmlScene.make(ConfigNoDeps, { ...every, query: 'executable' })
      byDescription
        .resolve(LoadConfig, loaded({ infos: [cli, poll], values }))
        .expect(Locator.attr('id', 'config-count'))
        .toHaveText('1 of 2 settings')
    }),
  )

  it.effect('scene: a saved edit offers Undo, which writes back what was there before', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [poll], values: [pollValue] }))
        .click(Locator.attr('id', 'config-group-x'))
        .change(Locator.attr('id', 'setting-runs-pollIntervalMillis'), '250')
        .expectExact(SetConfigValue.make({ scope: null, key: 'runs.pollIntervalMillis', value: 250 }))
        .resolve(SetConfigValue, ConfigMessage.Saved({ key: 'runs.pollIntervalMillis', notice: 'Saved runs.pollIntervalMillis.' }))
        .resolve(
          LoadConfig,
          loaded({ infos: [poll], values: [setting({ key: 'runs.pollIntervalMillis', value: 250, modified: true, source: 'installation' })] }),
        )
        .expect(Locator.attr('id', 'config-notice'))
        .toHaveText('Saved runs.pollIntervalMillis.')
        .expect(Locator.attr('id', 'config-undo'))
        .toHaveAccessibleName('Undo the change to runs.pollIntervalMillis')
        // It was the default before: Undo takes the value back out.
        .click(Locator.attr('id', 'config-undo'))
        .expectExact(UnsetConfigValue.make({ scope: null, key: 'runs.pollIntervalMillis' }))
        .resolve(UnsetConfigValue, ConfigMessage.Saved({ key: 'runs.pollIntervalMillis', notice: 'Reset runs.pollIntervalMillis.' }))
        .expect(Locator.attr('id', 'config-undo'))
        .toBeAbsent()
        .resolve(LoadConfig, loaded({ infos: [poll], values: [pollValue] }))
    }),
  )

  it.effect('scene: a tagged union picks its kind, draws only that kind and starts the new one from its defaults', () =>
    Effect.gen(function* () {
      const provider = info({
        key: 'x.provider',
        jsonSchema: jsonOf(
          Schema.Union([
            Schema.Struct({ id: Schema.Literal('brave'), key: Schema.String }),
            Schema.Struct({ id: Schema.Literal('searxng'), url: Schema.String }),
          ]),
        ),
      })
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [provider], values: [setting({ key: 'x.provider', value: { id: 'brave', key: 'secret:BRAVE' } })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .expect(HtmlLocator.label('x.provider id'))
        .toBeAbsent()
        // The page's select (no native one): a pick reaches the form as the SelectField's Changed.
        .childEmit(SelectField, fieldId('x.provider', ['$kind']), SelectFieldEvents.Changed({ value: 'searxng' }))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.provider', value: { id: 'searxng', url: '' } }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.provider', message: 'scene' }))
    }),
  )

  it.effect('scene: an optional choice keeps a Default entry that takes the value back out', () =>
    Effect.gen(function* () {
      const many = Schema.Literals(['one', 'two', 'three', 'four', 'five'])
      const prefs = info({ key: 'x.prefs', jsonSchema: jsonOf(Schema.Struct({ mode: Schema.optionalKey(many) })) })
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [prefs], values: [setting({ key: 'x.prefs', value: { mode: 'two' } })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .childEmit(SelectField, fieldId('x.prefs', ['mode']), SelectFieldEvents.Changed({ value: '' }))
        // An emptied optional field is a value taken out of the setting, so the save carries the whole value.
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.prefs', value: {} }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.prefs', message: 'scene' }))
    }),
  )

  it.effect('scene: a few short choices are a segmented control, an unset one pressing Default (r14-img5)', () =>
    Effect.gen(function* () {
      const prefs = info({ key: 'x.surface', jsonSchema: jsonOf(Schema.Struct({ mode: Schema.optionalKey(Schema.Literals(['auto', 'flat'])) })) })
      const segment = (name: string) => Locator.inside(row('x.surface'), HtmlLocator.role('button', { name }))
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [prefs], values: [setting({ key: 'x.surface', value: {} })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .expect(segment('Default'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(segment('Flat'))
        .toHaveAttribute('aria-pressed', 'false')
        .click(segment('Flat'))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.surface', value: { mode: 'flat' } }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.surface', message: 'scene' }))
    }),
  )

  it.effect(
    'scene: Motion is one switch; while it is on, Frame rate is a compact select whose Auto takes the cap back out; off, it is gone (owner round 40)',
    () =>
      Effect.gen(function* () {
        const theme = info({ key: 'web.theme', jsonSchema: jsonOf(WebTheme) })
        const fps = fieldId('web.theme', ['fps'])
        const motion = Locator.attr('id', fieldId('web.theme', ['motion']))
        const s = yield* HtmlScene.make(ConfigNoDeps, every)
        s.resolve(
          LoadConfig,
          loaded({ infos: [theme], values: [setting({ key: 'web.theme', value: { mode: 'dark', name: 'night-reef', motion: true, fps: 15 } })] }),
        )
        const picked = selectProps(s.get(row('web.theme')), fps)
        assert.deepStrictEqual(
          picked?.options.map(option => option.label),
          ['Auto', '15 fps', '24 fps', '30 fps', '60 fps'],
        )
        assert.strictEqual(picked?.value, '15')
        // No segmented control wraps beside the switch any more.
        s.expect(Locator.attr('data-setting-option')).toHaveCount(0)
        s.childEmit(SelectField, fps, SelectFieldEvents.Changed({ value: '' })).emitted(ConfigEvents.ThemeChose({ fps: null }))
        assert.strictEqual(selectProps(s.get(row('web.theme')), fps)?.value, '')
        s.click(motion).emitted(ConfigEvents.ThemeChose({ motion: false }))
        assert.isUndefined(selectProps(s.get(row('web.theme')), fps), 'off, there is no frame rate to pick')
      }),
  )

  it.effect('scene: Motion reads on with nothing saved, as the page moves an animated theme, and turning it off saves false', () =>
    Effect.gen(function* () {
      const theme = info({ key: 'web.theme', jsonSchema: jsonOf(WebTheme) })
      const motion = Locator.attr('id', fieldId('web.theme', ['motion']))
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [theme], values: [setting({ key: 'web.theme', value: { mode: 'dark', name: 'night-reef' } })] }))
        .expect(motion)
        .toHaveAttribute('aria-checked', 'true')
        .click(motion)
        .emitted(ConfigEvents.ThemeChose({ motion: false }))
    }),
  )

  it.effect('Appearance keeps Light, Dark and System in one segmented control, and lists the themes under Still and Animated (owner round 41)', () =>
    Effect.gen(function* () {
      const theme = info({ key: 'web.theme', jsonSchema: jsonOf(WebTheme) })
      const cards = Locator.attr('data-theme-name')
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(
        LoadConfig,
        ConfigMessage.Loaded({
          plugins: [{ id: 'x', description: '', settings: [theme] }],
          settings: [setting({ key: 'web.theme', value: { mode: 'light', name: 'warm' } })],
          themes: ThemeCards.of(themeCatalog),
        }),
      )
        .expect(Locator.attr('data-theme-mode'))
        .toHaveCount(3)
        // The list is there without a fold to open, under its two headings.
        .expect(Locator.attr('data-theme-group', 'still'))
        .toExist()
        .expect(Locator.attr('data-theme-group', 'animated'))
        .toExist()
        .expect(cards)
        .toHaveCount(ThemeCards.of(themeCatalog).length)
        .expect(Locator.attr('data-theme-name', 'warm'))
        .toHaveAttribute('aria-checked', 'true')
        // The folding row that named the chosen theme is gone: the list shows it.
        .expect(Locator.attr('id', 'config-themes'))
        .toBeAbsent()
        .click(Locator.attr('data-theme-mode', 'dark'))
        .emitted(ConfigEvents.ThemeChose({ mode: 'dark' }))
        .click(Locator.attr('data-theme-name', 'koi-pond'))
        .emitted(ConfigEvents.ThemeChose({ name: 'koi-pond' }))
    }),
  )

  it.effect('scene: the pane beside the list previews the theme the pointer is over, and paints nothing until a click', () =>
    Effect.gen(function* () {
      const theme = info({ key: 'web.theme', jsonSchema: jsonOf(WebTheme) })
      const pane = (id: string) => Locator.attr('data-theme-pane', id)
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(
        LoadConfig,
        ConfigMessage.Loaded({
          plugins: [{ id: 'x', description: '', settings: [theme] }],
          settings: [setting({ key: 'web.theme', value: { mode: 'dark', name: 'warm' } })],
          themes: ThemeCards.of(themeCatalog),
        }),
      )
        // Nothing hovered: the pane shows the theme the page paints.
        .expect(pane('warm'))
        .toExist()
        .fire(Locator.attr('data-theme-name', 'koi-pond'), 'mouseenter')
        .expect(pane('koi-pond'))
        .toExist()
        .expect(pane('warm'))
        .toBeAbsent()
        // The pointer leaves: the pane goes back to the chosen theme, and no pick was emitted at any point.
        .fire(Locator.attr('data-theme-name', 'koi-pond'), 'mouseleave')
        .expect(pane('warm'))
        .toExist()
        .click(Locator.attr('data-theme-name', 'koi-pond'))
        .emitted(ConfigEvents.ThemeChose({ name: 'koi-pond' }))
    }),
  )

  it.effect('scene: past twelve themes Appearance offers a search, which narrows the list to the themes it names', () =>
    Effect.gen(function* () {
      const theme = info({ key: 'web.theme', jsonSchema: jsonOf(WebTheme) })
      const search = Locator.attr('id', 'config-theme-search')
      const cards = Locator.attr('data-theme-name')
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(
        LoadConfig,
        ConfigMessage.Loaded({
          plugins: [{ id: 'x', description: '', settings: [theme] }],
          settings: [setting({ key: 'web.theme', value: { mode: 'dark', name: 'warm' } })],
          themes: ThemeCards.of(themeCatalog),
        }),
      )
        .expect(search)
        .toExist()
        .type(search, 'koi')
        .expect(cards)
        .toHaveCount(2)
        .expect(Locator.attr('data-theme-name', 'koi-pond'))
        .toExist()
        .type(search, 'zzz')
        .expect(cards)
        .toHaveCount(0)
      // Three built-in themes fit without a search field, which would only take room.
      const few = yield* HtmlScene.make(ConfigNoDeps, every)
      few
        .resolve(
          LoadConfig,
          ConfigMessage.Loaded({
            plugins: [{ id: 'x', description: '', settings: [theme] }],
            settings: [setting({ key: 'web.theme', value: { mode: 'light', name: 'default' } })],
            themes: ThemeCards.of([]),
          }),
        )
        .expect(search)
        .toBeAbsent()
        .expect(cards)
        .toHaveCount(3)
    }),
  )

  // Blind council 2026-12-06 (themes-v2 T13): a picked theme whose plugin is off painted the default with no word.
  it.effect('scene: a picked theme no plugin draws says so under Appearance, with Enable when the Themes plugin is off', () =>
    Effect.gen(function* () {
      const theme = info({ key: 'web.theme', jsonSchema: jsonOf(WebTheme) })
      const switchInfo = info({ key: 'themes.enabled', plugin: 'themes', jsonSchema: jsonOf(Schema.Boolean) })
      const notice = Locator.attr('id', 'config-theme-missing')
      const off = yield* HtmlScene.make(ConfigNoDeps, every)
      off
        .resolve(
          LoadConfig,
          ConfigMessage.Loaded({
            plugins: [{ id: 'x', description: '', settings: [theme, switchInfo] }],
            settings: [
              setting({ key: 'web.theme', value: { mode: 'dark', name: 'dracula' } }),
              setting({ key: 'themes.enabled', plugin: 'themes', value: false }),
            ],
            themes: ThemeCards.of([]),
          }),
        )
        .expect(notice)
        .toHaveText(/dracula needs the Themes plugin, which is off: the default theme paints instead\./u)
        .click(Locator.attr('id', 'config-enable-theme-plugin'))
        .expectExact(SetConfigValue.make({ scope: null, key: 'themes.enabled', value: true }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'themes.enabled', message: 'scene' }))
      const gone = yield* HtmlScene.make(ConfigNoDeps, every)
      gone
        .resolve(LoadConfig, loaded({ infos: [theme], values: [setting({ key: 'web.theme', value: { mode: 'dark', name: 'dracula' } })] }))
        .expect(notice)
        .toHaveText('No plugin draws dracula any more: the default theme paints instead. Pick another theme below.')
        .expect(Locator.attr('id', 'config-enable-theme-plugin'))
        .toBeAbsent()
      const fine = yield* HtmlScene.make(ConfigNoDeps, every)
      fine
        .resolve(
          LoadConfig,
          ConfigMessage.Loaded({
            plugins: [{ id: 'x', description: '', settings: [theme] }],
            settings: [setting({ key: 'web.theme', value: { mode: 'dark', name: 'warm' } })],
            themes: ThemeCards.of([]),
          }),
        )
        .expect(notice)
        .toBeAbsent()
    }),
  )

  it.effect('scene: choices too long to sit in one row open a select instead of wrapping (r14-img5)', () =>
    Effect.gen(function* () {
      const prefs = info({
        key: 'x.surface',
        jsonSchema: jsonOf(Schema.Struct({ mode: Schema.optionalKey(Schema.Literals(['auto', 'flat', 'progressive'])) })),
      })
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [prefs], values: [setting({ key: 'x.surface', value: {} })] })).click(Locator.attr('id', 'config-group-x'))
      const select = selectProps(s.get(row('x.surface')), fieldId('x.surface', ['mode']))
      assert.deepStrictEqual(
        select?.options.map(option => option.label),
        ['Default', 'Auto', 'Flat', 'Progressive'],
      )
      assert.strictEqual(select?.value, '')
    }),
  )

  it.effect('scene: an unset choice with no default reads Default, never an empty select (r14-img5)', () =>
    Effect.gen(function* () {
      const level = info({ key: 'x.level', hasDefault: false, jsonSchema: jsonOf(Schema.Literals(['one', 'two', 'three', 'four', 'five'])) })
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [level], values: [setting({ key: 'x.level', value: null, hasDefault: false })] })).click(
        Locator.attr('id', 'config-group-x'),
      )
      const select = selectProps(s.get(row('x.level')), fieldId('x.level'))
      const shown = select?.options.find(option => option.value === select.value)
      assert.strictEqual(shown?.label, 'Default')
      assert.deepStrictEqual(
        select?.options.map(option => option.label),
        ['Default', 'One', 'Two', 'Three', 'Four', 'Five'],
      )
      // A whole setting's Default is its Reset.
      s.childEmit(SelectField, fieldId('x.level'), SelectFieldEvents.Changed({ value: 'two' }))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.level', value: 'two' }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.level', message: 'scene' }))
        .childEmit(SelectField, fieldId('x.level'), SelectFieldEvents.Changed({ value: '' }))
        .expectExact(UnsetConfigValue.make({ scope: null, key: 'x.level' }))
        .resolve(UnsetConfigValue, ConfigMessage.Refused({ key: 'x.level', message: 'scene' }))
    }),
  )

  it.effect('scene: a group’s fields are named for a person, their keys in the tooltip (r14-img5)', () =>
    Effect.gen(function* () {
      const surface = info({
        key: 'x.surface',
        jsonSchema: jsonOf(
          Schema.Struct({
            maxTools: Schema.optionalKey(Schema.Int),
            flatClients: Schema.optionalKey(Schema.Array(Schema.String).annotate({ title: 'Always flat for' })),
          }),
        ),
      })
      const name = (field: string) => Locator.attr('for', fieldId('x.surface', [field]))
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [surface], values: [setting({ key: 'x.surface', value: {} })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .expect(name('maxTools'))
        .toHaveText('Max tools')
        .expect(name('maxTools'))
        .toHaveAttribute('data-tip', 'maxTools')
        .expect(name('flatClients'))
        .toHaveText('Always flat for')
    }),
  )

  it.effect('scene: an unset nested number shows its default and its unit, never an empty box (r18-img2)', () =>
    Effect.gen(function* () {
      const allowed = info({
        key: 'x.allowed',
        jsonSchema: Schema.decodeUnknownSync(Schema.Json)(
          JSON.parse(
            JSON.stringify(
              Schema.toJsonSchemaDocument(
                Schema.Struct({
                  samplePercent: Schema.optionalKey(
                    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })).annotate({ description: 'Kept.', default: 100, 'x-unit': '%' }),
                  ),
                }),
                { includeAnnotationKey: key => key === 'x-unit' },
              ).schema,
            ),
          ),
        ),
      })
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [allowed], values: [setting({ key: 'x.allowed', value: {} })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .expect(Locator.attr('id', fieldId('x.allowed', ['samplePercent'])))
        .toHaveAttribute('placeholder', '100')
        .expect(Locator.attr('data-setting-unit', 'x.allowed'))
        .toHaveText('%')
        .expect(Locator.attr('data-setting-bounds', 'x.allowed'))
        .toHaveText('0–100')
    }),
  )

  it.effect('scene: a description draws its `code` as code, never as backticks (r14-img5)', () =>
    Effect.gen(function* () {
      const writes = info({
        key: 'x.writes',
        description: 'Writes: `ask` (default) asks; `guards` does not.',
        jsonSchema: jsonOf(Schema.Struct({ http: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Serves `/mcp`.' })) })),
      })
      const described = (key: string) => Locator.attr('data-setting-description', key)
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [writes], values: [setting({ key: 'x.writes', value: {} })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .expect(described('x.writes'))
        .toHaveText('Writes: ask (default) asks; guards does not.')
        .expect(Locator.inside(described('x.writes'), Locator.tag('code')))
        .toHaveCount(2)
        .expect(described('x.writes/http'))
        .toHaveText('Serves /mcp.')
        .expect(Locator.inside(described('x.writes/http'), Locator.tag('code')))
        .toHaveText('/mcp')
    }),
  )

  it.effect('scene: a list of words is a token list: Enter adds one, × removes it (r14-img5)', () =>
    Effect.gen(function* () {
      const clients = info({ key: 'x.clients', jsonSchema: jsonOf(Schema.Array(Schema.String)) })
      const entry = Locator.attr('id', fieldId('x.clients', ['$new']))
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.resolve(LoadConfig, loaded({ infos: [clients], values: [setting({ key: 'x.clients', value: ['claude-code'] })] }))
        .click(Locator.attr('id', 'config-group-x'))
        .expect(Locator.attr('data-setting-token', 'claude-code'))
        .toHaveText('claude-code×')
        // No empty row to fill in: the entry field is where a new word goes.
        .expect(Locator.inside(row('x.clients'), HtmlLocator.role('button', { name: 'Add' })))
        .toBeAbsent()
        .type(entry, ' notrecode ')
        .change(entry, ' notrecode ')
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.clients', value: ['claude-code', 'notrecode'] }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.clients', message: 'scene' }))
        .click(HtmlLocator.role('button', { name: 'Remove claude-code' }))
        .expectExact(SetConfigValue.make({ scope: null, key: 'x.clients', value: ['notrecode'] }))
        .resolve(SetConfigValue, ConfigMessage.Refused({ key: 'x.clients', message: 'scene' }))
    }),
  )

  describe('a field of a format a plugin draws (SettingControl)', () => {
    const apiKey = info({ key: 'x.apiKey', jsonSchema: jsonOf(Schema.optional(SecretReference)), hasDefault: false })
    const apiKeyValue = setting({ key: 'x.apiKey', value: 'secret:BRAVE', modified: true, source: 'installation' })
    const registry = (items: ReadonlyArray<{ readonly id: string }>) =>
      pageSlots.provide({
        ordered: slot => (slot === settingControls.slot('secret-ref') ? items : []),
        load: () => Promise.resolve(undefined),
        version: () => items.length,
        subscribe: () => () => undefined,
      })

    it.effect('scene: draws the contributed control in place of the secret: field', () =>
      Effect.gen(function* () {
        registry([{ id: 'secrets.reference' }])
        const s = yield* HtmlScene.make(ConfigNoDeps, every)
        s.resolve(LoadConfig, loaded({ infos: [apiKey], values: [apiKeyValue] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-control', 'x.apiKey'))
          .toExist()
          .expect(Locator.attr('data-slot-item', 'secrets.reference'))
          .toExist()
          .expect(Locator.attr('id', 'setting-x-apiKey'))
          .toBeAbsent()
      }).pipe(Effect.ensuring(Effect.sync(() => registry([])))),
    )

    it.effect('scene: with no plugin drawing the format, the field is text behind a secret: prefix', () =>
      Effect.gen(function* () {
        registry([])
        const s = yield* HtmlScene.make(ConfigNoDeps, every)
        s.resolve(LoadConfig, loaded({ infos: [apiKey], values: [apiKeyValue] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-control', 'x.apiKey'))
          .toBeAbsent()
          .expect(Locator.attr('id', 'setting-x-apiKey'))
          .toHaveValue('BRAVE')
      }),
    )
  })

  describe('a setting that names a kind of value (x-kind)', () => {
    /** A text setting whose Schema declares what it holds, as a plugin's annotates it (`settingKindKey`): any word now. */
    const named = (kind: string, fallback?: string) => {
      const annotations = fallback === undefined ? { [settingKindKey]: kind } : { [settingKindKey]: kind, [settingFallbackKey]: fallback }
      return info({
        key: `x.${kind}`,
        // The registry keeps the `x-` keys (`settingUnitKey`, `settingSourceKey`, `settingKindKey`, `settingFallbackKey`) of
        // the JSON Schema it sends.
        jsonSchema: Schema.decodeUnknownSync(Schema.Json)(
          JSON.parse(
            JSON.stringify(
              Schema.toJsonSchemaDocument(Schema.optionalKey(Schema.String.annotate(annotations)), {
                includeAnnotationKey: key => key === settingKindKey || key === settingFallbackKey,
              }).schema,
            ),
          ),
        ),
        hasDefault: false,
      })
    }

    /** A list setting whose item declares what it holds, as `web.quickActions` annotates its items (`x-kind: 'command'`). */
    const namedList = (kind: string) =>
      info({
        key: `x.${kind}List`,
        jsonSchema: Schema.decodeUnknownSync(Schema.Json)(
          JSON.parse(
            JSON.stringify(
              Schema.toJsonSchemaDocument(Schema.Array(Schema.String.annotate({ [settingKindKey]: kind })), {
                includeAnnotationKey: key => key === settingKindKey,
              }).schema,
            ),
          ),
        ),
        hasDefault: false,
      })

    /** A control a test plugin contributes: a marker, so the form's draw decision reads in the DOM. */
    const fixtureControl = (id: string): Body<ShellBodyRequirements> => ({
      component: Html.component({ name: `FixtureControl:${id}`, model: Schema.Null, message: UiSchema.TaggedEnum({}) }).make({
        init: () => null,
        update: {},
        view: h => h.span.attr('data-fixture-control', id),
      }),
      events: IslandEvents,
    })

    /** A test plugin's `SettingControl` entries, registered as the page registers a plugin's UI (`ui.contributions`). */
    const contribute = (registry: ShellRegistry, entries: ReadonlyArray<UiContribution>) =>
      PluginUi.registerContributions({
        registry,
        entries,
        island: entry => Promise.resolve(fixtureControl(entry.id)),
        invoke: () => Effect.die('unused'),
      })

    const emptySlotSource = { ordered: () => [], load: () => Promise.resolve(undefined), version: () => 0, subscribe: () => () => undefined }

    /** What the page serves: `null` leaves every operation unknown, so no control that reads one draws. */
    const serve = (registry: ShellRegistry, operations: ReadonlyArray<string> | null) => {
      pageOperations.provide(operations === null ? null : new Set(operations))
      pageSlots.provide(pageSlotSource(registry))
    }

    /** The shell's own pickers over a fresh registry, as the page registers them at boot; `reset` puts the page back. */
    const shellRegistry = (operations: ReadonlyArray<string> | null = ['models.list', 'accounts.list', 'secrets.list']) => {
      const registry = createRegistry<ShellBodyRequirements>()
      const unregister = registerSettingPickers(registry)
      const unregisterQuickActions = registerQuickActionsControl(registry)
      serve(registry, operations)
      const reset = () => {
        unregister()
        unregisterQuickActions()
        pageOperations.provide(null)
        pageSlots.provide(emptySlotSource)
      }
      return { registry, reset }
    }

    const model = setting({ key: 'x.model', value: 'deepseek/deepseek-chat', modified: true, source: 'installation' })

    it.effect('scene: a model field draws the shell picker, the default contribution for that kind', () => {
      const { reset } = shellRegistry()
      return Effect.gen(function* () {
        const s = yield* HtmlScene.make(ConfigNoDeps, every)
        s.resolve(LoadConfig, loaded({ infos: [named('model')], values: [model] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-control', 'x.model'))
          .toExist()
          .expect(Locator.attr('data-setting-kind', 'model'))
          .toHaveCount(1)
          .expect(Locator.attr('data-slot-item', settingControls.pickerId('model')))
          .toExist()
          // The picker, not a text box: an id is chosen, never typed.
          .expect(Locator.attr('id', 'setting-x-model'))
          .toBeAbsent()
      }).pipe(Effect.ensuring(Effect.sync(reset)))
    })

    it.effect('scene: a list whose item names a kind draws that kind’s control for the whole list', () => {
      const { reset } = shellRegistry()
      return Effect.gen(function* () {
        const s = yield* HtmlScene.make(ConfigNoDeps, every)
        s.resolve(LoadConfig, loaded({ infos: [namedList('command')], values: [setting({ key: 'x.commandList', value: ['new-thread'] })] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-kind', 'command'))
          .toHaveCount(1)
          .expect(Locator.attr('data-slot-item', settingControls.pickerId('command')))
          .toExist()
          .expect(Locator.attr('id', 'setting-x-commandList'))
          .toBeAbsent()
      }).pipe(Effect.ensuring(Effect.sync(reset)))
    })

    it.effect('scene: an account field draws the shell picker too', () => {
      const { reset } = shellRegistry()
      return Effect.gen(function* () {
        const s = yield* HtmlScene.make(ConfigNoDeps, every)
        s.resolve(LoadConfig, loaded({ infos: [named('account')], values: [setting({ key: 'x.account', value: null })] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-slot-item', settingControls.pickerId('account')))
          .toExist()
          .expect(Locator.attr('id', 'setting-x-account'))
          .toBeAbsent()
      }).pipe(Effect.ensuring(Effect.sync(reset)))
    })

    it.effect('scene: a test plugin’s control for model replaces the shell picker, and the default comes back with it off', () => {
      const { registry, reset } = shellRegistry()
      const dispose = contribute(registry, [
        {
          _tag: 'SettingControl',
          plugin: 'fixture',
          id: 'fixture.model-control',
          kind: 'model',
          replace: settingControls.pickerId('model'),
          source: { _tag: 'Island', module: 'fixture' },
        },
      ])
      return Effect.gen(function* () {
        const replaced = yield* HtmlScene.make(ConfigNoDeps, every)
        replaced
          .resolve(LoadConfig, loaded({ infos: [named('model')], values: [model] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-slot-item', 'fixture.model-control'))
          .toExist()
          .expect(Locator.attr('data-slot-item', settingControls.pickerId('model')))
          .toBeAbsent()
        dispose()
        const back = yield* HtmlScene.make(ConfigNoDeps, every)
        back
          .resolve(LoadConfig, loaded({ infos: [named('model')], values: [model] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-slot-item', settingControls.pickerId('model')))
          .toExist()
          .expect(Locator.attr('data-slot-item', 'fixture.model-control'))
          .toBeAbsent()
      }).pipe(Effect.ensuring(Effect.sync(reset)))
    })

    it.effect('scene: a plugin invents a kind and its control draws it, and a kind nobody draws is a text box', () => {
      const { registry, reset } = shellRegistry()
      const dispose = contribute(registry, [
        {
          _tag: 'SettingControl',
          plugin: 'fixture',
          id: 'fixture.theme-control',
          kind: 'theme',
          source: { _tag: 'Island', module: 'fixture' },
        },
      ])
      return Effect.gen(function* () {
        const own = yield* HtmlScene.make(ConfigNoDeps, every)
        own
          .resolve(LoadConfig, loaded({ infos: [named('theme')], values: [setting({ key: 'x.theme', value: 'midnight' })] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-kind', 'theme'))
          .toHaveCount(1)
          .expect(Locator.attr('data-slot-item', 'fixture.theme-control'))
          .toExist()
        dispose()
        const plain = yield* HtmlScene.make(ConfigNoDeps, every)
        plain
          .resolve(LoadConfig, loaded({ infos: [named('theme')], values: [setting({ key: 'x.theme', value: 'midnight' })] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-control', 'x.theme'))
          .toBeAbsent()
          // An undeclared kind falls back to the generic control for the field's shape.
          .expect(Locator.attr('id', 'setting-x-theme'))
          .toHaveValue('midnight')
      }).pipe(Effect.ensuring(Effect.sync(reset)))
    })

    it.effect('scene: a kind whose source plugin is off draws the fallback it declares, and a field’s own fallback wins', () => {
      // Nothing is served: the color picker's list is gone (`colors.list`), so the field draws the control its kind declares
      // as its fallback — a field's own `x-fallback` first, then the kind's.
      const { registry, reset } = shellRegistry([])
      const disposers = contribute(registry, [
        {
          _tag: 'SettingControl',
          plugin: 'fixture',
          id: 'fixture.color-picker',
          kind: 'color',
          requires: ['colors.list'],
          fallback: 'color-text',
          source: { _tag: 'Island', module: 'fixture' },
        },
        {
          _tag: 'SettingControl',
          plugin: 'fixture',
          id: 'fixture.color-text',
          kind: 'color-text',
          source: { _tag: 'Island', module: 'fixture' },
        },
        {
          _tag: 'SettingControl',
          plugin: 'fixture',
          id: 'fixture.color-hex',
          kind: 'color-hex',
          source: { _tag: 'Island', module: 'fixture' },
        },
      ])
      return Effect.gen(function* () {
        const declared = yield* HtmlScene.make(ConfigNoDeps, every)
        declared
          .resolve(LoadConfig, loaded({ infos: [named('color')], values: [setting({ key: 'x.color', value: '#0af' })] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-kind', 'color-text'))
          .toHaveCount(1)
          .expect(Locator.attr('data-slot-item', 'fixture.color-text'))
          .toExist()
        const overridden = yield* HtmlScene.make(ConfigNoDeps, every)
        overridden
          .resolve(LoadConfig, loaded({ infos: [named('color', 'color-hex')], values: [setting({ key: 'x.color', value: '#0af' })] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-kind', 'color-hex'))
          .toHaveCount(1)
          .expect(Locator.attr('data-slot-item', 'fixture.color-hex'))
          .toExist()
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            disposers()
            reset()
          }),
        ),
      )
    })

    it.effect('scene: with the models plugin off, a model field is a plain text box, never an empty picker', () => {
      // `models.list` is not served (the models plugin is off): the picker's contribution cannot draw, so the field falls
      // back to the control for its shape (golden rule 1).
      const { reset } = shellRegistry(['accounts.list', 'secrets.list'])
      return Effect.gen(function* () {
        const s = yield* HtmlScene.make(ConfigNoDeps, every)
        s.resolve(LoadConfig, loaded({ infos: [named('model')], values: [model] }))
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-control', 'x.model'))
          .toBeAbsent()
          .expect(Locator.attr('data-slot-item', settingControls.pickerId('model')))
          .toBeAbsent()
          .expect(Locator.attr('id', 'setting-x-model'))
          .toHaveValue('deepseek/deepseek-chat')
      }).pipe(Effect.ensuring(Effect.sync(reset)))
    })

    it.effect('scene: a secret field with the secrets plugin off is the box behind its secret: prefix', () => {
      const { reset } = shellRegistry([])
      return Effect.gen(function* () {
        const s = yield* HtmlScene.make(ConfigNoDeps, every)
        s.resolve(
          LoadConfig,
          loaded({ infos: [named('secret')], values: [setting({ key: 'x.secret', value: 'secret:BRAVE', modified: true, source: 'installation' })] }),
        )
          .click(Locator.attr('id', 'config-group-x'))
          .expect(Locator.attr('data-setting-control', 'x.secret'))
          .toBeAbsent()
          .expect(Locator.attr('id', 'setting-x-secret'))
          .toHaveValue('secret:BRAVE')
      }).pipe(Effect.ensuring(Effect.sync(reset)))
    })
  })

  it.effect('scene: Saving to names where a change goes before it is made, the pick reaches config.set, and a masked row names the winning layer', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      const masked = setting({
        key: 'runs.pollIntervalMillis',
        value: 500,
        modified: true,
        source: 'profile',
        note: 'Saved to the installation, but the mine profile sets it to 500, which wins: write it there instead.',
      })
      s.resolve(
        LoadConfig,
        ConfigMessage.Loaded({
          plugins: [{ id: 'x', description: '', settings: [poll] }],
          settings: [masked],
          themes: [],
          profile: { name: 'mine', own: true },
        }),
      )
      s.expect(Locator.attr('data-save-to', 'auto'))
        .toHaveText('mine profile')
        .expect(Locator.attr('data-save-to', 'auto'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-save-to', 'installation'))
        .toHaveText('This machine')
      s.expect(Locator.attr('id', 'config-save-to-label'))
        .toHaveText('Saving to')
        .click(Locator.attr('id', 'config-group-x'))
        .expect(Locator.attr('data-setting-source', 'runs.pollIntervalMillis'))
        .toHaveText('Set in profile · default null')
        .expect(Locator.attr('data-setting-note', 'runs.pollIntervalMillis'))
        .toHaveText(masked.note ?? '')
      const story = yield* Story.make(ConfigNoDeps, every)
      story
        .resolve(
          LoadConfig,
          ConfigMessage.Loaded({
            plugins: [{ id: 'x', description: '', settings: [poll] }],
            settings: [masked],
            themes: [],
            profile: { name: 'mine', own: true },
          }),
        )
        .send(ConfigMessage.ChoseTarget({ target: 'installation' }))
        .send(ConfigMessage.SetAt({ key: 'runs.pollIntervalMillis', path: [], value: 250 }))
        .expectExact(SetConfigValue.make({ key: 'runs.pollIntervalMillis', value: 250, scope: 'installation' }))
        .resolve(SetConfigValue, ConfigMessage.Saved({ key: 'runs.pollIntervalMillis', notice: 'Saved runs.pollIntervalMillis.' }))
        .resolve(LoadConfig, loaded({ infos: [poll], values: [masked] }))
      const builtin = yield* HtmlScene.make(ConfigNoDeps, every)
      builtin.resolve(LoadConfig, ConfigMessage.Loaded({ plugins: [], settings: [], themes: [], profile: { name: 'minimal', own: false } }))
      builtin
        .expect(Locator.attr('data-save-to', 'auto'))
        .toHaveText('This machine')
        .expect(Locator.attr('data-save-to', 'installation'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'config-new-profile'))
        .toHaveText('New profile')
      const created = yield* Story.make(ConfigNoDeps, every)
      created
        .resolve(LoadConfig, ConfigMessage.Loaded({ plugins: [], settings: [], themes: [], profile: { name: 'minimal', own: false } }))
        .send(ConfigMessage.ProfileDrafted({ name: 'work' }))
        .send(ConfigMessage.CreateProfileAsked())
        .expectExact(CreateProfile.make({ name: 'work', from: { name: 'minimal', own: false } }))
        .resolve(CreateProfile, ConfigMessage.ProfileCreated({ error: '' }))
        .resolve(LoadConfig, ConfigMessage.Loaded({ plugins: [], settings: [], themes: [], profile: { name: 'work', own: true } }))
      assert.deepInclude(created.model, { profileDraft: null, saveTo: 'auto', profile: { name: 'work', own: true } })
    }),
  )
})
