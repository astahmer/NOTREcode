import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { onFollowing } from '@notrecode/kernel/following'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { local, runtimeInfo, distributionBuiltins } from '@notrecode/runtime'
import * as RuntimeSchemas from '@notrecode/runtime/schemas'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Option, Path, Queue, Schema, Stream } from 'effect'
import { withConfigBuiltin } from '../src/builtin.ts'
import { ConfigHistory } from '../src/history.ts'
import {
  type ConfigChange,
  configChanges,
  configDiff,
  configGet,
  ConfigShare,
  ConfigStores,
  configSet,
  EffectiveSetting,
  makeConfigService,
  SecretReferences,
  SettingInfo,
  SettingsCatalog,
  DiffEntry,
} from '../src/index.ts'
import { SectionCallFailed, type SectionKernel } from '../src/sections.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const builtins = withConfigBuiltin(builtinPlugins)
const registry = SettingsCatalog.make({ builtins })

interface Fixture {
  readonly installation?: object
  readonly project?: object
  readonly trusted?: boolean
  readonly env?: Readonly<Record<string, string>>
  readonly secrets?: ReadonlyArray<string>
  /** Written to the installation file whenever a secret is looked up: another writer while an import is prepared. */
  readonly savedMeanwhile?: object
  readonly grants?: ReadonlyArray<{ readonly id: string; readonly granted: ReadonlyArray<string> }>
  readonly installed?: Schema.Json
  /** A registry with a fixture built-in, when the test needs a setting the real one does not carry. */
  readonly registry?: ReturnType<typeof SettingsCatalog.make>
  /** The kernel the export and import reach each section's owner through; without it every section is skipped. */
  readonly sections?: SectionKernel
}

/** A fresh installation home and project on disk, the file store over them, and the service over that store. */
const setup = (fixture: Fixture = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-config-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    yield* fs.makeDirectory(path.join(project, '.notrecode'), { recursive: true })
    yield* fs.makeDirectory(home, { recursive: true })
    if (fixture.installation !== undefined) yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(fixture.installation))
    if (fixture.project !== undefined) yield* fs.writeFileString(path.join(project, '.notrecode', 'config.json'), JSON.stringify(fixture.project))
    const store = yield* ConfigStores.file({ home, dataDir: path.join(home, 'data') })
    const service = yield* makeConfigService({
      registry: fixture.registry ?? registry,
      store,
      project,
      projectActive: () => Effect.succeed(fixture.trusted ?? true),
      env: name => fixture.env?.[name],
      secretExists: alias =>
        (fixture.savedMeanwhile === undefined
          ? Effect.void
          : Effect.orDie(fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(fixture.savedMeanwhile)))
        ).pipe(Effect.as((fixture.secrets ?? []).includes(alias))),
      installedPlugins: Effect.succeed(fixture.installed ?? null),
      installedGrants: Effect.succeed(fixture.grants ?? null),
      history: yield* ConfigHistory.file(path.join(home, 'data', 'config-history.json')),
      home,
      sections: fixture.sections,
    })

    const readJson = (file: string) => Effect.flatMap(fs.readFileString(file), text => Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text))
    return {
      service,
      home,
      project,
      installationFile: path.join(home, 'config.json'),
      projectFile: path.join(project, '.notrecode', 'config.json'),
      readJson,
      exists: (file: string) => fs.exists(file),
    }
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | import('effect').Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const one = (settings: ReadonlyArray<EffectiveSetting>) => {
  const [first] = settings
  assert.isDefined(first)
  return first ?? assert.fail('no setting')
}

describe('settings registry', () => {
  it('registers the runtime settings, every built-in switch and its config fields, with defaults and scopes', () => {
    const port = registry.find('server.port')?.info
    assert.deepInclude(port, { plugin: 'runtime', default: 7340, hasDefault: true, scopes: ['installation'], apply: 'reconnect', secret: false })
    assert.strictEqual(port?.jsonSchema['type'], 'integer')
    assert.deepInclude(registry.find('approvals.mode')?.info, { scopes: ['installation', 'project', 'thread'], default: 'ask' })
    // The composer's auto-retry tick writes a thread's own value over the installation's.
    assert.deepInclude(registry.find('agent-runtimes.quotaResume')?.info, {
      scopes: ['installation', 'project', 'thread'],
      default: true,
      path: ['plugins', 'builtin', 'agent-runtimes', 'config', 'quotaResume'],
    })

    assert.deepInclude(registry.find('tracing.enabled')?.info, { plugin: 'tracing', default: false, path: ['plugins', 'builtin', 'tracing', 'enabled'] })
    assert.deepInclude(registry.find('runs.pollIntervalMillis')?.info, {
      plugin: 'runs',
      hasDefault: false,
      path: ['plugins', 'builtin', 'runs', 'config', 'pollIntervalMillis'],
    })
    assert.deepInclude(registry.find('server.tokens')?.info, { secret: true, apply: 'live' })
    assert.deepInclude(registry.find('tui.composer.vim')?.info, {
      plugin: 'runtime',
      default: false,
      hasDefault: true,
      scopes: ['installation'],
      apply: 'live',
      path: ['tui', 'composer', 'vim'],
    })
    assert.deepStrictEqual(registry.find('tui.composer.vim')?.info.jsonSchema, { type: 'boolean' })
    assert.deepInclude(registry.find('sqlite')?.info, { apply: 'restart' })
    // Owner r18-img5: the alias → variable map kept its value type, so the form draws it as rows, not raw JSON.
    assert.deepStrictEqual(registry.find('secrets')?.info.jsonSchema['patternProperties'], { '^[A-Za-z0-9_]+$': { type: 'string', minLength: 1 } })
    assert.deepInclude(registry.find('runs.pollIntervalMillis')?.info, { apply: 'live', scopes: ['installation', 'project'] })
    // A Schema's own `description`/`default` annotations win, and a plugin may read a field live.
    assert.deepInclude(registry.find('config.shareMaxBytes')?.info, { default: 4096, apply: 'live' })
    assert.include(registry.find('config.shareMaxBytes')?.info.description, 'share-string')
    assert.sameMembers(
      registry.plugins.map(plugin => plugin.id),
      ['runtime', ...builtins.map(entry => entry.id)],
    )
  })

  it('finds each listed setting by its key, and none for a key nobody registers', () => {
    for (const definition of registry.settings) assert.strictEqual(registry.find(definition.info.key), definition, definition.info.key)
    for (const key of ['nope', 'runs', 'runs.', 'runs.nope', 'server.nope']) assert.isUndefined(registry.find(key), key)
    assert.sameMembers(
      [...registry.environment],
      registry.settings.flatMap(definition => (definition.info.env === null ? [] : [definition.info.env])),
    )
  })

  // VISION 2.10/2.18: the owner removed setting deprecation; pre-release, a renamed setting is migrated in place.
  it('carries no setting-deprecation surface', () => {
    assert.isFalse('deprecatedSetting' in RuntimeSchemas || 'SettingDeprecation' in RuntimeSchemas || 'settingDeprecationKey' in RuntimeSchemas)
    for (const fields of [SettingInfo.fields, EffectiveSetting.fields, DiffEntry.fields]) assert.notProperty(fields, 'deprecated')
    assert.notInclude(JSON.stringify(Schema.toJsonSchemaDocument(configDiff.output)), '"stale"')
  })
})

