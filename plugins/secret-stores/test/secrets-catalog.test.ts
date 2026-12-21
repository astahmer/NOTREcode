import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { secretsReveal, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { Clock, Effect, Layer, Redacted, Schema } from 'effect'
import { exposureOf } from '@notrecode/runtime-contracts/exposure-groups'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { local, type ProfileOptions, Runtime } from '@notrecode/runtime'
import { environment, platform, scratch } from './harness.ts'

/** The one value this installation has: it must never appear in `secrets.list`, in any form (not even its length). */
const value = 'tok-3f9a-very-secret'

/** One alias written by a plugin's config, one only mapped, and the variable that holds the value. */
const installation = {
  secrets: { UNUSED: 'NOPE_VAR' },
  plugins: { builtin: { inbox: { config: { webPush: { vapidKey: 'secret:VAPID', subject: 'mailto:n@notrecode.test' } } } } },
}

/** A broken accounts store: `accounts.list` fails with a real error, which `secrets.list` must report, not hide. */
class FixtureAccountsFailure extends Schema.TaggedError<FixtureAccountsFailure>()('FixtureAccountsFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const accountsListFixture = defineOperation({
  id: 'accounts.list',
  kind: 'query',
  description: 'A fixture accounts store that cannot be read. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Unknown),
  error: FixtureAccountsFailure,
})

const brokenAccountsPlugin = definePlugin({
  id: 'fixture-broken-accounts',
  version: '1.0.0',
  operations: [accountsListFixture],
  setup: Effect.succeed([
    contribute(accountsListFixture).impl({
      name: 'broken',
      run: () => Effect.fail(new FixtureAccountsFailure({ message: 'the account store is unreadable', hint: 'Repair or replace the store.' })),
    }),
  ]),
})

/** A plugin that resolves a reference the way a model or a tool does before it calls out. */
const resolveFixture = defineOperation({
  id: 'fixture.resolve',
  kind: 'query',
  description: 'Resolves one secret reference and answers nothing about its value. Read-only.',
  input: Schema.Struct({ reference: Schema.String }),
  output: Schema.Struct({}),
})

const resolvingPlugin = definePlugin({
  id: 'fixture-resolving',
  version: '1.0.0',
  operations: [resolveFixture],
  setup: Effect.map(Effect.service(Secrets), secrets => [
    contribute(resolveFixture).impl({ name: 'resolve', run: input => Effect.as(Effect.orDie(secrets.resolve(input.reference)), {}) }),
  ]),
})

/** One process lifetime on `home`, as an entry point runs it: `use` runs inside the runtime layer, closed when it ends. */
const session = <A, E>(options: { readonly home: string; readonly profile?: ProfileOptions; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home, NOTRECODE_SECRET_VAPID: value })))))

