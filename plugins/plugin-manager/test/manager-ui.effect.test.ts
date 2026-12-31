import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { type PluginDetail, PluginOperationFailed, type PluginSummary } from '../src/contracts.ts'
import {
  AskDisable,
  AskRemovePlugin,
  EnablePlugins,
  failureText,
  InstallPlugin,
  LoadImpact,
  LoadPluginDetail,
  LoadPlugins,
  managerUrl,
  PluginManagerMessage,
  PluginManagerNoDeps,
  RemovePlugin,
  SetPluginEnabled,
} from '../src/ui/manager.ts'
import { pluginsSettingsSection } from '../src/ui-metadata.ts'

/**
 * Settings › Plugins, the section plugin-manager contributes (`ui/manager.ts`): the list with its switches, filters and
 * tags, the info sheet, install, and the requests a link carries. Its URL state is `managerUrl` (`p.plugin-manager.*`):
 * a scene resolves the read and each write instead of touching the address bar.
 */

/** The JSON Schema `plugin-manager.info` sends for a plugin's config (its Effect Schema, as JSON Schema). */
const jsonOf = (schema: Schema.Top): Schema.Json =>
  Schema.decodeUnknownSync(Schema.Json)(JSON.parse(JSON.stringify(Schema.toJsonSchemaDocument(schema).schema)))

const greeterSchema = jsonOf(
  Schema.Struct({
    greeting: Schema.optionalKey(Schema.String),
    loud: Schema.optionalKey(Schema.Boolean),
    times: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
    mode: Schema.optionalKey(Schema.Literals(['short', 'long'])),
    accounts: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
  }),
)

const summary = (fields: Partial<PluginSummary> & { readonly id: string }): PluginSummary => ({
  name: fields.id,
  description: '',
  kind: 'builtin',
  status: 'enabled',
  version: '1.0.0',
  source: 'builtin',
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
  ...fields,
})

const detail = (configSchema: Schema.Json, config: Schema.Json | null): PluginDetail => ({
  ...summary({ id: 'greeter', name: 'Greeter', kind: 'installed', description: 'Greets people.' }),
  config,
  configSchema,
  settings: { installation: { enabled: null, config: null }, project: null },
  requires: [],
  lock: null,
  steps: [],
  gallery: [],
  pitch: null,
  useCases: [],
})

const loaded = (plugins: ReadonlyArray<PluginSummary>) => PluginManagerMessage.Loaded({ plugins })

const openedRow = HtmlLocator.role('button', { name: 'Greeter details' })

/** The section as a link opens it: the URL read resolved with what the link carries, every other field its default. */
const opened = (url: Partial<typeof managerUrl.defaults> = {}) =>
  Effect.map(HtmlScene.make(PluginManagerNoDeps, {}), s => s.resolve(managerUrl.reading, { ...managerUrl.defaults, ...url }))