describe('provenance', () => {
  live('default, installation, project, an untrusted project and the environment each name themselves', () =>
    Effect.gen(function* () {
      const plain = yield* setup({ installation: { server: { port: 8080 } }, project: { plugins: { load: 'once' } } })
      const port = one((yield* plain.service.get({ key: 'server.port' })).settings)
      assert.deepInclude(port, { value: 8080, source: 'installation', default: 7340, modified: true })
      assert.strictEqual(port.layers[0]?.location, plain.installationFile)
      assert.deepInclude(one((yield* plain.service.get({ key: 'plugins.load' })).settings), { value: 'once', source: 'project' })
      assert.deepInclude(one((yield* plain.service.get({ key: 'trust.default' })).settings), { value: 'ask', source: 'default', modified: false })

      const untrusted = yield* setup({ project: { plugins: { load: 'off' } }, trusted: false })
      const load = one((yield* untrusted.service.get({ key: 'plugins.load' })).settings)
      assert.deepInclude(load, { value: 'watch', source: 'default', modified: true })
      assert.isFalse(load.layers[0]?.active)
      assert.include(load.note, 'notre trust')

      const env = yield* setup({ installation: { trust: { default: 'ask' } }, env: { NOTRECODE_TRUST_ALL: '1' } })
      const trust = one((yield* env.service.get({ key: 'trust.default' })).settings)
      assert.deepInclude(trust, { value: 'trusted', source: 'env' })
      assert.deepStrictEqual(
        trust.layers.map(layer => layer.source),
        ['installation', 'env'],
      )
    }),
  )

  live('keys reads several settings in one call, one answer per key in the order asked, and an unknown key fails the call', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ installation: { server: { port: 8080 } } })
      const read = yield* fixture.service.get({ keys: ['trust.default', 'server.port'] })
      assert.deepStrictEqual(
        read.settings.map(setting => [setting.key, setting.value]),
        [
          ['trust.default', 'ask'],
          ['server.port', 8080],
        ],
      )
      const unknown = yield* Effect.flip(fixture.service.get({ keys: ['server.port', 'server.prot'] }))
      assert.strictEqual(unknown._tag, 'ConfigKeyUnknown')
    }),
  )

  live('merge rules: the stricter approval wins, directories add up, a project config replaces a plugin config whole, threads layer on top', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        installation: { approvals: { mode: 'ask' }, plugins: { directories: ['a'], builtin: { runs: { config: { pollIntervalMillis: 500 } } } } },
        project: { approvals: { mode: 'full-auto' }, plugins: { directories: ['b'], builtin: { runs: { config: {} } } } },
      })
      const approvals = one((yield* fixture.service.get({ key: 'approvals.mode' })).settings)
      assert.deepInclude(approvals, { value: 'ask', source: 'installation' })
      assert.include(approvals.note, 'project asks for "full-auto"')
      assert.deepInclude(one((yield* fixture.service.get({ key: 'plugins.directories' })).settings), { value: ['a', 'b'], source: 'project' })
      const poll = one((yield* fixture.service.get({ key: 'runs.pollIntervalMillis' })).settings)
      assert.deepInclude(poll, { value: null, source: 'default' })
      assert.include(poll.note, 'replaces installation')

      yield* fixture.service.set({ key: 'approvals.mode', value: 'ask', scope: 'project' })
      yield* fixture.service.set({ key: 'approvals.mode', value: 'auto-edit', scope: 'installation' })
      assert.deepInclude(one((yield* fixture.service.get({ key: 'approvals.mode' })).settings), { value: 'ask', source: 'project' })
      yield* fixture.service.set({ key: 'approvals.mode', value: 'ask', scope: 'thread', thread: 't1' })
      assert.deepInclude(one((yield* fixture.service.get({ key: 'approvals.mode', thread: 't1' })).settings), { value: 'ask', source: 'thread' })
      // A thread's own value wins for that thread even when it is looser; other threads keep the project's.
      yield* fixture.service.set({ key: 'approvals.mode', value: 'full-access', scope: 'thread', thread: 't2' })
      const loose = one((yield* fixture.service.get({ key: 'approvals.mode', thread: 't2' })).settings)
      assert.deepInclude(loose, { value: 'full-access', source: 'thread' })
      assert.include(loose.note, 'for this thread only')
      assert.deepInclude(one((yield* fixture.service.get({ key: 'approvals.mode', thread: 't3' })).settings), { value: 'ask', source: 'project' })
      // Only a person loosens approvals, at any scope.
      const agent = yield* Effect.flip(
        fixture.service
          .set({ key: 'approvals.mode', value: 'full-access', scope: 'thread', thread: 't1' })
          .pipe(withInvocation(agentCaller('agent:default', { correlationId: 'c' }))),
      )
      assert.strictEqual(agent._tag, 'ConfigScopeRefused')
      assert.include(agent.hint, 'Only a person')
    }),
  )

  live('only reads is set per thread, by a person only: an agent can neither set it nor take it off', () =>
    Effect.gen(function* () {
      const { service } = yield* setup()
      const key = 'approvals.onlyReads'
      const asAgent = withInvocation(agentCaller('agent:default', { correlationId: 'c' }))
      for (const scope of ['installation', 'project'] as const)
        assert.strictEqual((yield* Effect.flip(service.set({ key, value: true, scope })))._tag, 'ConfigScopeRefused')

      yield* service.set({ key, value: true, scope: 'thread', thread: 't1' })
      assert.deepInclude(one((yield* service.get({ key, thread: 't1' })).settings), { value: true, source: 'thread' })
      const loosened = yield* Effect.flip(service.set({ key, value: false, scope: 'thread', thread: 't1' }).pipe(asAgent))
      assert.strictEqual(loosened._tag, 'ConfigScopeRefused')
      const removed = yield* Effect.flip(service.unset({ key, scope: 'thread', thread: 't1' }).pipe(asAgent))
      assert.strictEqual(removed._tag, 'ConfigScopeRefused')
      assert.deepInclude(one((yield* service.get({ key, thread: 't1' })).settings), { value: true, source: 'thread' })
    }),
  )
})