describe('secrets.list', () => {
  it.live(
    'names every referenced alias, its variable and whether it is set, with where it is used and never the value',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, installation)
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const output = yield* kernel.invokeEncoded('secrets.list', {})
            assert.deepStrictEqual(output, {
              problems: [],
              secrets: [
                {
                  alias: 'UNUSED',
                  variable: 'NOPE_VAR',
                  state: 'missing',
                  store: null,
                  scopes: ['global'],
                  uses: [],
                  createdAt: null,
                  updatedAt: null,
                  lastUsedAt: null,
                },
                {
                  alias: 'VAPID',
                  variable: 'NOTRECODE_SECRET_VAPID',
                  state: 'set',
                  // The environment answers first and the secret-stores plugin is off here, so the store is `env`.
                  store: 'env',
                  scopes: ['global'],
                  uses: [{ source: 'installation', where: 'plugins.builtin.inbox.config.webPush.vapidKey' }],
                  // Only the environment holds it, and listing it is not a use: no time to show.
                  createdAt: null,
                  updatedAt: null,
                  lastUsedAt: null,
                },
              ],
            })
            // A client, a log or an export only ever sees names: not the value, not its length, not a hash of it.
            const wire = JSON.stringify(output)
            assert.notInclude(wire, value)
            assert.notInclude(wire, String(value.length))
            const listed = yield* kernel.invoke(toolsList, {})
            const secret = listed.tools.find(tool => tool.operation === 'secrets.list')
            assert.isDefined(secret, 'secrets.list is exposed as a tool')
            assert.deepStrictEqual(secret?.cli?.path, ['secrets'])
            // The CLI and the palette print the alias row and each place under it (the nested `each`).
            if (secret?.render === undefined) throw new Error('secrets.list carries a render spec')
            const rendered = renderOutput({ spec: secret.render, output })
            if (rendered === undefined) throw new Error('secrets.list renders text')
            const text = rendered.lines.map(line => line.text).join('\n')
            assert.include(text, 'VAPID')
            assert.include(text, '  installation: plugins.builtin.inbox.config.webPush.vapidKey')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'an installation that references no secret says so, with the way to add one, instead of printing nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const output = yield* kernel.invokeEncoded('secrets.list', {})
            assert.deepStrictEqual(output, { secrets: [], problems: [] })
            const listed = yield* kernel.invoke(toolsList, {})
            const spec = listed.tools.find(tool => tool.operation === 'secrets.list')?.render
            if (spec === undefined) throw new Error('secrets.list carries a render spec')
            const text = (renderOutput({ spec, output })?.lines ?? []).map(line => line.text).join('\n')
            assert.include(text, 'no secret references')
            assert.include(text, 'secret:ALIAS')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'scopes each alias by the config layer that names it, and reads the project folder the caller picks',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, installation)
        yield* dirs.writeJson(`${dirs.home}/profiles/work.json`, { plugins: { builtin: { inbox: { config: { webPush: { vapidKey: 'secret:WORK' } } } } } })
        const other = `${dirs.home}/other-project`
        yield* dirs.writeJson(`${other}/.notrecode/config.json`, { server: { tokens: [{ token: 'secret:PICKED', participant: { id: 'p', kind: 'human' } }] } })
        yield* dirs.writeJson(dirs.projectFile, { server: { tokens: [{ token: 'secret:VAPID', participant: { id: 'p', kind: 'human' } }] } })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const Scoped = Schema.Struct({ secrets: Schema.Array(Schema.Struct({ alias: Schema.String, scopes: Schema.Array(Schema.String) })) })
            const scopesOf = (input: Schema.Json) =>
              Effect.map(kernel.invokeEncoded('secrets.list', input), output =>
                Object.fromEntries(Schema.decodeUnknownSync(Scoped)(output).secrets.map(entry => [entry.alias, entry.scopes])),
              )
            // Installation is global, the open project is project, a home profile is this machine's own.
            assert.deepStrictEqual(yield* scopesOf({}), { UNUSED: ['global'], VAPID: ['global', 'project'], WORK: ['local'] })
            // The folder picker: another project's references replace the open one's.
            assert.deepStrictEqual(yield* scopesOf({ project: other }), { PICKED: ['project'], UNUSED: ['global'], VAPID: ['global'], WORK: ['local'] })
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'reports a config document it cannot read and an accounts store that fails as problems, never as nothing referenced',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, installation)
        yield* dirs.writeText(`${dirs.home}/profiles/broken.json`, '{ not json')
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off', plugins: [brokenAccountsPlugin] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const output = yield* kernel.invokeEncoded('secrets.list', {})
            const report = Schema.decodeUnknownSync(
              Schema.Struct({
                secrets: Schema.Array(Schema.Struct({ alias: Schema.String })),
                problems: Schema.Array(Schema.Struct({ source: Schema.String, problem: Schema.String, hint: Schema.String })),
              }),
            )(output)
            // One broken place never hides the others: the installation's alias is still listed.
            assert.deepStrictEqual(
              report.secrets.map(entry => entry.alias),
              ['UNUSED', 'VAPID'],
            )
            assert.deepStrictEqual(
              report.problems.map(problem => problem.source),
              ['accounts', 'profile:broken'],
            )
            const [accounts, profile] = report.problems
            assert.include(accounts?.problem, 'the account store is unreadable')
            assert.strictEqual(accounts?.hint, 'Repair or replace the store.')
            assert.include(profile?.problem, 'not a JSON object')
            assert.include(profile?.hint, 'Fix the JSON syntax')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'Secrets is a panel drawn by the secret-stores island, and Settings › Secrets only links to it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, installation)
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const entries = yield* kernel.invoke(uiContributions, {})
            const panel = entries.find(entry => entry._tag === 'PanelKind' && entry.id === 'secrets')
            // `plugins/secret-stores/test/secrets.effect.test.ts` mounts the island with its reads answered.
            assert.deepInclude(panel, {
              plugin: 'secret-stores',
              title: 'Secrets',
              icon: 'key',
              source: { _tag: 'Island', module: '@notrecode/secret-stores/ui/secrets' },
            })
            const section = entries.find(entry => entry._tag === 'SettingsSection' && entry.id === 'secrets.settings')
            assert.deepInclude(section, { plugin: 'secret-stores', group: 'harness', title: 'Secrets', opens: 'secrets' })
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )
})