describe('Settings › Plugins on Effect UI', () => {
  it('is a Settings section of plugin-manager, drawn by its own island', () => {
    assert.strictEqual(pluginsSettingsSection.plugin, 'plugin-manager')
    assert.strictEqual(pluginsSettingsSection.group, 'harness')
    assert.deepStrictEqual(pluginsSettingsSection.source, { _tag: 'Island', module: '@notrecode/plugin-manager/ui/manager' })
  })

  it.effect('scene: Saving to names the own profile, a switch goes there, and This machine writes the installation', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, PluginManagerMessage.Loaded({ plugins: [summary({ id: 'tracing', status: 'disabled' })], profile: { name: 'mine', own: true } }))
        .expect(Locator.attr('data-save-to', 'auto'))
        .toHaveText('mine profile')
        .click(Locator.attr('id', 'plugin-toggle-tracing'))
        .expectExact(SetPluginEnabled.make({ id: 'tracing', enabled: true, open: '', withDependents: false, scope: 'profile' }))
        .resolve(SetPluginEnabled, PluginManagerMessage.Changed({ notice: 'Enabled tracing', open: '' }))
        .resolve(LoadPlugins, loaded([summary({ id: 'tracing' })]))
        .click(Locator.attr('data-save-to', 'installation'))
        .click(Locator.attr('id', 'plugin-toggle-tracing'))
        .expectExact(LoadImpact.make({ id: 'tracing' }))
        .resolve(LoadImpact, PluginManagerMessage.ReceivedImpact({ impact: { id: 'tracing', core: false, turnsOff: [], degrades: [], ui: [] } }))
        .expectExact(SetPluginEnabled.make({ id: 'tracing', enabled: false, open: '', withDependents: false, scope: null }))
        .resolve(SetPluginEnabled, PluginManagerMessage.Changed({ notice: 'Disabled tracing', open: '' }))
        .resolve(LoadPlugins, loaded([summary({ id: 'tracing', status: 'disabled' })]))
      const builtin = yield* opened()
      builtin
        .resolve(LoadPlugins, PluginManagerMessage.Loaded({ plugins: [], profile: { name: 'minimal', own: false } }))
        .expect(Locator.attr('id', 'plugin-new-profile'))
        .toHaveText('New profile')
    }),
  )

  it.effect('scene: the list counts what is on, and a switch asks for that plugin to be disabled', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([summary({ id: 'inbox' }), summary({ id: 'tracing', status: 'disabled' })]))
        .expect(Locator.attr('id', 'plugin-count'))
        .toHaveText('1 of 2 on')
        .expect(Locator.attr('data-plugin', 'inbox'))
        .toHaveAttribute('data-status', 'enabled')
        .click(Locator.attr('id', 'plugin-toggle-inbox'))
        .expectExact(LoadImpact.make({ id: 'inbox' }))
        .resolve(LoadImpact, PluginManagerMessage.ReceivedImpact({ impact: { id: 'inbox', core: false, turnsOff: [], degrades: [], ui: [] } }))
        .expectExact(SetPluginEnabled.make({ id: 'inbox', enabled: false, open: '', withDependents: false, scope: null }))
        .resolve(SetPluginEnabled, PluginManagerMessage.Changed({ notice: 'Disabled inbox', open: '' }))
        .resolve(LoadPlugins, loaded([summary({ id: 'inbox', status: 'disabled' }), summary({ id: 'tracing', status: 'disabled' })]))
        .expect(Locator.attr('data-plugin', 'inbox'))
        .toHaveAttribute('data-status', 'disabled')
    }),
  )

  /** Owner r26 #6: the page cannot turn off the plugin serving it; the switch says where to do it instead. */
  it.effect('scene: a plugin that serves this page has a read-only switch naming the command that turns it off', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([summary({ id: 'web-app', name: 'Web app', hosts: ['web'] }), summary({ id: 'inbox' })]))
        .expect(Locator.attr('id', 'plugin-toggle-web-app'))
        .toBeDisabled()
        .expect(Locator.attr('id', 'plugin-toggle-web-app'))
        .toHaveAttribute('data-tip', 'Web app serves this page: disable it from a terminal with notre plugins disable web-app')
        .expect(Locator.attr('id', 'plugin-toggle-inbox'))
        .toBeDisabled(false)
    }),
  )

  /** Owner r26 #1: a tag chip filters the list and lands in the URL; pressing it again shows every plugin. */
  it.effect('scene: a tag chip filters the list by tag and keeps it in the URL', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([summary({ id: 'inbox', tags: ['collaboration'] }), summary({ id: 'tracing', tags: ['observability'] })]))
        .expect(Locator.attr('id', 'plugin-tag-observability'))
        .toHaveText('Observability1')
        .click(Locator.attr('id', 'plugin-tag-observability'))
        .expectHas(managerUrl.save({ tag: 'observability' }))
        .resolve(managerUrl.writing, undefined)
        .expect(Locator.attr('id', 'plugin-tag-observability'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-plugin', 'inbox'))
        .toBeAbsent()
        .expect(Locator.attr('data-plugin', 'tracing'))
        .toExist()
        .click(Locator.attr('id', 'plugin-tag-observability'))
        .expectHas(managerUrl.save({ tag: 'all' }))
        .resolve(managerUrl.writing, undefined)
        .expect(Locator.attr('data-plugin', 'inbox'))
        .toExist()
    }),
  )

  it.effect('scene: install lists the permissions the plugin asks for, and only then sends the install with its grant', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([]))
        .click(Locator.attr('id', 'plugin-install-open'))
        .expect(Locator.attr('id', 'plugin-install-source'))
        .toExist()
        .type(Locator.attr('id', 'plugin-install-source'), '/tmp/vault')
        .click(Locator.attr('id', 'plugin-install-submit'))
        .expectExact(InstallPlugin.make({ source: '/tmp/vault', path: '', grant: [] }))
        .resolve(InstallPlugin, PluginManagerMessage.AskedGrant({ missing: ['secret:TOKEN'] }))
        .expect(Locator.attr('data-permission', 'secret:TOKEN'))
        .toHaveText('secret:TOKEN')
        .click(Locator.attr('id', 'plugin-install-grant'))
        .expectExact(InstallPlugin.make({ source: '/tmp/vault', path: '', grant: ['secret:TOKEN'] }))
        .resolve(InstallPlugin, PluginManagerMessage.Failed({ message: 'scene' }))
    }),
  )

  it.effect('scene: Cancel closes the install form and runs nothing', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([]))
        .click(Locator.attr('id', 'plugin-install-open'))
        .expect(Locator.attr('id', 'plugin-install-source'))
        .toExist()
        .click(Locator.attr('id', 'plugin-install-cancel'))
        .expectNone()
        .expect(Locator.attr('id', 'plugin-install-source'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an install that finishes closes the form and reads the list again', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([]))
        .click(Locator.attr('id', 'plugin-install-open'))
        .type(Locator.attr('id', 'plugin-install-source'), '/tmp/vault')
        .click(Locator.attr('id', 'plugin-install-submit'))
        .expectExact(InstallPlugin.make({ source: '/tmp/vault', path: '', grant: [] }))
        .resolve(InstallPlugin, PluginManagerMessage.Changed({ notice: 'Installed vault 1.0.0', open: '' }))
        .resolve(LoadPlugins, loaded([]))
        .expect(Locator.attr('id', 'plugin-install-source'))
        .toBeAbsent()
    }),
  )

  /** `page.plugins.disable` links here with `disable=<id>`: the same impact read, dialog and Undo as the plugin's switch. */
  it.effect('scene: a link asking to turn a plugin off reads its impact first and takes the request out of the URL', () =>
    Effect.gen(function* () {
      const s = yield* opened({ disable: 'inbox' })
      s.expectHas(managerUrl.save({ disable: '' }))
        .expectHas(LoadImpact.make({ id: 'inbox' }))
        .resolve(managerUrl.writing, undefined)
        .resolve(LoadPlugins, loaded([summary({ id: 'inbox' })]))
        .resolve(LoadImpact, PluginManagerMessage.ReceivedImpact({ impact: { id: 'inbox', core: false, turnsOff: [], degrades: [], ui: [] } }))
        .expectExact(SetPluginEnabled.make({ id: 'inbox', enabled: false, open: '', withDependents: false, scope: null }))
        .resolve(SetPluginEnabled, PluginManagerMessage.Changed({ notice: 'Disabled inbox', open: '' }))
        .resolve(LoadPlugins, loaded([summary({ id: 'inbox', status: 'disabled' })]))
        .expect(Locator.attr('data-plugin', 'inbox'))
        .toHaveAttribute('data-status', 'disabled')
    }),
  )

  it.effect('scene: an installed plugin removes only on a yes in the page dialog', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([detail(greeterSchema, null)]))
        .click(openedRow)
        .expectHas(LoadPluginDetail.make({ id: 'greeter' }))
        .resolve(managerUrl.writing, undefined)
        .resolve(LoadPluginDetail, PluginManagerMessage.ReceivedDetail({ detail: detail(greeterSchema, null) }))
        .click(Locator.attr('id', 'plugin-remove'))
        .expectExact(AskRemovePlugin.make({ id: 'greeter' }))
        .resolve(AskRemovePlugin, PluginManagerMessage.DeclinedConfirm())
        .expectNone()
        .click(Locator.attr('id', 'plugin-remove'))
        .resolve(AskRemovePlugin, PluginManagerMessage.Remove())
        .expectExact(RemovePlugin.make({ id: 'greeter' }))
        .resolve(RemovePlugin, PluginManagerMessage.Changed({ notice: 'Removed greeter', open: '' }))
        .resolve(LoadPlugins, loaded([]))
    }),
  )

  it.effect('scene: Packs opens the Packs panel, where packs are installed, updated and removed', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([]))
        .click(Locator.attr('id', 'plugin-packs-open'))
        .emitted(IslandEvents.OpenPanel({ kind: 'packs', params: {} }))
    }),
  )

  it.effect('scene: a failed read shows why as an alert', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, PluginManagerMessage.Failed({ message: 'Disconnected: retry' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Disconnected: retry')
    }),
  )

  /**
   * QA K21, finding 1: an install from a mistyped directory answered nothing beside the form; the sentence landed at
   * the end of the section, below 89 plugin rows, where the person who just pressed Install is not looking. The form is
   * the action, so the alert belongs in it.
   */
  it.effect('scene: a failed install shows why inside the form it was submitted from', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([]))
        .click(Locator.attr('id', 'plugin-install-open'))
        .type(Locator.attr('id', 'plugin-install-source'), 'nowhere/at/all')
        .click(Locator.attr('id', 'plugin-install-submit'))
        .expectExact(InstallPlugin.make({ source: 'nowhere/at/all', path: '', grant: [] }))
        .resolve(InstallPlugin, PluginManagerMessage.Failed({ message: 'nowhere/at/all is neither a directory — Pass a local directory' }))
        .expect(Locator.inside(Locator.attr('id', 'plugin-install'), HtmlLocator.role('alert')))
        .toHaveText('nowhere/at/all is neither a directory — Pass a local directory')
    }),
  )

  /** QA K21, finding 1: the sentence a person reads, not the error's internal tag. */
  it('a failed call reads as its sentence and hint, without the error tag', () => {
    assert.strictEqual(
      failureText(new PluginOperationFailed({ message: 'nowhere/at/all is neither a directory', hint: 'Pass a local directory.' })),
      'nowhere/at/all is neither a directory — Pass a local directory.',
    )
    assert.strictEqual(failureText(new Error('boom')), 'Request failed; retry, or reload the page.', 'an unknown shape keeps the page sentence')
  })

  /** Owner r26 #4 (golden rule 15): the sheet draws Settings' own form for the plugin, applied as it changes; no second form, no Save. */
  it.effect('scene: a configurable plugin’s sheet draws Settings’ own form for it, with no Save button', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([detail(greeterSchema, null)]))
        .click(openedRow)
        .resolve(managerUrl.writing, undefined)
        .resolve(LoadPluginDetail, PluginManagerMessage.ReceivedDetail({ detail: detail(greeterSchema, null) }))
        .expect(Locator.inside(Locator.attr('id', 'plugin-config'), Locator.attr('data-plugin-settings', 'greeter')))
        .toExist()
        .expect(Locator.attr('id', 'plugin-config-save'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: grouped by area with on/total, the status segment filters and lands in the URL, Settings opens a configurable plugin', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(
        LoadPlugins,
        loaded([
          summary({ id: 'threads', area: 'general', configurable: false }),
          summary({ id: 'inbox', area: 'general', status: 'disabled' }),
          summary({ id: 'usage', area: 'data' }),
          summary({ id: 'plugin-manager', area: 'plugins', core: true }),
        ]),
      )
        .expect(Locator.attr('id', 'plugin-area-general'))
        .toHaveText('General 1/2')
        .expect(Locator.attr('id', 'plugin-area-data'))
        .toHaveText('Data 1/1')
        .expect(Locator.attr('id', 'plugin-settings-threads'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'plugin-toggle-plugin-manager'))
        .toHaveAttribute('disabled', '')
        .click(Locator.attr('id', 'plugin-status-off'))
        .expectHas(managerUrl.save({ status: 'off' }))
        .resolve(managerUrl.writing, undefined)
        .expect(Locator.attr('data-plugin', 'threads'))
        .toBeAbsent()
        .expect(Locator.attr('data-plugin', 'inbox'))
        .toExist()
        .click(Locator.attr('id', 'plugin-settings-inbox'))
        .expectHas(managerUrl.save({ plugin: 'inbox' }, 'push'))
        .expectHas(LoadPluginDetail.make({ id: 'inbox' }))
        .resolve(managerUrl.writing, undefined)
        .resolve(LoadPluginDetail, PluginManagerMessage.Failed({ message: 'scene' }))
    }),
  )

  it.effect('scene: the origin and status a link carries are the filters the list opens with', () =>
    Effect.gen(function* () {
      const s = yield* opened({ from: 'installed' })
      s.resolve(LoadPlugins, loaded([summary({ id: 'threads' }), summary({ id: 'greeter', kind: 'installed' })]))
        .expect(Locator.attr('id', 'plugin-from-installed'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-plugin', 'threads'))
        .toBeAbsent()
        .expect(Locator.attr('data-plugin', 'greeter'))
        .toExist()
    }),
  )

  it.effect('scene: the plugin a link names opens its sheet, and Back to the list takes it out of the URL', () =>
    Effect.gen(function* () {
      const s = yield* opened({ q: 'gre', plugin: 'greeter' })
      s.expectHas(LoadPluginDetail.make({ id: 'greeter' }))
        .resolve(LoadPlugins, loaded([detail(greeterSchema, null)]))
        .resolve(LoadPluginDetail, PluginManagerMessage.ReceivedDetail({ detail: detail(greeterSchema, null) }))
        .expect(Locator.attr('id', 'plugin-sheet'))
        .toExist()
        .click(Locator.attr('id', 'plugin-back'))
        .expectHas(managerUrl.save({ plugin: '' }))
        .resolve(managerUrl.writing, undefined)
        .expect(Locator.attr('id', 'plugin-search'))
        .toHaveValue('gre')
    }),
  )

  it.effect('scene: a plugin’s sheet opens it as a dock panel of its own', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadPlugins, loaded([detail(greeterSchema, null), summary({ id: 'inbox' })]))
        .click(openedRow)
        .expectHas(LoadPluginDetail.make({ id: 'greeter' }))
        .resolve(managerUrl.writing, undefined)
        .resolve(LoadPluginDetail, PluginManagerMessage.ReceivedDetail({ detail: detail(greeterSchema, null) }))
        .click(Locator.attr('id', 'plugin-open-panel'))
        .emitted(IslandEvents.OpenPanel({ kind: 'plugin', params: { plugin: 'greeter' } }))
        .expectHas(managerUrl.save({ plugin: '' }))
        .resolve(managerUrl.writing, undefined)
        // The plugin moved to its panel: Settings is back on its list (VS Code's Extensions view after opening an editor).
        .expect(Locator.attr('id', 'plugin-sheet'))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'inbox details' }))
        .expectHas(LoadPluginDetail.make({ id: 'inbox' }))
        .resolve(managerUrl.writing, undefined)
        .resolve(LoadPluginDetail, PluginManagerMessage.ReceivedDetail({ detail: { ...detail(greeterSchema, null), id: 'inbox', name: 'inbox' } }))
        .click(Locator.attr('id', 'plugin-open-panel'))
        .emitted(IslandEvents.OpenPanel({ kind: 'plugin', params: { plugin: 'inbox' } }))
        .resolve(managerUrl.writing, undefined)
        .expect(Locator.attr('id', 'plugin-sheet'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: turning off a plugin others need asks first, turns them off together, shows the follow-ups and undoes exactly that set', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const impact = {
        id: 'members',
        core: false,
        turnsOff: ['invites'],
        degrades: ['drop'],
        ui: [{ plugin: 'invites', kind: 'panel', id: 'invites', title: 'Invites', slot: null }],
      }
      s.resolve(LoadPlugins, loaded([summary({ id: 'members' }), summary({ id: 'invites' })]))
        .click(Locator.attr('id', 'plugin-toggle-members'))
        .expectExact(LoadImpact.make({ id: 'members' }))
        .resolve(LoadImpact, PluginManagerMessage.ReceivedImpact({ impact }))
        .expectExact(AskDisable.make({ id: 'members', turnsOff: ['invites'], degrades: ['drop'], ui: 1 }))
        .resolve(AskDisable, PluginManagerMessage.DeclinedConfirm())
        .expectNone()
        .click(Locator.attr('id', 'plugin-toggle-members'))
        .expectExact(LoadImpact.make({ id: 'members' }))
        .resolve(LoadImpact, PluginManagerMessage.ReceivedImpact({ impact }))
        .resolve(AskDisable, PluginManagerMessage.ConfirmedDisable({ id: 'members' }))
        .expectExact(SetPluginEnabled.make({ id: 'members', enabled: false, open: '', withDependents: true, scope: null }))
        .resolve(
          SetPluginEnabled,
          PluginManagerMessage.Disabled({
            notice: 'Disabled members',
            open: '',
            undo: ['members', 'invites'],
            followUps: [{ plugin: 'processes', message: 'invites keeps a link server running', next: 'notre processes stop invites' }],
          }),
        )
        .resolve(LoadPlugins, loaded([summary({ id: 'members', status: 'disabled' }), summary({ id: 'invites', status: 'disabled' })]))
        .expect(Locator.attr('data-follow-up', 'processes'))
        .toHaveText('invites keeps a link server runningnotre processes stop invites')
        .click(Locator.attr('id', 'plugin-undo'))
        .expectExact(EnablePlugins.make({ ids: ['members', 'invites'], scope: null }))
        .resolve(EnablePlugins, PluginManagerMessage.Changed({ notice: 'Turned back on members, invites', open: '' }))
        .resolve(LoadPlugins, loaded([summary({ id: 'members' }), summary({ id: 'invites' })]))
        .expect(Locator.attr('id', 'plugin-undo'))
        .toBeAbsent()
    }),
  )

  /** Writing-plugins rule 7: two Settings panels (the sidebar's and a tab) each keep their own search and filters. */
  it.effect('scene: two instances keep their own search and status filter', () =>
    Effect.gen(function* () {
      const plugins = [summary({ id: 'inbox' }), summary({ id: 'tracing', status: 'disabled' })]
      const one = yield* opened()
      const two = yield* opened()
      two.resolve(LoadPlugins, loaded(plugins))
      one
        .resolve(LoadPlugins, loaded(plugins))
        .type(Locator.attr('id', 'plugin-search'), 'trac')
        .resolve(managerUrl.writing, undefined)
        .click(Locator.attr('id', 'plugin-status-off'))
        .resolve(managerUrl.writing, undefined)
        .expect(Locator.attr('data-plugin', 'inbox'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'plugin-status-off'))
        .toHaveAttribute('aria-pressed', 'true')
      two
        .expect(Locator.attr('id', 'plugin-search'))
        .toHaveValue('')
        .expect(Locator.attr('id', 'plugin-status-all'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-plugin', 'inbox'))
        .toExist()
    }),
  )
})