describe('set and unset', () => {
  live('a project write that takes the person’s other settings of that plugin out of use names them', () =>
    Effect.gen(function* () {
      const { service } = yield* setup({ installation: { plugins: { builtin: { runs: { config: { pollIntervalMillis: 500, maxRunningTurns: 3 } } } } } })
      const written = yield* service.set({ key: 'runs.pollIntervalMillis', value: 700, scope: 'project' })
      assert.include(written.note, 'runs.maxRunningTurns no longer applies')
      assert.include(written.note, '--scope installation')
      assert.deepInclude(one((yield* service.get({ key: 'runs.maxRunningTurns' })).settings), { source: 'default' })
      // Nothing of the person's is hidden: no note.
      const other = yield* service.set({ key: 'runs.pollIntervalMillis', value: 800, scope: 'installation' })
      assert.notInclude(other.note ?? '', 'no longer')
      const alone = yield* setup({})
      assert.isNull((yield* alone.service.set({ key: 'runs.pollIntervalMillis', value: 700, scope: 'project' })).note)
    }),
  )

  live('settings saved at the same moment are all kept, in the file and in the history', () =>
    Effect.gen(function* () {
      const { service, installationFile, readJson } = yield* setup({ installation: { server: { port: 8080 } } })
      yield* Effect.all(
        [
          service.set({ key: 'trust.default', value: 'trusted' }),
          service.set({ key: 'plugins.load', value: 'once' }),
          service.set({ key: 'tracing.enabled', value: true }),
          service.unset({ key: 'server.port' }),
        ],
        { concurrency: 'unbounded' },
      )
      assert.deepStrictEqual(yield* readJson(installationFile), {
        trust: { default: 'trusted' },
        plugins: { load: 'once', builtin: { tracing: { enabled: true } } },
      })
      assert.sameMembers(
        (yield* service.history({})).map(row => row.key),
        ['trust.default', 'plugins.load', 'tracing.enabled', 'server.port'],
      )
    }),
  )

  live('validates before writing, refuses a scope the setting does not take, and unsets back to the default', () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const set = yield* fixture.service.set({ key: 'runs.pollIntervalMillis', value: 250 })
      assert.deepInclude(set, { scope: 'installation', previous: null, value: 250, apply: 'live', restartRequired: false, location: fixture.installationFile })
      assert.isTrue((yield* fixture.service.set({ key: 'sqlite', value: 'other.sqlite' })).restartRequired, 'the database path is restart-only')
      yield* fixture.service.unset({ key: 'sqlite' })
      assert.deepStrictEqual(yield* fixture.readJson(fixture.installationFile), { plugins: { builtin: { runs: { config: { pollIntervalMillis: 250 } } } } })

      const invalid = yield* Effect.flip(fixture.service.set({ key: 'runs.pollIntervalMillis', value: 1 }))
      assert.strictEqual(invalid._tag, 'ConfigValueInvalid')
      assert.include(invalid.message, 'between 10 and 3600000')
      const wrongType = yield* Effect.flip(fixture.service.set({ key: 'server.port', value: 'eighty' }))
      assert.strictEqual(wrongType._tag, 'ConfigValueInvalid')
      assert.deepStrictEqual(
        yield* fixture.readJson(fixture.installationFile),
        { plugins: { builtin: { runs: { config: { pollIntervalMillis: 250 } } } } },
        'unchanged',
      )

      const refused = yield* Effect.flip(fixture.service.set({ key: 'server.port', value: 1, scope: 'project' }))
      assert.strictEqual(refused._tag, 'ConfigScopeRefused')
      assert.isFalse(yield* fixture.exists(fixture.projectFile))
      const unknown = yield* Effect.flip(fixture.service.set({ key: 'sever.port', value: 1 }))
      assert.strictEqual(unknown._tag, 'ConfigKeyUnknown')
      assert.include(unknown.hint, 'server.port')
      // A field of an object setting is set inside it, merged into the value in effect and validated whole (quality
      // session 2026-12-13: `config set web.theme dark` and `web.theme.mode dark` both failed, the hint was a JSON edit).
      yield* fixture.service.set({ key: 'participant', value: { id: 'first', kind: 'human' } })
      const field = yield* fixture.service.set({ key: 'participant.id', value: 'me' })
      assert.deepInclude(field, { key: 'participant', value: { id: 'me', kind: 'human' } })
      const mode = yield* fixture.service.set({ key: 'web.theme.mode', value: 'dark' })
      assert.deepInclude(mode, { key: 'web.theme', previous: null, value: { mode: 'dark', name: 'default' } })
      const badMode = yield* Effect.flip(fixture.service.set({ key: 'web.theme.mode', value: 'purple' }))
      assert.strictEqual(badMode._tag, 'ConfigValueInvalid')
      // A mistyped field names the setting's real fields, never a namesake elsewhere (dogfood 2026-12-05 evening:
      // `fleet.listen.host` suggested `server.host`).
      const typo = yield* Effect.flip(fixture.service.set({ key: 'web.theme.mdoe', value: 'dark' }))
      assert.strictEqual(typo._tag, 'ConfigKeyUnknown')
      assert.includeMembers(typo._tag === 'ConfigKeyUnknown' ? [...typo.suggestions] : [], ['web.theme.mode', 'web.theme.name'])
      yield* fixture.service.unset({ key: 'web.theme' })
      yield* fixture.service.unset({ key: 'participant' })

      const unset = yield* fixture.service.unset({ key: 'runs.pollIntervalMillis' })
      assert.deepInclude(unset, { previous: 250, value: null })
      assert.isFalse(unset.effective.modified)
      assert.deepStrictEqual(yield* fixture.readJson(fixture.installationFile), {}, 'no empty objects left behind')
    }),
  )

  // Multiplayer M67 (VISION §6 item 24, D161): the chat bridge refuses a plain-http relay address to another machine when
  // it loads (M66, D159), so `config set` writing one only moved the refusal to the next boot. A write refuses it with the
  // bridge's own message; a value already in config.json stays readable and other writes still go through, so an
  // installation that has one keeps booting and keeps being configurable.
  live('a plain-http relay address to another machine is refused when written, and one already written does not block other writes', () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const refused = yield* Effect.flip(fixture.service.set({ key: 'chat-bridge.relayUrl', value: 'http://hub.example.com:7340/chat-bridge/relay' }))
      assert.strictEqual(refused._tag, 'ConfigValueInvalid')
      assert.include(refused.message, 'plain http')
      assert.include(refused.message, 'https://')
      assert.include(refused.hint, 'https://')
      assert.isFalse(yield* fixture.exists(fixture.installationFile), 'nothing written')
      const written = yield* Effect.flip(
        fixture.service.write({ document: { plugins: { builtin: { 'chat-bridge': { config: { relayUrl: 'http://10.0.0.2/chat-bridge/relay' } } } } } }),
      )
      assert.strictEqual(written._tag, 'ConfigValueInvalid', 'config.write refuses it too')
      for (const url of ['http://127.0.0.1:7385/chat-bridge/relay', 'http://localhost:7385/chat-bridge/relay', 'https://hub.example.com/chat-bridge/relay'])
        assert.strictEqual((yield* fixture.service.set({ key: 'chat-bridge.relayUrl', value: url })).value, url, `${url} is kept`)

      const old = yield* setup({
        installation: { plugins: { builtin: { 'chat-bridge': { config: { transport: 'relay', relayUrl: 'http://hub.example.com/chat-bridge/relay' } } } } },
      })
      assert.strictEqual((yield* old.service.set({ key: 'chat-bridge.routing', value: 'routed' })).value, 'routed', 'another chat-bridge key still saves')
      assert.strictEqual((yield* old.service.set({ key: 'runs.pollIntervalMillis', value: 250 })).value, 250, 'another plugin’s key still saves')
      const changed = yield* Effect.flip(old.service.set({ key: 'chat-bridge.relayUrl', value: 'http://other.example.com/chat-bridge/relay' }))
      assert.strictEqual(changed._tag, 'ConfigValueInvalid', 'a new plain-http address is still refused')
      yield* old.service.set({ key: 'chat-bridge.relayUrl', value: 'https://hub.example.com/chat-bridge/relay' })
    }),
  )

  live('the store is pluggable: the same service over the in-memory store', () =>
    Effect.gen(function* () {
      const store = yield* ConfigStores.memory([[{ scope: 'installation' }, { server: { port: 9000 } }]])
      const service = yield* makeConfigService({
        registry,
        store,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
      })
      assert.deepInclude(one((yield* service.get({ key: 'server.port' })).settings), { value: 9000, source: 'installation' })
      yield* service.set({ key: 'server.host', value: '127.0.0.2' })
      assert.deepStrictEqual(Option.getOrNull(yield* store.read({ scope: 'installation' })), { server: { port: 9000, host: '127.0.0.2' } })
    }),
  )
})