describe('secrets.list with the secret-stores plugin loaded', () => {
  it.live(
    'a key stored in a backend resolves, the row names that store, and doctor says where new keys land',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // Only named, never referenced: the alias is what `secrets.set` stores and the list reports. The plain file is
        // pinned as the write target, so the test never writes this machine's real keychain.
        yield* dirs.writeJson(dirs.installationFile, {
          secrets: { STORED: 'NOTRECODE_SECRET_STORED' },
          plugins: { builtin: { 'secret-stores': { config: { writeTo: 'file' } } } },
        })
        yield* session({
          home: dirs.home,
          // The bundled secret-stores built-in is on by default: this is the runtime a user gets.
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const stored = yield* kernel.invoke(secretsSet, { value: Redacted.make(value), alias: 'STORED' })
            assert.deepInclude(stored, { alias: 'STORED', reference: 'secret:STORED', store: 'file' })
            // A key stored before anything references it is still visible, so it can be rotated or removed.
            yield* kernel.invoke(secretsSet, { value: Redacted.make(value), alias: 'ORPHAN' })
            const listed = Schema.decodeUnknownSync(
              Schema.Struct({
                secrets: Schema.Array(
                  Schema.Struct({
                    alias: Schema.String,
                    variable: Schema.String,
                    state: Schema.Literals(['set', 'missing']),
                    store: Schema.NullOr(Schema.String),
                    uses: Schema.Array(Schema.Struct({ source: Schema.String, where: Schema.String })),
                  }),
                ),
              }),
            )(yield* kernel.invokeEncoded('secrets.list', {}))
            const row = listed.secrets.find(entry => entry.alias === 'STORED')
            assert.deepStrictEqual(row, { alias: 'STORED', variable: 'NOTRECODE_SECRET_STORED', state: 'set', store: 'file', uses: [] })
            assert.deepStrictEqual(
              listed.secrets.find(entry => entry.alias === 'ORPHAN'),
              { alias: 'ORPHAN', variable: 'NOTRECODE_SECRET_ORPHAN', state: 'set', store: 'file', uses: [] },
            )
            assert.notInclude(JSON.stringify(listed), value)
            // The doctor names the store a pasted key would land in, and warns while that is a plain file.
            const reported = Schema.decodeUnknownSync(
              Schema.Struct({
                findings: Schema.Array(
                  Schema.Struct({
                    check: Schema.String,
                    status: Schema.String,
                    summary: Schema.String,
                    hint: Schema.NullOr(Schema.String),
                  }),
                ),
              }),
            )(yield* kernel.invokeEncoded('installation.doctor', {}))
            const finding = reported.findings.find(each => each.check === 'secrets')
            assert.isDefined(finding, 'doctor reports a secrets finding')
            assert.strictEqual(finding.status, 'warn')
            assert.include(finding.summary, 'plain text')
            assert.include(finding.hint, 'keyring')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it.live(
    'a row says when its key was created, last replaced and last resolved, and listing it is not a use',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, {
          plugins: { builtin: { 'secret-stores': { config: { writeTo: 'file' } } } },
        })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off', plugins: [resolvingPlugin] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const Activity = Schema.Struct({
              secrets: Schema.Array(
                Schema.Struct({
                  alias: Schema.String,
                  store: Schema.NullOr(Schema.String),
                  createdAt: Schema.NullOr(Schema.Number),
                  updatedAt: Schema.NullOr(Schema.Number),
                  lastUsedAt: Schema.NullOr(Schema.Number),
                }),
              ),
            })
            const rowOf = Effect.map(kernel.invokeEncoded('secrets.list', {}), output =>
              Schema.decodeUnknownSync(Activity)(output).secrets.find(entry => entry.alias === 'STORED'),
            )
            const before = yield* Clock.currentTimeMillis
            yield* kernel.invoke(secretsSet, { value: Redacted.make(value), alias: 'STORED' })
            const created = yield* rowOf
            const after = yield* Clock.currentTimeMillis
            assert.isDefined(created)
            assert.isNotNull(created.createdAt)
            assert.isAtLeast(created.createdAt ?? 0, before)
            assert.isAtMost(created.createdAt ?? 0, after)
            assert.strictEqual(created.updatedAt, created.createdAt)
            // `secrets.list` resolved the alias to say it is set: reading the list is not a use.
            assert.isNull(created.lastUsedAt)
            yield* kernel.invoke(secretsSet, { value: Redacted.make(`${value}-2`), alias: 'STORED', replace: true })
            const replaced = yield* rowOf
            assert.strictEqual(replaced?.createdAt, created.createdAt)
            assert.isAtLeast(replaced?.updatedAt ?? 0, created.createdAt ?? 0)
            yield* kernel.invoke(resolveFixture, { reference: 'secret:STORED' })
            const used = yield* rowOf
            assert.isNotNull(used?.lastUsedAt ?? null)
            assert.isAtLeast(used?.lastUsedAt ?? 0, replaced?.updatedAt ?? 0)
            assert.strictEqual(used?.store, 'file')
            assert.notInclude(JSON.stringify(used), value)
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )
})

