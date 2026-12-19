// @vitest-environment happy-dom
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlPlay, HtmlScene } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import packageJson from '../package.json' with { type: 'json' }
import type { SecretEntry } from '../src/ui/secret-entries.ts'
import Island, {
  ForgetSecret,
  HideSecret,
  LoadHosts,
  LoadProjects,
  LoadProviders,
  ReadOpening,
  ReadSecrets,
  RevealSecret,
  SecretsMessage,
  SecretsSettings,
  SecretsSettingsNoDeps,
  StoreSecret,
} from '../src/ui/secrets.ts'
import { secretReferenceControl, secretsPanel, secretsSettingsLink } from '../src/ui-metadata.ts'
import scenes from '../ui/scenes.ts'

/**
 * Settings › Secrets: the table over `secrets.list` with its machine, folder, scope and filter, reveal that hides itself,
 * copy, replace and a two-step remove, and the split Add. The scenes drive the component; `secrets-catalog.test.ts` in the
 * runtime proves the list behind it and `run.test.ts` the stores.
 */

const now = Date.UTC(2026, 11, 13, 12, 0, 0)

const entry = (fields: Partial<SecretEntry> & Pick<SecretEntry, 'alias'>): SecretEntry => ({
  variable: `NOTRECODE_SECRET_${fields.alias}`,
  state: 'set',
  store: 'keychain',
  scopes: ['global'],
  uses: [],
  createdAt: null,
  updatedAt: null,
  lastUsedAt: null,
  ...fields,
})

const anthropic = entry({ alias: 'ANTHROPIC_API_KEY', uses: [{ source: 'accounts', where: 'accounts.acc_7' }], lastUsedAt: now - 5 * 60_000 })
const brave = entry({
  alias: 'BRAVE_API_KEY',
  store: 'file',
  scopes: ['project'],
  uses: [{ source: 'project', where: 'plugins.builtin.web-tools.config.search.key' }],
})
const vapid = entry({ alias: 'VAPID_KEY', state: 'missing', store: null })
const rows = [anthropic, brave, vapid]

const inRow = (alias: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-secret-alias', alias), locator)

const opened = (entries: ReadonlyArray<SecretEntry> = rows) =>
  Effect.map(HtmlScene.make(SecretsSettingsNoDeps, {}), s =>
    s
      .resolve(ReadSecrets, SecretsMessage.Loaded({ entries, problems: [], now }))
      .resolve(LoadHosts, SecretsMessage.HostsLoaded({ hosts: ['build-box'] }))
      .resolve(LoadProjects, SecretsMessage.ProjectsLoaded({ projects: [], current: '' }))
      .resolve(ReadOpening, SecretsMessage.OpenedOnProject({ project: '' })),
  )

const playOn = (id: string) =>
  Effect.gen(function* () {
    const scene = scenes.scenes.find(each => each.id === id)
    assert.isDefined(scene, `scene ${id} is declared`)
    const kernel = yield* SceneKernel.make({ scene: id, fixtures: scene.fixtures })

    return { kernel, client: KernelClient.of(kernel.client) }
  })

const mount = (client: KernelClient['Service']) =>
  HtmlPlay.make(SecretsSettings, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, client))