describe('diff and search', () => {
  live('the diff lists every non-default grouped by plugin; search matches every word and @modified', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ installation: { server: { port: 8080 }, plugins: { builtin: { tracing: { enabled: true } } } } })
      const diff = yield* fixture.service.diff({})
      assert.strictEqual(diff.count, 2)
      assert.deepStrictEqual(
        diff.groups.map(group => [group.plugin, group.settings.map(setting => [setting.key, setting.value, setting.default, setting.source])]),
        [
          ['runtime', [['server.port', 8080, 7340, 'installation']]],
          ['tracing', [['tracing.enabled', true, false, 'installation']]],
        ],
      )
      assert.deepStrictEqual((yield* fixture.service.diff({ plugins: ['tracing'] })).count, 1)

      const port = yield* fixture.service.search({ query: 'server port' })
      assert.strictEqual(port.hits[0]?.setting.key, 'server.port')
      assert.isTrue(
        port.hits.every(hit => hit.setting.key.startsWith('server.') || `${hit.setting.key} ${hit.setting.description}`.toLowerCase().includes('port')),
      )
      const modified = yield* fixture.service.search({ query: '@modified' })
      assert.sameMembers(
        modified.hits.map(hit => hit.setting.key),
        ['server.port', 'tracing.enabled'],
      )
      assert.strictEqual((yield* fixture.service.search({ query: 'nothing-matches-this' })).total, 0)
    }),
  )
})