describe('secrets.reveal', () => {
  it.live(
    'shows the value to the person at this installation, and refuses an agent and a paired device',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, installation)
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const person = { participant: { id: 'owner', kind: 'human' } as const, scope: {}, correlationId: 'reveal-test' }
            const shown = yield* withInvocation(person)(kernel.invoke(secretsReveal, { alias: 'VAPID' }))
            // In the server the value stays Redacted: a log, a span or an error prints `<redacted>`.
            assert.strictEqual(Redacted.value(shown.value), value)
            assert.notInclude(String(shown.value), value)
            assert.strictEqual(shown.store, 'env')
            // Only the encoded answer, on its way to the person's page, carries it.
            const wire = yield* withInvocation(person)(kernel.invokeEncoded('secrets.reveal', { alias: 'VAPID' }))
            assert.deepStrictEqual(wire, { alias: 'VAPID', value, store: 'env' })
            const agent = { participant: { id: 'helper', kind: 'agent' } as const, scope: {}, correlationId: 'reveal-test' }
            const refused = yield* Effect.flip(withInvocation(agent)(kernel.invoke(secretsReveal, { alias: 'VAPID' })))
            assert.strictEqual(refused._tag, 'OperationDenied')
            assert.notInclude(JSON.stringify(refused), value)
            // A paired device or a guest holds a grant: even one naming the operation is not the owner.
            const device = yield* Effect.flip(
              withInvocation(person)(kernel.invoke(secretsReveal, { alias: 'VAPID' })).pipe(Effect.provideService(CallerGrant, new Set(['secrets.reveal']))),
            )
            assert.strictEqual(device._tag, 'OperationDenied')
            const missing = yield* Effect.flip(withInvocation(person)(kernel.invoke(secretsReveal, { alias: 'UNUSED' })))
            assert.strictEqual(missing._tag, 'SecretNotFound')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s at load 30.
    15_000,
  )

  it('is owner-only: no exposure group carries it, so no token, peer or guest reaches it', () => {
    assert.isTrue(secretsReveal.ownerOnly)
    assert.notInclude(exposureOf({ expose: ['@default', '@ui', '@admin', '@guest'], operations: [secretsReveal] }), 'secrets.reveal')
  })
})