describe('Settings › Secrets', () => {
  it('is declared as data: the panel and the field control are this plugin’s islands, and Settings only links to the panel', () => {
    assert.deepStrictEqual(secretsPanel.source, { _tag: 'Island', module: '@notrecode/secret-stores/ui/secrets' })
    assert.strictEqual(secretsSettingsLink.opens, secretsPanel.id)
    assert.notProperty(secretsSettingsLink, 'source', 'Settings holds no copy of the browser')
    assert.deepStrictEqual(secretReferenceControl.source, { _tag: 'Island', module: '@notrecode/secret-stores/ui/secret-picker' })
    assert.strictEqual(secretReferenceControl.kind, 'secret-ref')
    assert.deepStrictEqual(secretReferenceControl.requires, ['secrets.list'])
    assert.strictEqual(packageJson.exports['./ui/secrets'], './src/ui/secrets.ts')
    assert.strictEqual(packageJson.exports['./ui/secret-picker'], './src/ui/secret-picker.ts')
    assert.strictEqual(Island.events, IslandEvents)
  })

  // Views-and-projects VP21: opened while the bubbles chose a project, the layout hands it over in `params.project`, so the
  // panel reads that project's config layer; its own folder picker still changes it, and it keeps the pick in its params.
  it('opens on the project the page chose: declared as data, and the contract asks for the param it reads (VP21)', () => {
    assert.strictEqual(secretsPanel.project, 'opens')
    assert.include(secretsPanel.params, 'project')
  })

  it.effect('opened on a project reads its config layer, and the folder picker changes this panel only (VP21)', () =>
    Effect.gen(function* () {
      const folders = [
        { path: '/home/me/app', name: 'app' },
        { path: '/home/me/lib', name: 'lib' },
      ]
      const s = yield* HtmlScene.make(SecretsSettingsNoDeps, {})
      s.resolve(ReadSecrets, SecretsMessage.Loaded({ entries: rows, problems: [], now }))
        .resolve(LoadHosts, SecretsMessage.HostsLoaded({ hosts: [] }))
        .resolve(LoadProjects, SecretsMessage.ProjectsLoaded({ projects: folders, current: '' }))
        .resolve(ReadOpening, SecretsMessage.OpenedOnProject({ project: '/home/me/app' }))
        .expectHas(ReadSecrets.make({ host: '', project: '/home/me/app' }))
        .resolve(ReadSecrets, SecretsMessage.Loaded({ entries: [anthropic], problems: [], now }))
        .expect(Locator.attr('data-secrets-project', '/home/me/app'))
        .toExist()
      // A panel opened with no project (All, or the bubbles off) keeps the server's own layer.
      const every = yield* opened()
      every.expect(Locator.attr('data-secrets-project', '')).toExist()
      // The picker moves this panel to another folder and writes it into the panel's params.
      s.click(Locator.attr('data-secrets-project', '/home/me/app'))
        .click(Locator.attr('data-secrets-project-option', '/home/me/lib'))
        .emitted(IslandEvents.ParamsChanged({ params: { project: '/home/me/lib' } }))
        .resolve(ReadSecrets, SecretsMessage.Loaded({ entries: rows, problems: [], now }))
        .expect(Locator.attr('data-secrets-project', '/home/me/lib'))
        .toExist()
      every.expect(Locator.attr('data-secrets-project', '')).toExist()
    }),
  )

  it.effect('two sections keep their own filter, scope and sort', () =>
    Effect.gen(function* () {
      const scene = yield* playOn('secret-stores-populated')
      const first = yield* mount(scene.client)
      const second = yield* mount(scene.client)
      yield* first.expect(Locator.attr('data-secret-alias')).toHaveCount(3)
      yield* second.expect(Locator.attr('data-secret-alias')).toHaveCount(3)
      yield* first.type(Locator.attr('data-secrets-filter'), 'brave')
      yield* first.expect(Locator.attr('data-secret-alias')).toHaveCount(1)
      yield* second.expect(Locator.attr('data-secret-alias')).toHaveCount(3)
      yield* second.click(Locator.attr('data-secrets-scope', 'global'))
      yield* second.expect(Locator.attr('data-secret-alias')).toHaveCount(2)
      yield* first.expect(Locator.attr('data-secrets-scope', 'all')).toHaveAttribute('aria-pressed', 'true')
      yield* second.click(Locator.attr('data-secrets-sort'))
      yield* second.expect(Locator.attr('data-secrets-sort')).toHaveAttribute('data-secrets-sort', 'descending')
      yield* first.expect(Locator.attr('data-secrets-sort')).toHaveAttribute('data-secrets-sort', 'ascending')
    }),
  )

  it.effect('scenes: populated lists every alias, empty offers Add, an unreadable list says why', () =>
    Effect.gen(function* () {
      const populated = yield* mount((yield* playOn('secret-stores-populated')).client)
      yield* populated.expect(Locator.attr('data-secret-alias')).toHaveCount(3)
      yield* populated.expect(inRow('BRAVE_API_KEY', Locator.attr('data-secret-uses'))).toHaveText('Used by web-tools.search.key')
      const empty = yield* mount((yield* playOn('secret-stores-empty')).client)
      yield* empty.expect(Locator.attr('data-secrets-empty', '')).toHaveText(/No secret yet/)
      const failed = yield* mount((yield* playOn('secret-stores-error')).client)
      yield* failed.expect(Locator.attr('role', 'alert')).toHaveText(/secrets.list/)
      yield* failed.expect(Locator.attr('data-secrets-empty')).toHaveCount(0)
    }),
  )

  it.effect('scene: each row has its state, store, scopes, where it is used and when', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-secret-alias', 'ANTHROPIC_API_KEY'))
        .toHaveAttribute('data-secret-store', 'keychain')
        .expect(Locator.attr('data-secret-alias', 'VAPID_KEY'))
        .toHaveAttribute('data-secret-state', 'missing')
        .expect(Locator.attr('data-secret-alias', 'BRAVE_API_KEY'))
        .toHaveAttribute('data-secret-scopes', 'project')
        .expect(inRow('ANTHROPIC_API_KEY', Locator.attr('data-secret-uses')))
        .toHaveText('Used by accounts.acc_7')
        .expect(inRow('ANTHROPIC_API_KEY', Locator.attr('data-secret-times')))
        .toHaveText('Used 5m ago')
        .expect(inRow('VAPID_KEY', Locator.attr('data-secret-set', 'VAPID_KEY')))
        .toHaveText('Set value…')
        .expect(inRow('VAPID_KEY', Locator.attr('data-secret-copy', 'VAPID_KEY')))
        .toBeDisabled()
    }),
  )

  it.effect('scene: the filter matches a setting that uses a key, and Clear filters brings every row back', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.type(Locator.attr('data-secrets-filter'), 'acc_7')
        .expect(Locator.attr('data-secret-alias'))
        .toHaveCount(1)
        .type(Locator.attr('data-secrets-filter'), 'nothing-matches')
        .expect(Locator.attr('data-secrets-empty', 'filtered'))
        .toHaveText(/No secret matches “nothing-matches”/)
        .click(Locator.attr('data-secrets-clear'))
        .expect(Locator.attr('data-secret-alias'))
        .toHaveCount(3)
    }),
  )

  it.effect('scene: Reveal shows the value until its timer hides it; the next reveal waits for the first', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-secret-reveal', 'ANTHROPIC_API_KEY'))
        .expect(inRow('ANTHROPIC_API_KEY', Locator.attr('role', 'status')))
        .toHaveText('Revealing…')
        .resolve(RevealSecret, SecretsMessage.Revealed({ alias: 'ANTHROPIC_API_KEY', seq: 101 }))
        .expect(Locator.attr('data-secret-revealed', 'ANTHROPIC_API_KEY'))
        .toHaveAttribute('data-webmcp-sensitive', '')
        .resolve(HideSecret, SecretsMessage.Hidden({ seq: 101 }))
        .expect(Locator.attr('data-secret-revealed'))
        .toBeAbsent()
        .expect(Locator.attr('data-secret-reveal', 'ANTHROPIC_API_KEY'))
        .toExist()
    }),
  )

  it.effect('scene: Remove asks first, Keep changes nothing, and Remove it reads the list again', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-secret-remove', 'BRAVE_API_KEY'))
        .expect(Locator.attr('data-secret-remove-confirm', 'BRAVE_API_KEY'))
        .toHaveText(/from file\?/)
        .click(Locator.attr('data-secret-keep', 'BRAVE_API_KEY'))
        .expect(Locator.attr('data-secret-remove-confirm'))
        .toBeAbsent()
        .click(Locator.attr('data-secret-remove', 'BRAVE_API_KEY'))
        .click(Locator.attr('data-secret-remove-confirmed', 'BRAVE_API_KEY'))
        .resolve(ForgetSecret, SecretsMessage.Removed())
        .resolve(ReadSecrets, SecretsMessage.Loaded({ entries: [anthropic, vapid], problems: [], now }))
        .expect(Locator.attr('data-secret-alias'))
        .toHaveCount(2)
    }),
  )

  it.effect('scene: Add checks the name before it stores, and the stored key comes back from the list', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-secrets-add'))
        .type(Locator.attr('data-secret-name'), '1bad')
        .type(Locator.attr('data-secret-value'), 'tok-3f9a')
        .submit(Locator.attr('data-secret-form', ''))
        .expect(Locator.inside(Locator.attr('data-secret-form', ''), Locator.attr('role', 'alert')))
        .toHaveText(/letters, digits and underscores/)
        .type(Locator.attr('data-secret-name'), 'openai_api_key')
        .expect(Locator.attr('data-secret-name'))
        .toHaveValue('OPENAI_API_KEY')
        .submit(Locator.attr('data-secret-form', ''))
        .resolve(StoreSecret, SecretsMessage.Stored({ alias: 'OPENAI_API_KEY' }))
        .resolve(ReadSecrets, SecretsMessage.Loaded({ entries: [...rows, entry({ alias: 'OPENAI_API_KEY', store: 'file' })], problems: [], now }))
        .expect(Locator.attr('data-secret-form'))
        .toBeAbsent()
        .expect(Locator.attr('data-secret-alias', 'OPENAI_API_KEY'))
        .toExist()
    }),
  )

  it.effect('scene: Add for a provider… opens the form named after its variable', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.childEmit(Menu, 'secrets-add', MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'secrets-add' }))
        .resolve(LoadProviders, SecretsMessage.ProvidersLoaded({ providers: [{ id: 'openai', label: 'OpenAI', keyVariable: 'OPENAI_API_KEY' }] }))
        .expect(Locator.attr('data-secrets-add-provider'))
        .toHaveText('Add for a provider…')
        .childEmit(Menu, 'secrets-add', MenuEvents.Picked({ value: 'provider' }))
        .expect(Locator.attr('data-secrets-provider-option', 'openai'))
        .toHaveText('OpenAIOPENAI_API_KEY')
        .childEmit(Menu, 'secrets-add', MenuEvents.Picked({ value: 'OPENAI_API_KEY' }))
        .expect(Locator.attr('data-secret-name'))
        .toHaveValue('OPENAI_API_KEY')
    }),
  )

  it.effect('scene: a paired server lists its own keys, and copy, edit, delete and Add stay on this machine', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.childEmit(SelectField, 'secrets-host', SelectFieldEvents.Changed({ value: 'build-box' }))
        .resolve(ReadSecrets, SecretsMessage.Loaded({ entries: [anthropic], problems: [], now }))
        .resolve(LoadProjects, SecretsMessage.ProjectsLoaded({ projects: [], current: '' }))
        .expect(inRow('ANTHROPIC_API_KEY', Locator.attr('data-secret-copy', 'ANTHROPIC_API_KEY')))
        .toBeDisabled()
        .expect(Locator.attr('data-secret-reveal'))
        .toBeAbsent()
        .expect(Locator.attr('data-secrets-add'))
        .toBeAbsent()
    }),
  )
})