describe('export and import', () => {
  live('an import refuses to write over a setting saved while it was being prepared', () =>
    Effect.gen(function* () {
      const source = yield* setup({ installation: { plugins: { load: 'once' } } })
      const document = { ...(yield* source.service.export({ keys: ['plugins.load'] })).document, secrets: ['DEMO'] }
      const saved = { server: { port: 9090 } }
      const target = yield* setup({ installation: { server: { port: 8080 } }, savedMeanwhile: saved })
      const refused = yield* Effect.flip(target.service.import({ document, apply: true, confirm: true }))
      assert.strictEqual(refused._tag, 'ConfigImportInvalid')
      assert.include(refused.message, 'changed while the import was being prepared')
      assert.deepStrictEqual(yield* target.readJson(target.installationFile), saved)
      assert.isTrue((yield* target.service.import({ document, apply: true, confirm: true })).applied)
      assert.deepStrictEqual(yield* target.readJson(target.installationFile), { ...saved, plugins: { load: 'once' } })
    }),
  )

  live('installed plugin settings are portable and equal defaults do not appear in the diff', () =>
    Effect.gen(function* () {
      const source = yield* setup({
        installation: {
          plugins: {
            builtin: { tracing: { enabled: false } },
            installed: { 'acme-tools': { config: { greeting: 'hello', token: 'secret:TEST_ALIAS', password: 'fake-credential' } } },
          },
        },
        grants: [{ id: 'acme-tools', granted: ['fs.read'] }],
        project: { plugins: { installed: { 'acme-tools': { config: { greeting: 'untrusted' } } } } },
        trusted: false,
        installed: [{ id: 'acme-tools', kind: 'installed', status: 'enabled' }],
      })
      const exported = yield* source.service.export({})
      const rows = exported.document.plugins?.installed
      assert.isTrue(Array.isArray(rows))
      if (!Array.isArray(rows)) return assert.fail('installed rows missing')
      assert.deepInclude(rows[0], {
        config: { greeting: 'hello', token: 'secret:TEST_ALIAS', password: 'secret:REDACTED_PASSWORD' },
        grant: ['fs.read'],
      })
      assert.notInclude(JSON.stringify(exported.document), 'fake-credential')
      assert.isDefined(exported.share)
      assert.include(exported.document.secrets, 'TEST_ALIAS')
      assert.strictEqual((yield* source.service.diff({})).count, 0)
      const inactive = yield* setup({ project: { plugins: { builtin: { tracing: { enabled: true } } } }, trusted: false })
      assert.strictEqual((yield* inactive.service.diff({})).count, 1)
      const trusted = yield* setup({
        installation: { plugins: { installed: { 'acme-tools': { config: { greeting: 'installation' } } } } },
        project: { plugins: { installed: { 'acme-tools': { config: { greeting: 'project' } } } } },
        installed: [{ id: 'acme-tools', kind: 'installed' }],
      })
      const projectRows = (yield* trusted.service.export({})).document.plugins?.installed
      assert.isTrue(Array.isArray(projectRows))
      if (!Array.isArray(projectRows)) return assert.fail('installed rows missing')
      assert.deepInclude(projectRows[0], { config: { greeting: 'project' } })
      const installationRows = (yield* trusted.service.export({ scopes: ['installation'] })).document.plugins?.installed
      assert.isTrue(Array.isArray(installationRows))
      if (!Array.isArray(installationRows)) return assert.fail('installed rows missing')
      assert.deepInclude(installationRows[0], { config: { greeting: 'installation' } })
    }),
  )

  // portability R1: the export carried `plugins.installed.<id>.config`, the import dropped it.
  live('an installed plugin config round-trips: previewed, applied with confirm, grants arrive pending and never granted', () =>
    Effect.gen(function* () {
      const source = yield* setup({
        installation: { plugins: { installed: { 'acme-tools': { config: { greeting: 'hello', token: 'secret:ACME_TOKEN' } } } } },
        grants: [{ id: 'acme-tools', granted: ['fs.read'] }],
        installed: [{ id: 'acme-tools', kind: 'installed', status: 'enabled', source: 'npm:@acme/tools' }],
      })
      const exported = yield* source.service.export({})
      const target = yield* setup({
        installation: { server: { port: 9999 } },
        installed: [{ id: 'acme-tools', kind: 'installed', status: 'enabled' }],
      })
      const preview = yield* target.service.import({ share: exported.share ?? '' })
      assert.deepInclude(
        preview.changes.find(change => change.key === 'acme-tools.config'),
        { plugin: 'acme-tools', scope: 'installation', action: 'set', from: null, to: { greeting: 'hello', token: 'secret:ACME_TOKEN' } },
      )
      assert.deepStrictEqual(preview.pendingGrants, [
        { id: 'acme-tools', permissions: ['fs.read'], hint: 'Grant them yourself after the import: `notre plugins enable acme-tools --grant fs.read`.' },
      ])
      assert.deepStrictEqual(preview.missingSecrets, ['ACME_TOKEN'])
      assert.deepStrictEqual(yield* target.readJson(target.installationFile), { server: { port: 9999 } }, 'a preview writes nothing')
      const applied = yield* target.service.import({ document: exported.document, apply: true, confirm: true })
      assert.isTrue(applied.applied)
      assert.deepStrictEqual(yield* target.readJson(target.installationFile), {
        server: { port: 9999 },
        plugins: { installed: { 'acme-tools': { config: { greeting: 'hello', token: 'secret:ACME_TOKEN' } } } },
      })
      const again = yield* target.service.import({ document: exported.document })
      assert.strictEqual(again.changes.find(change => change.key === 'acme-tools.config')?.action, 'unchanged')
      // A plugin this side does not have keeps today's install hint and nothing of it is written.
      const bare = yield* setup({})
      const skipped = yield* bare.service.import({ document: exported.document, apply: true, confirm: true })
      assert.isUndefined(skipped.changes.find(change => change.key === 'acme-tools.config'))
      assert.include(skipped.unknownPlugins[0]?.hint, 'notre plugins install npm:@acme/tools')
    }),
  )

  // Blind council 2026-12-06 #9: `--plugin x` still carried every installed plugin's row, config and grant.
  live('a plugin export is exact: built-in switches, installed rows and grants of the other plugins stay out', () =>
    Effect.gen(function* () {
      const source = yield* setup({
        installation: {
          plugins: {
            builtin: { tracing: { enabled: true }, runs: { config: { pollIntervalMillis: 250 } } },
            installed: { 'acme-tools': { config: { greeting: 'hello' } }, other: { config: { colour: 'red' } } },
          },
        },
        grants: [
          { id: 'acme-tools', granted: ['fs.read'] },
          { id: 'other', granted: ['net'] },
        ],
        installed: [
          { id: 'acme-tools', kind: 'installed', status: 'enabled' },
          { id: 'other', kind: 'installed', status: 'enabled' },
        ],
      })
      const runs = yield* source.service.export({ plugins: ['runs'] })
      assert.deepStrictEqual(
        runs.document.settings.map(setting => setting.key),
        ['runs.pollIntervalMillis'],
      )
      assert.deepStrictEqual(runs.document.plugins?.builtin, [])
      assert.deepStrictEqual(runs.document.plugins?.installed, [])
      const acme = yield* source.service.export({ plugins: ['acme-tools'] })
      assert.deepStrictEqual(acme.document.settings, [])
      assert.deepStrictEqual(acme.document.plugins?.installed, [
        { id: 'acme-tools', kind: 'installed', status: 'enabled', config: { greeting: 'hello' }, grant: ['fs.read'] },
      ])
      assert.notInclude(JSON.stringify(acme.document), 'red')
    }),
  )

  live('a default export names only what differs and non-built-in plugins; full: true lists everything', () =>
    Effect.gen(function* () {
      const installed = [
        { id: 'runs', kind: 'builtin', status: 'enabled' },
        { id: 'greeter', kind: 'hot', status: 'enabled' },
        { id: 'acme-tools', kind: 'installed', status: 'enabled' },
      ]
      const source = yield* setup({ installation: { plugins: { builtin: { tracing: { enabled: true } } } }, installed })
      const lean = yield* source.service.export({})
      assert.deepStrictEqual(lean.document.plugins?.builtin, [{ id: 'tracing', enabled: true, enabledByDefault: false }])
      assert.deepStrictEqual(lean.document.plugins?.installed, installed.slice(1))
      const full = yield* source.service.export({ full: true })
      assert.strictEqual(full.document.plugins?.builtin.length, registry.builtins.length)
      assert.deepStrictEqual(full.document.plugins?.installed, installed)
      assert.isBelow(lean.bytes, full.bytes)
      assert.isNotNull(lean.share, 'the lean export fits config.shareMaxBytes')
    }),
  )

  live('round trip: secrets travel as references, the preview writes nothing, apply needs confirm, the result matches', () =>
    Effect.gen(function* () {
      const source = yield* setup({
        installation: {
          server: { port: 8080, tokens: [{ token: 'secret:CLI_TOKEN', participant: { id: 'me', kind: 'human' } }] },
          secrets: { CLI_TOKEN: 'MY_TOKEN_VARIABLE' },
          plugins: { builtin: { runs: { config: { pollIntervalMillis: 250 } }, tracing: { enabled: true } } },
        },
        project: { plugins: { load: 'once' } },
      })
      const exported = yield* source.service.export({})
      assert.deepStrictEqual(exported.document.secrets, ['CLI_TOKEN'])
      assert.deepStrictEqual(exported.redacted, [])
      assert.notInclude(JSON.stringify(exported.document), 'secret-value')
      assert.sameDeepMembers(
        exported.document.settings.map(setting => [setting.key, setting.scope]),
        [
          ['server.port', 'installation'],
          ['server.tokens', 'installation'],
          ['secrets', 'installation'],
          ['runs.pollIntervalMillis', 'installation'],
          ['tracing.enabled', 'installation'],
          ['plugins.load', 'project'],
        ],
      )
      assert.deepInclude(
        exported.document.plugins?.builtin.find(entry => entry.id === 'tracing'),
        { enabled: true, enabledByDefault: false },
      )
      assert.deepStrictEqual(
        exported.document.plugins?.builtin.map(entry => entry.id),
        ['tracing'],
        'only switches that differ from their default',
      )
      assert.isTrue(exported.share?.startsWith(ConfigShare.prefix))

      const target = yield* setup({ installation: { server: { port: 9999 } } })
      const preview = yield* target.service.import({ share: exported.share ?? '' })
      assert.isFalse(preview.applied)
      assert.deepInclude(
        preview.changes.find(change => change.key === 'server.port'),
        { action: 'set', from: 9999, to: 8080, scope: 'installation' },
      )
      assert.deepStrictEqual(preview.missingSecrets, ['CLI_TOKEN'])
      assert.include(preview.hint, 'Nothing was written')
      assert.include(preview.hint, 'notre config import <file> --apply --yes')
      const installing = yield* target.service.import({ share: exported.share ?? '', install: true })
      assert.include(installing.hint, 'notre config import <file> --install --apply --yes')
      assert.deepStrictEqual(yield* target.readJson(target.installationFile), { server: { port: 9999 } }, 'a preview writes nothing')

      const unconfirmed = yield* Effect.flip(target.service.import({ document: exported.document, apply: true }))
      assert.strictEqual(unconfirmed._tag, 'ConfigConfirmationRequired')

      const applied = yield* target.service.import({ document: exported.document, apply: true, confirm: true })
      assert.isTrue(applied.applied)
      assert.isTrue(applied.restartRequired, 'plugins.load is restart-only')
      assert.strictEqual(applied.changes.find(change => change.key === 'server.port')?.apply, 'reconnect')
      const roundTrip = yield* target.service.export({})
      assert.deepStrictEqual(roundTrip.document.settings, exported.document.settings)
    }),
  )

  live('per-plugin selection, replace mode, unknown plugins with install hints, and a newer document version', () =>
    Effect.gen(function* () {
      const source = yield* setup({ installation: { server: { port: 8080 }, plugins: { builtin: { runs: { config: { pollIntervalMillis: 250 } } } } } })
      const onlyRuns = yield* source.service.export({ plugins: ['runs'], includePlugins: false })
      assert.deepStrictEqual(
        onlyRuns.document.settings.map(setting => setting.key),
        ['runs.pollIntervalMillis'],
      )
      assert.isNull(onlyRuns.document.plugins)

      const target = yield* setup({ installation: { server: { port: 9999 }, plugins: { builtin: { runs: { enabled: false } } } } })
      const document = {
        ...onlyRuns.document,
        settings: [...onlyRuns.document.settings, { key: 'acme.colour', scope: 'installation' as const, value: 'red' }],
      }
      const replaced = yield* target.service.import({ document, mode: 'replace', plugins: ['runs', 'acme'], apply: true, confirm: true })
      assert.deepStrictEqual(
        replaced.changes.map(change => [change.key, change.action]),
        [
          ['runs.pollIntervalMillis', 'set'],
          ['runs.enabled', 'unset'],
        ],
      )
      // The hint names a command that runs: `notre plugins install acme` is refused (`acme is neither a directory, a git
      // URL nor an npm package`), so it names the forms an install takes, or the source the document itself carries.
      assert.deepStrictEqual(replaced.unknownPlugins, [
        {
          id: 'acme',
          keys: ['acme.colour'],
          hint: 'acme is not installed here: install it (`notre plugins install <its directory, a git URL or npm:package>`), then import again; its settings are skipped until then.',
        },
      ])
      const sourced = {
        ...document,
        plugins: {
          builtin: [],
          directories: [],
          installed: [{ id: 'acme', name: 'Acme', version: '1.0.0', kind: 'installed', source: 'npm:@acme/plugin' }],
        },
      }
      const withSource = yield* target.service.import({ document: sourced, plugins: ['acme'] })
      assert.deepStrictEqual(
        withSource.unknownPlugins.map(plugin => plugin.hint),
        [
          "acme is not installed here: install it from the document's own source (`notre plugins install npm:@acme/plugin`), then import again; its settings are skipped until then.",
        ],
      )
      assert.deepStrictEqual(
        yield* target.readJson(target.installationFile),
        { server: { port: 9999 }, plugins: { builtin: { runs: { config: { pollIntervalMillis: 250 } } } } },
        'the other plugins are untouched',
      )

      const newer = yield* Effect.flip(target.service.import({ document: { ...onlyRuns.document, version: 2 } }))
      assert.strictEqual(newer._tag, 'ConfigImportInvalid')
      assert.include(newer.hint, 'Update NOTREcode')
      const garbled = yield* Effect.flip(target.service.import({ share: `${ConfigShare.prefix}not-gzip` }))
      assert.strictEqual(garbled._tag, 'ConfigImportInvalid')
    }),
  )

  /** A document that configures a plugin this installation does not have, installed from `source` on the other side. */
  const sourcedDocument = (source: string) => ({
    format: 'notrecode.config',
    version: 1,
    exportedAt: '2027-01-02T00:00:00Z',
    selection: { plugins: null, keys: null },
    settings: [{ key: 'acme.colour', scope: 'installation', value: 'red' }],
    plugins: { builtin: [], directories: [], installed: [{ id: 'acme', name: 'Acme', version: '1.0.0', kind: 'installed', source }] },
    secrets: [],
  })

  live('the hint of a plugin the document cannot install prints its source as one quoted word', () =>
    Effect.gen(function* () {
      const target = yield* setup({ installation: { server: { port: 9999 } } })
      const source = '/tmp/acme tools; echo hi'
      const preview = yield* target.service.import({ document: sourcedDocument(source), plugins: ['acme'] })
      assert.deepStrictEqual(
        preview.unknownPlugins.map(plugin => plugin.hint),
        [
          `acme is not installed here: install it from the document's own source (\`notre plugins install '${source}'\`), then import again; its settings are skipped until then.`,
        ],
      )
    }),
  )

  live('the hint after a failed install prints the source it could not install as one quoted word', () =>
    Effect.gen(function* () {
      const target = yield* setup({
        installation: { server: { port: 9999 } },
        sections: {
          served: operation => Effect.succeed(operation === 'plugins.install'),
          invoke: operation => Effect.fail(new SectionCallFailed({ operation, message: 'the registry is unreachable', hint: 'Retry later.' })),
        },
      })
      const source = '/tmp/acme tools; echo hi'
      const refused = yield* Effect.flip(target.service.import({ document: sourcedDocument(source), plugins: ['acme'], install: true, apply: true }))
      assert.strictEqual(refused._tag, 'ConfigImportInvalid')
      assert.strictEqual(refused.hint, `Install it yourself (\`notre plugins install '${source}'\`), then import again without install.`)
    }),
  )

  it('a value that looks like a credential is replaced by a reference and reported, references and variable names are kept', () => {
    const redacted: Array<string> = []
    const value = SecretReferences.redact(
      { apiKey: 'sk-live-1234567890', token: 'secret:CLI_TOKEN', CLI_TOKEN: 'MY_TOKEN_VARIABLE', name: 'ok' },
      'installation:models.accounts',
      redacted,
    )
    assert.deepStrictEqual(value, { apiKey: 'secret:REDACTED_APIKEY', token: 'secret:CLI_TOKEN', CLI_TOKEN: 'MY_TOKEN_VARIABLE', name: 'ok' })
    assert.deepStrictEqual(redacted, ['installation:models.accounts.apiKey'])
  })

  live('config.write replaces a scope file only when every key validates, and reports what changed', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ installation: { server: { port: 8080 } } })
      const dry = yield* fixture.service.write({ document: { server: { port: 9090 } }, dryRun: true })
      assert.deepStrictEqual(
        dry.changes.map(change => [change.key, change.from, change.to]),
        [['server.port', 8080, 9090]],
      )
      assert.deepStrictEqual(yield* fixture.readJson(fixture.installationFile), { server: { port: 8080 } })
      const unknownKey = yield* Effect.flip(fixture.service.write({ document: { serverr: {} } }))
      assert.strictEqual(unknownKey._tag, 'ConfigValueInvalid')
      const projectOnly = yield* Effect.flip(fixture.service.write({ document: { server: { port: 1 } }, scope: 'project' }))
      assert.strictEqual(projectOnly._tag, 'ConfigValueInvalid')
      assert.include(projectOnly.message, 'cannot be set by a project')
      yield* fixture.service.write({ document: { server: { port: 9090 } } })
      assert.deepStrictEqual(yield* fixture.readJson(fixture.installationFile), { server: { port: 9090 } })
    }),
  )
})

describe('config plugin in a runtime', () => {
  live(
    'the operations serve through the kernel: provenance, a write the changes stream sees, and the env layer',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-config-runtime-' })
        const home = path.join(root, 'home')
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ server: { port: 8080 } }))
        const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home, NOTRECODE_TRUST_ALL: '1' } }))
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const port = yield* kernel.invoke(configGet, { key: 'server.port' })
          assert.deepInclude(port.settings[0], { value: 8080, source: 'installation' })
          assert.deepInclude((yield* kernel.invoke(configGet, { key: 'trust.default' })).settings[0], { value: 'trusted', source: 'env' })
          const written = yield* kernel.invoke(configSet, { key: 'tracing.enabled', value: true })
          assert.isFalse(written.restartRequired)
          assert.isNotNull(written.live?.generation, 'the running runtime swapped a generation for it')
          assert.include((yield* kernel.invoke(runtimeInfo, {})).plugins.builtin, 'tracing', 'enabled without a restart')
          const heard = yield* Queue.unbounded<ConfigChange>()
          const follows = yield* Deferred.make<void>()
          yield* kernel.stream(configChanges, {}).pipe(
            onFollowing(configChanges.id, Effect.asVoid(Deferred.succeed(follows, undefined))),
            Stream.runForEach(change => Queue.offer(heard, change)),
            Effect.forkScoped,
          )
          // Written once: a subscriber that said it follows misses no change.
          yield* Deferred.await(follows)
          yield* kernel.invoke(configSet, { key: 'tracing.enabled', value: true })
          assert.deepStrictEqual(yield* Queue.take(heard), { key: 'tracing.enabled', scope: 'installation', value: true })
          // Each live write swaps a generation, which builds the config plugin again: a subscriber opened before still
          // hears the writes served by the next generations (the web page follows its settings through one stream).
          const heardKey = (key: string) =>
            Stream.fromQueue(heard).pipe(
              Stream.filter(change => change.key === key),
              Stream.runHead,
            )
          for (const value of [500, 600]) {
            const swapped = yield* kernel.invoke(configSet, { key: 'runs.pollIntervalMillis', value })
            assert.isNotNull(swapped.live?.generation, 'the write swapped a generation')
            assert.deepStrictEqual(Option.getOrUndefined(yield* heardKey('runs.pollIntervalMillis')), {
              key: 'runs.pollIntervalMillis',
              scope: 'installation',
              value,
            })
          }
          const encoded = yield* kernel.invokeEncoded('config.diff', {})
          assert.include(JSON.stringify(encoded), 'tracing.enabled')
        }).pipe(Effect.provide(local({ project: null, builtins: () => builtins, pluginLoad: 'off' }).pipe(Layer.provide(environment))))
      }),
    // Boots a local runtime with the built-in registry; measured ~1 s idle, over the 2 s default on a loaded machine.
    15_000,
  )

  live('config.undo puts back what the last set or unset replaced, in the file it wrote, and leaves a value changed since alone', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ installation: { server: { host: '0.0.0.0' } } })
      assert.strictEqual((yield* fixture.service.undo({})).undone, null)
      yield* fixture.service.set({ key: 'server.port', value: 8080 })
      yield* fixture.service.set({ key: 'backlog.enabled', value: true, scope: 'project' })
      yield* fixture.service.set({ key: 'server.port', value: 9090 })

      const last = yield* fixture.service.undo({})
      assert.deepInclude(last.undone, { key: 'server.port', scope: 'installation', value: 8080 })
      const project = yield* fixture.service.undo({ scope: 'project' })
      assert.deepInclude(project.undone, { key: 'backlog.enabled', scope: 'project', value: null })
      assert.deepStrictEqual(yield* fixture.readJson(fixture.projectFile), {})
      const first = yield* fixture.service.undo({})
      assert.deepInclude(first.undone, { key: 'server.port', value: null })
      assert.deepStrictEqual(yield* fixture.readJson(fixture.installationFile), { server: { host: '0.0.0.0' } })
      assert.strictEqual((yield* fixture.service.undo({})).undone, null, 'an undo is not itself undone')

      yield* fixture.service.set({ key: 'server.port', value: 8080 })
      yield* fixture.service.write({ document: { server: { port: 7000 } } })
      const stale = yield* Effect.flip(fixture.service.undo({}))
      assert.include(stale.message, 'changed in')
      assert.deepStrictEqual(yield* fixture.readJson(fixture.installationFile), { server: { port: 7000 } })
    }),
  )

  live('a change an agent or an automation made for a person names the agent or the automation, not the person', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({})
      const owner = { id: 'mine', kind: 'human' } as const
      const callers = [
        { id: 'agent:tuner', kind: 'agent', onBehalfOf: owner },
        { id: 'timer', kind: 'automation', onBehalfOf: { id: 'agent:tuner', kind: 'agent', onBehalfOf: owner } },
        owner,
      ] as const
      for (const [index, participant] of callers.entries())
        yield* fixture.service.set({ key: 'server.port', value: 8080 + index }).pipe(withInvocation({ participant, scope: {}, correlationId: 'history' }))

      assert.deepStrictEqual(
        (yield* fixture.service.history({})).map(entry => [entry.by, entry.onBehalfOf]),
        [
          [owner, undefined],
          [{ id: 'timer', kind: 'automation' }, owner],
          [{ id: 'agent:tuner', kind: 'agent' }, owner],
        ],
      )
    }),
  )

  live('config.history lists each change with who, where and before → after; a revert is a new change and the history stays', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ installation: { server: { host: '0.0.0.0' } } })
      yield* fixture.service.set({ key: 'server.port', value: 8080 })
      yield* fixture.service.set({ key: 'backlog.enabled', value: true, scope: 'project' })
      yield* fixture.service.set({ key: 'server.port', value: 9090 }).pipe(withInvocation(agentCaller('agent:tuner')))

      const history = yield* fixture.service.history({})
      assert.deepStrictEqual(
        history.map(entry => [entry.key, entry.scope, entry.before ?? null, entry.after ?? null, entry.by.kind, entry.via]),
        [
          ['server.port', 'installation', 8080, 9090, 'agent', 'set'],
          ['backlog.enabled', 'project', null, true, 'human', 'set'],
          ['server.port', 'installation', null, 8080, 'human', 'set'],
        ],
        'newest first, with the layer, the values on both sides and who made it',
      )
      assert.deepStrictEqual(
        (yield* fixture.service.history({ key: 'server.port' })).map(entry => entry.after),
        [9090, 8080],
      )
      assert.deepStrictEqual(
        (yield* fixture.service.history({ scope: 'project' })).map(entry => entry.key),
        ['backlog.enabled'],
      )

      const [newest, , oldest] = history
      if (newest === undefined || oldest === undefined) return assert.fail('three changes')
      assert.deepInclude(newest, { revertable: true }, 'the file still holds what the newest change left')
      assert.deepInclude(oldest, { revertable: false, current: 9090 }, 'a change whose value moved on names the value there now')
      const stale = yield* Effect.flip(fixture.service.revert({ id: oldest.id }))
      assert.include(stale.message, 'changed in', 'a change whose value moved on since is not reverted over it')

      const reverted = yield* fixture.service.revert({ id: newest.id })
      assert.deepInclude(reverted.reverted, { key: 'server.port', value: 8080 })
      assert.deepStrictEqual(yield* fixture.readJson(fixture.installationFile), { server: { host: '0.0.0.0', port: 8080 } })
      const after = yield* fixture.service.history({})
      assert.lengthOf(after, 4, 'the revert is one more change; nothing was removed')
      assert.deepInclude(after[0], { key: 'server.port', via: 'revert', revertOf: newest.id, before: 9090, after: 8080 })
      assert.strictEqual(after[1]?.revertedBy, after[0]?.id, 'the reverted change names the change that reverted it')

      // Undo takes the newest change nobody reverted yet, and keeps its own entry too.
      const undone = yield* fixture.service.undo({})
      assert.deepInclude(undone.undone, { key: 'backlog.enabled', scope: 'project', value: null })
      assert.deepInclude((yield* fixture.service.history({}))[0], { key: 'backlog.enabled', via: 'undo' })
    }),
  )

  live('the change history keeps the newest entries only', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-config-history-' })
      const history = yield* ConfigHistory.file(`${root}/config-history.json`)
      yield* Effect.forEach(
        Array.from({ length: ConfigHistory.keep + 5 }, (_, index) => index),
        index =>
          history.append({
            id: `c${index}`,
            key: 'server.port',
            scope: 'installation',
            location: 'config.json',
            after: index,
            at: index,
            by: { kind: 'human', id: 'local' },
            via: 'set',
          }),
        { discard: true },
      )
      const kept = yield* history.list
      assert.lengthOf(kept, ConfigHistory.keep)
      assert.strictEqual(kept.at(-1)?.id, `c${ConfigHistory.keep + 4}`, 'the oldest entries go first')
    }),
  )

  live(
    'a machine path never travels: one inside the home becomes <home>/…, one outside it is left out and named, and an import puts the importing home back',
    () =>
      Effect.gen(function* () {
        const source = yield* setup()
        yield* source.service.set({ key: 'plugins.directories', value: [`${source.home}/dev/plugins`, '/opt/acme/plugins', 'local/plugins'] })
        const exported = yield* source.service.export({})
        assert.deepStrictEqual(exported.document.settings.find(setting => setting.key === 'plugins.directories')?.value, [
          '<home>/dev/plugins',
          'local/plugins',
        ])
        assert.deepStrictEqual(exported.document.plugins?.directories, ['<home>/dev/plugins', 'local/plugins'])
        assert.deepStrictEqual(exported.machinePaths, ['/opt/acme/plugins'])
        assert.notInclude(JSON.stringify(exported.document), source.home)

        const target = yield* setup()
        yield* target.service.import({ document: exported.document, apply: true, confirm: true })
        assert.deepStrictEqual((yield* target.service.get({ key: 'plugins.directories' })).settings[0]?.value, [`${target.home}/dev/plugins`, 'local/plugins'])
      }),
  )
})
