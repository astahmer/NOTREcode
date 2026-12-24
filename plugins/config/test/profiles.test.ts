import { LiveConfig } from '@notrecode/runtime-contracts/services'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { pluginManagerBuiltin } from '@notrecode/plugin-manager/builtin'
import { onboardingStatus, sharingStatus } from '@notrecode/plugin-manager/contracts'
import { configResolve, ConfigLayers, local, runtimeInfo, UserProfileFile, UserProfiles, distributionBuiltins } from '@notrecode/runtime'
import type { ResolvedProfile } from '@notrecode/runtime'
import { ConfigProvider, Effect, Fiber, FileSystem, Layer, Option, Path, Schema, type Scope, Schedule, Stream } from 'effect'
import { withConfigBuiltin } from '../src/builtin.ts'
import { ConfigStores, makeConfigService, SettingsCatalog } from '../src/index.ts'
import { ProfileRefused, profilesUse } from '../src/profile-contracts.ts'
import { makeProfileService } from '../src/profiles.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const builtins = withConfigBuiltin(builtinPlugins)
const registry = SettingsCatalog.make({ builtins })

const profile = (name: string, rest: Omit<UserProfileFile, 'format' | 'version' | 'name'> = {}): UserProfileFile => ({
  format: 'notrecode.profile',
  version: 1,
  name,
  ...rest,
})

interface Fixture {
  readonly installation?: object
  readonly project?: object
  readonly trusted?: boolean
  readonly env?: Readonly<Record<string, string>>
  readonly homeProfiles?: ReadonlyArray<UserProfileFile>
  readonly projectProfiles?: ReadonlyArray<UserProfileFile>
  /** The way back to solo `profiles.use minimal` takes first (M64); the plugin wires `sharing.stop` here. */
  readonly backToSolo?: Effect.Effect<void, ProfileRefused>
}

/** A home and a project on disk with their config files and profiles, and the config and profile services over them. */
const setup = (fixture: Fixture = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profiles-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
    yield* fs.makeDirectory(path.join(project, '.notrecode', 'profiles'), { recursive: true })
    if (fixture.installation !== undefined) yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(fixture.installation, null, 2))
    if (fixture.project !== undefined) yield* fs.writeFileString(path.join(project, '.notrecode', 'config.json'), JSON.stringify(fixture.project, null, 2))
    for (const each of fixture.homeProfiles ?? []) yield* fs.writeFileString(path.join(home, 'profiles', `${each.name}.json`), JSON.stringify(each, null, 2))
    for (const each of fixture.projectProfiles ?? [])
      yield* fs.writeFileString(path.join(project, '.notrecode', 'profiles', `${each.name}.json`), JSON.stringify(each, null, 2))
    const store = yield* ConfigStores.file({ home, dataDir: path.join(home, 'data') })
    const options = {
      registry,
      store,
      project,
      projectActive: () => Effect.succeed(fixture.trusted ?? true),
      env: (name: string) => fixture.env?.[name],
    }
    const config = yield* makeConfigService({ ...options, secretExists: () => Effect.succeed(false), installedPlugins: Effect.succeed(null) })

    const profiles = makeProfileService({
      ...options,
      config,
      packs: Effect.succeed(null),
      ...(fixture.backToSolo === undefined ? {} : { backToSolo: fixture.backToSolo }),
    })
    /** The runtime's own boot merge for this home and project (what `local` loads). */
    const boot = (env: Readonly<Record<string, string>> = {}, options: { readonly safe?: boolean } = {}) =>
      ConfigLayers.load({ project, includeProject: fixture.trusted ?? true, store, ...(options.safe === true ? { safe: true } : {}) }).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home, ...fixture.env, ...env } })),
      )
    return { config, profiles, boot, home, project, store }
  })

/** The part of the installation file these tests read; a key beyond it fails the read, so a whole-file comparison stays whole. */
const InstallationFile = Schema.fromJsonString(
  Schema.Struct({
    sharing: Schema.optionalKey(Schema.Boolean),
    profile: Schema.optionalKey(Schema.Struct({ default: Schema.optionalKey(Schema.String) })),
  }),
)

/** The installation file as written. */
const installationOf = (at: { readonly home: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(`${at.home}/config.json`)

    return yield* Schema.decodeUnknownEffect(InstallationFile)(text, { onExcessProperty: 'error' })
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

/** The recovery hint of a boot failure (a config read error carries none). */
const hintOf = (error: { readonly _tag: string }) => ('hint' in error && typeof error.hint === 'string' ? error.hint : '')

const sourceOf = (settings: ReadonlyArray<{ readonly key: string; readonly source: string; readonly value: Schema.Json }>, key: string) =>
  settings.find(each => each.key === key) ?? assert.fail(`no ${key}`)

describe('user profiles: layering', () => {
  it('selection: --profile / NOTRECODE_PROFILE, then the installation for this project, its default, then the project suggestion', () => {
    const installation = { profile: { default: 'mine', projects: { '/repo': 'repo-only' } } }
    const projectFile = { profile: { default: 'suggested' } }
    assert.deepStrictEqual(UserProfiles.select({ requested: 'flag', installation, project: '/repo', projectFile }), { name: 'flag', selectedBy: 'invocation' })
    assert.deepStrictEqual(UserProfiles.select({ requested: undefined, installation, project: '/repo', projectFile }), {
      name: 'repo-only',
      selectedBy: 'installation-project',
    })
    assert.deepStrictEqual(UserProfiles.select({ requested: '', installation, project: '/other', projectFile }), { name: 'mine', selectedBy: 'installation' })
    assert.deepStrictEqual(UserProfiles.select({ requested: undefined, installation: {}, project: '/repo', projectFile }), {
      name: 'suggested',
      selectedBy: 'project',
    })
    assert.isNull(UserProfiles.select({ requested: undefined, installation: {}, project: null, projectFile: {} }))
  })

  it('the distribution default profile is the bottom of the stack: installation over it, the profile over both, the project last', () => {
    const distribution = {
      document: profile('release', {
        config: { plugins: { builtin: { backlog: { enabled: true }, pools: { enabled: true } } }, approvals: { mode: 'auto-edit' } },
      }),
      file: 'packages/runtime/profiles/standard.json',
    }
    const installation = { plugins: { builtin: { backlog: { enabled: false } } } }
    const selected: ResolvedProfile = {
      active: { name: 'mine', selectedBy: 'invocation', source: 'home', file: '/p/mine.json', chain: [], builtinIds: [] },
      config: { plugins: { builtin: { pools: { enabled: false }, drafts: { enabled: true } } } },
      document: profile('mine'),
      layers: [
        { source: 'distribution', file: distribution.file },
        { source: 'home', file: '/p/mine.json' },
      ],
      accounts: [],
      contributions: [],
    }
    const overlaid = UserProfiles.overlay({ installation, distribution, profile: selected })
    assert.deepStrictEqual(overlaid.plugins?.builtin, {
      backlog: { enabled: false },
      pools: { enabled: false },
      drafts: { enabled: true },
    })
    // The distribution's own approval mode applies until something nearer sets one: a profile that sets none inherits it.
    assert.strictEqual(overlaid.approvals?.mode, 'auto-edit')
    // No profile selected: the installation still sits over the distribution. The distribution's `enabled` is the entry's
    // default (`fromDistribution`), never a layered switch, so it does not read as a person's choice.
    assert.deepStrictEqual(UserProfiles.overlay({ installation, distribution, profile: null }).plugins?.builtin, {
      backlog: { enabled: false },
    })
  })

  live('defaults → installation → profile → project → thread, at boot and in config.get provenance', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        installation: { profile: { default: 'mine' }, plugins: { builtin: { tracing: { enabled: true }, backlog: { enabled: false } } } },
        project: { plugins: { builtin: { budgets: { enabled: false } } } },
        projectProfiles: [
          profile('mine', {
            config: {
              plugins: { builtin: { backlog: { enabled: true }, budgets: { enabled: true }, 'prompt-stash': { enabled: true } } },
              approvals: { mode: 'full-access' },
            },
          }),
        ],
      })
      const booted = (yield* fixture.boot()).config
      assert.strictEqual(booted.profile?.name, 'mine')
      assert.strictEqual(booted.profile?.selectedBy, 'installation')
      // installation sets tracing; the profile flips backlog over the installation; the project turns budgets back off.
      assert.isTrue(booted.plugins.builtin['tracing']?.enabled)
      assert.isTrue(booted.plugins.builtin['backlog']?.enabled)
      assert.isFalse(booted.plugins.builtin['budgets']?.enabled)
      assert.strictEqual(booted.approvals.mode, 'full-access')

      const thread = 'thread-1'
      yield* fixture.config.set({ key: 'approvals.mode', value: 'ask', thread })
      const settings = (yield* fixture.config.get({ thread })).settings
      assert.strictEqual(sourceOf(settings, 'tracing.enabled').source, 'installation')
      assert.strictEqual(sourceOf(settings, 'backlog.enabled').source, 'profile')
      assert.strictEqual(sourceOf(settings, 'prompt-stash.enabled').source, 'profile')
      assert.deepInclude(sourceOf(settings, 'budgets.enabled'), { source: 'project', value: false })
      assert.deepInclude(sourceOf(settings, 'approvals.mode'), { source: 'thread', value: 'ask' })
      assert.strictEqual(sourceOf(settings, 'reviews.enabled').source, 'default')
      const elsewhere = (yield* fixture.config.get({ key: 'approvals.mode' })).settings
      assert.deepInclude(sourceOf(elsewhere, 'approvals.mode'), { source: 'profile', value: 'full-access' })
    }),
  )

  live('approvals: a chosen profile replaces the installation mode; a repository-suggested one may only tighten it', () =>
    Effect.gen(function* () {
      const loose = profile('loose', { config: { approvals: { mode: 'full-access' } } })
      const chosen = yield* setup({ installation: { approvals: { mode: 'ask' }, profile: { default: 'loose' } }, homeProfiles: [loose] })
      assert.strictEqual((yield* chosen.boot()).config.approvals.mode, 'full-access')
      const suggested = yield* setup({ installation: { approvals: { mode: 'ask' } }, project: { profile: { default: 'loose' } }, homeProfiles: [loose] })
      const config = (yield* suggested.boot()).config
      assert.strictEqual(config.profile?.selectedBy, 'project')
      assert.strictEqual(config.approvals.mode, 'ask')
      const get = (yield* suggested.config.get({ key: 'approvals.mode' })).settings
      assert.deepInclude(sourceOf(get, 'approvals.mode'), { value: 'ask' })
      // A project file may still tighten what a chosen profile loosened.
      const tightened = yield* setup({ installation: { profile: { default: 'loose' } }, project: { approvals: { mode: 'auto-edit' } }, homeProfiles: [loose] })
      assert.strictEqual((yield* tightened.boot()).config.approvals.mode, 'auto-edit')
    }),
  )

  live('the shipped default profile is the base layer of the boot, and profiles.list names it apart from the profiles', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        installation: { profile: { default: 'mine' } },
        homeProfiles: [profile('mine', { config: { plugins: { builtin: { backlog: { enabled: true } } } } })],
      })
      const booted = yield* fixture.boot()
      assert.deepStrictEqual(
        booted.profile?.layers.map(layer => layer.source),
        ['distribution', 'home'],
      )
      assert.strictEqual(booted.profile?.layers[0]?.file, 'packages/runtime/profiles/standard.json')
      // The profile overrides the base, and the base carries only the switches it means (its set, not one per id).
      assert.isTrue(booted.config.plugins.builtin['backlog']?.enabled)
      assert.isUndefined(booted.config.plugins.builtin['mcp'], 'the distribution names its set; it configures nothing on an entry it keeps default')
      assert.isUndefined(booted.config.plugins.builtin['presence'], 'a shipped off is not a switch in the layered config')
      assert.isFalse(builtinPlugins.find(entry => entry.id === 'presence')?.enabledByDefault, 'the shipped default keeps presence off')
      const listed = yield* fixture.profiles.list({})
      assert.deepStrictEqual([listed.base.name, listed.base.file], ['standard', 'packages/runtime/profiles/standard.json'])
      assert.notInclude(
        listed.profiles.map(row => row.name),
        listed.base.name,
        'the base is not a profile anyone switches to',
      )
    }),
  )
})

describe('user profiles: file store', () => {
  live(
    'the file store reports a profile file edited outside it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profiles-store-' })
        const home = path.join(root, 'home')
        const file = path.join(home, 'profiles', 'mine.json')
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(file, JSON.stringify(profile('mine')))
        const store = yield* ConfigStores.file({ home, dataDir: path.join(home, 'data') })
        const waiting = yield* Effect.forkScoped(Stream.runHead(store.changes), { startImmediately: true })
        const target = yield* Effect.gen(function* () {
          yield* fs.writeFileString(file, JSON.stringify(profile('mine', { config: { approvals: { mode: 'ask' } } })))

          return Option.getOrThrow(yield* Fiber.join(waiting).pipe(Effect.timeout('3 seconds')))
        }).pipe(Effect.retry({ times: 3, schedule: Schedule.spaced('200 millis') }))
        assert.deepStrictEqual(target, { scope: 'profile', name: 'mine', project: null })
      }),
    // Waits on a real file-system event: over 2 s when the whole suite saturates the CPU.
    20_000,
  )
})

describe('user profiles: decisions', () => {
  live('a committed profile never carries accounts; the same-named home profile does, and lays over it', () =>
    Effect.gen(function* () {
      const accounts = [{ provider: 'claude', name: 'claude-work' }]
      const committed = yield* setup({ projectProfiles: [profile('mine', { accounts })] })
      const refused = yield* Effect.flip(committed.boot({ NOTRECODE_PROFILE: 'mine' }))
      assert.include(refused.message, 'carries accounts')
      assert.include(hintOf(refused), '<home>/profiles/mine.json')
      assert.include(hintOf(refused), 'layers over this one')

      const split = yield* setup({
        projectProfiles: [profile('mine', { config: { plugins: { builtin: { backlog: { enabled: true } } } } })],
        homeProfiles: [profile('mine', { accounts })],
      })
      const booted = (yield* split.boot({ NOTRECODE_PROFILE: 'mine' })).config
      assert.strictEqual(booted.profile?.source, 'home')
      assert.isTrue(booted.plugins.builtin['backlog']?.enabled)
      const detail = yield* split.profiles.get({ name: 'mine' })
      assert.deepStrictEqual(detail.document.accounts, accounts)
      assert.deepStrictEqual(
        detail.layers.map(layer => layer.source),
        ['distribution', 'project', 'home'],
      )

      // Importing one into the project is refused with the same rule, before anything is written.
      const imported = yield* Effect.flip(split.profiles.import({ document: profile('shared', { accounts }), place: 'project', apply: true, confirm: true }))
      assert.strictEqual(imported._tag, 'ProfileRefused')
      assert.include(imported.message, 'cannot carry accounts')
    }),
  )

  live('a committed profile carrying a secret reference is refused; the same-named home profile carries it', () =>
    Effect.gen(function* () {
      const withSecret = { plugins: { builtin: { models: { config: { accounts: [{ id: 'work', key: 'secret:WORK_KEY' }] } } } } }
      const committed = yield* setup({ projectProfiles: [profile('mine', { config: withSecret })] })
      const refused = yield* Effect.flip(committed.boot({ NOTRECODE_PROFILE: 'mine' }))
      assert.include(refused.message, 'carries a secret reference at config.plugins.builtin.models.config.accounts.0.key')
      assert.include(hintOf(refused), '<home>/profiles/mine.json')
      assert.include(hintOf(refused), 'layers over this one')

      // The same setting in a person's own profile is where a secret reference belongs: it boots and keeps the reference.
      const home = yield* setup({ homeProfiles: [profile('mine', { config: withSecret })] })
      const booted = (yield* home.boot({ NOTRECODE_PROFILE: 'mine' })).config
      assert.strictEqual(booted.profile?.source, 'home')
      assert.deepStrictEqual(booted.plugins.builtin['models']?.config, { accounts: [{ id: 'work', key: 'secret:WORK_KEY' }] })
    }),
  )

  it('full leaves out the plugins that act on remote services on their own', () => {
    const full = UserProfiles.builtin.find(profile => profile.name === 'full') ?? assert.fail('no full profile')
    const enabled = full.config?.plugins?.builtin ?? {}
    assert.isUndefined(enabled['pr-steward'])
    assert.isUndefined(enabled['watchtower'])
    assert.isTrue(enabled['backlog']?.enabled)
    assert.isTrue(registry.builtins.some(entry => entry.id === 'pr-steward'))
    // watchtower is a CLI capability built-in, not part of this package's catalog: it must simply stay out of `full`.
  })

  live("a person's own choice beats the repository suggestion at boot and per invocation", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        installation: { profile: { default: 'mine' } },
        project: { profile: { default: 'suggested' } },
        homeProfiles: [
          profile('mine', { config: { plugins: { builtin: { budgets: { enabled: true } } } } }),
          profile('suggested', { config: { plugins: { builtin: { backlog: { enabled: true } } } } }),
          profile('flag', { config: { plugins: { builtin: { tracing: { enabled: true } } } } }),
        ],
      })
      const booted = (yield* fixture.boot()).config
      assert.deepInclude(booted.profile, { name: 'mine', selectedBy: 'installation' })
      assert.isTrue(booted.plugins.builtin['budgets']?.enabled)
      assert.isUndefined(booted.plugins.builtin['backlog'])
      const flag = (yield* fixture.boot({ NOTRECODE_PROFILE: 'flag' })).config
      assert.deepInclude(flag.profile, { name: 'flag', selectedBy: 'invocation' })
      assert.isTrue(flag.plugins.builtin['tracing']?.enabled)
      assert.isUndefined(flag.plugins.builtin['backlog'])
    }),
  )

  live('safe boot ignores the profile and the project document', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        installation: { profile: { default: 'mine' } },
        project: { plugins: { builtin: { budgets: { enabled: true } } }, profile: { default: 'mine' } },
        homeProfiles: [profile('mine', { config: { plugins: { builtin: { backlog: { enabled: true } } } } })],
      })
      const normal = (yield* fixture.boot()).config
      assert.strictEqual(normal.profile?.name, 'mine')
      assert.isTrue(normal.plugins.builtin['backlog']?.enabled)
      assert.isTrue(normal.plugins.builtin['budgets']?.enabled)
      const safe = (yield* fixture.boot({}, { safe: true })).config
      assert.isUndefined(safe.profile)
      assert.isUndefined(safe.plugins.builtin['backlog'])
      assert.isUndefined(safe.plugins.builtin['budgets'])
    }),
  )
})

describe('user profiles: selection per invocation', () => {
  live('NOTRECODE_PROFILE wins over the installation default; a name nobody has fails with the list, a stale default does not', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        installation: { profile: { default: 'bob' } },
        projectProfiles: [profile('bob', { config: { plugins: { builtin: { backlog: { enabled: true } } } } })],
      })
      assert.strictEqual((yield* fixture.boot()).config.profile?.name, 'bob')
      const minimal = (yield* fixture.boot({ NOTRECODE_PROFILE: 'minimal' })).config
      assert.deepInclude(minimal.profile, { name: 'minimal', selectedBy: 'invocation', source: 'builtin' })
      assert.isUndefined(minimal.plugins.builtin['backlog'])
      const full = (yield* fixture.boot({ NOTRECODE_PROFILE: 'full' })).config
      assert.isTrue(full.plugins.builtin['tracing']?.enabled)
      const typo = yield* Effect.flip(fixture.boot({ NOTRECODE_PROFILE: 'bobb' }))
      assert.include(typo.message, 'no profile is named bobb')
      assert.include(hintOf(typo), 'bob, full, minimal')
      const stale = yield* setup({ installation: { profile: { default: 'gone' } } })
      const config = (yield* stale.boot()).config
      assert.deepInclude(config.profile, { name: 'gone', source: 'missing' })
    }),
  )

  live('an untrusted project never lends its profiles, and says how to load them', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ trusted: false, projectProfiles: [profile('bob')] })
      const refused = yield* Effect.flip(fixture.boot({ NOTRECODE_PROFILE: 'bob' }))
      assert.include(hintOf(refused), 'is not trusted')
      assert.include(hintOf(refused), '`notre trust`')
    }),
  )
})

describe('user profiles: collaborators', () => {
  live("one collaborator's profile never leaks into another's; a same-named home profile layers over the project one", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        projectProfiles: [
          profile('mine', { config: { plugins: { builtin: { backlog: { enabled: true }, tracing: { enabled: true } } }, approvals: { mode: 'full-access' } } }),
          profile('bob', { config: { plugins: { builtin: { 'prompt-stash': { enabled: true } } } } }),
        ],
      })
      const bob = (yield* fixture.boot({ NOTRECODE_PROFILE: 'bob' })).config
      assert.isTrue(bob.plugins.builtin['prompt-stash']?.enabled)
      assert.isUndefined(bob.plugins.builtin['backlog'])
      assert.isUndefined(bob.plugins.builtin['tracing'])
      assert.strictEqual(bob.approvals.mode, 'ask')
      const mine = (yield* fixture.boot({ NOTRECODE_PROFILE: 'mine' })).config
      assert.isUndefined(mine.plugins.builtin['prompt-stash'])

      // Bob keeps a personal `bob` in his home: it lays over the project's copy, never hides it, so the committed
      // settings still apply where his home profile is silent.
      yield* fixture.profiles.create({ name: 'bob', place: 'home', enable: ['budgets'] })
      const personal = (yield* fixture.boot({ NOTRECODE_PROFILE: 'bob' })).config
      assert.strictEqual(personal.profile?.source, 'home')
      assert.isTrue(personal.plugins.builtin['budgets']?.enabled)
      assert.isTrue(personal.plugins.builtin['prompt-stash']?.enabled)
      const detail = yield* fixture.profiles.get({ name: 'bob' })
      assert.deepStrictEqual(
        detail.layers.map(layer => layer.source),
        ['distribution', 'project', 'home'],
      )
      assert.strictEqual(detail.document.name, 'bob')
      const listed = (yield* fixture.profiles.list({})).profiles.filter(row => row.name === 'bob')
      assert.deepStrictEqual(
        listed.map(row => [row.source, row.shadowed, row.enables]),
        [
          ['home', false, ['prompt-stash', 'budgets']],
          ['project', true, ['prompt-stash']],
        ],
      )

      // Removing the personal copy leaves the committed base, without the home-only switch.
      yield* fixture.profiles.remove({ name: 'bob', place: 'home' })
      const baseOnly = (yield* fixture.boot({ NOTRECODE_PROFILE: 'bob' })).config
      assert.strictEqual(baseOnly.profile?.source, 'project')
      assert.isTrue(baseOnly.plugins.builtin['prompt-stash']?.enabled)
      assert.isUndefined(baseOnly.plugins.builtin['budgets'])
    }),
  )

  live('extends applies the parent first; a cycle is refused with the loop named', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        projectProfiles: [
          profile('team', { extends: 'full', config: { plugins: { builtin: { tracing: { enabled: false } } } } }),
          profile('mine', { extends: 'team', config: { plugins: { builtin: { backlog: { enabled: false } } } } }),
          profile('loop-a', { extends: 'loop-b' }),
          profile('loop-b', { extends: 'loop-a' }),
        ],
      })
      const detail = yield* fixture.profiles.get({ name: 'mine' })
      assert.deepStrictEqual(detail.chain, ['team', 'full'])
      const builtin = detail.effective.plugins?.builtin ?? {}
      assert.isFalse(builtin['tracing']?.enabled)
      assert.isFalse(builtin['backlog']?.enabled)
      assert.isTrue(builtin['budgets']?.enabled)
      const loop = yield* Effect.flip(fixture.profiles.get({ name: 'loop-a' }))
      assert.strictEqual(loop._tag, 'ProfileUnknown')
      assert.include(loop.message, 'loop-a → loop-b → loop-a')
    }),
  )
})

describe('user profiles: operations', () => {
  live('a home profile over a same-named project copy: one active row, the committed base listed under it (r84)', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        installation: { profile: { default: 'mine' } },
        homeProfiles: [profile('mine', { config: { plugins: { builtin: { budgets: { enabled: true } } } } })],
        projectProfiles: [profile('mine', { config: { plugins: { builtin: { backlog: { enabled: true } } } } })],
      })
      const listed = (yield* fixture.profiles.list({})).profiles.filter(row => row.name === 'mine')
      assert.deepStrictEqual(
        listed.map(row => [row.source, row.shadowed, row.active]),
        [
          ['home', false, true],
          ['project', true, false],
        ],
      )
      assert.strictEqual((yield* fixture.profiles.list({})).profiles.filter(row => row.active).length, 1)
    }),
  )

  live('create, use (installation and this project), diff against the defaults and another profile, remove clears the choice', () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const reserved = yield* Effect.flip(fixture.profiles.create({ name: 'full' }))
      assert.strictEqual(reserved._tag, 'ProfileRefused')
      const created = yield* fixture.profiles.create({ name: 'mine', enable: ['backlog', 'budgets'], approvals: 'full-access', description: 'me' })
      assert.strictEqual(created.place, 'project')
      assert.deepStrictEqual(
        created.diff.map(row => [row.kind, row.key, row.value]),
        [
          ['plugin', 'budgets.enabled', true],
          ['plugin', 'backlog.enabled', true],
          ['setting', 'approvals.mode', 'full-access'],
        ],
      )
      const again = yield* Effect.flip(fixture.profiles.create({ name: 'mine' }))
      assert.include(again.message, 'already exists')
      const unknown = yield* Effect.flip(fixture.profiles.create({ name: 'x', enable: ['nope'] }))
      assert.include(unknown.message, 'no built-in plugin is named nope')

      const used = yield* fixture.profiles.use({ name: 'mine' })
      assert.deepInclude(used, { name: 'mine', previous: null, key: 'profile.default' })
      assert.strictEqual(used.active?.name, 'mine')
      assert.isTrue((yield* fixture.profiles.list({})).chosen)
      const perProject = yield* fixture.profiles.use({ name: 'minimal', thisProject: true })
      assert.strictEqual(perProject.active?.selectedBy, 'installation-project')

      const versus = yield* fixture.profiles.diff({ name: 'mine', against: 'full' })
      assert.deepInclude(
        versus.rows.find(row => row.key === 'tracing.enabled'),
        { value: false, base: true },
      )

      // An agent may not switch to a profile that changes the approval mode.
      const agent = yield* Effect.flip(fixture.profiles.use({ name: 'mine' }).pipe(withInvocation(agentCaller('agent:default', { correlationId: 'c' }))))
      assert.strictEqual(agent._tag, 'ConfigScopeRefused')

      const removed = yield* fixture.profiles.remove({ name: 'mine' })
      assert.deepStrictEqual(removed.cleared, ['profile.default'])
      assert.strictEqual((yield* fixture.boot()).config.profile?.name, 'minimal')
    }),
  )

  // M64 (D155): `minimal` is the solo set's name, so choosing it by name goes back to solo first, through the same
  // `sharing.stop` as Switch back to solo, and only then writes it; a refusal (something still shared) writes nothing.
  live('use minimal goes back to solo first, then writes the solo set by name; a refused way back writes nothing', () =>
    Effect.gen(function* () {
      const calls: Array<string> = []
      const solo = yield* setup({ installation: { sharing: true }, backToSolo: Effect.sync(() => void calls.push('sharing.stop')) })
      const used = yield* solo.profiles.use({ name: 'minimal' })
      assert.deepStrictEqual(calls, ['sharing.stop'])
      assert.deepInclude(used, { name: 'minimal', previous: null, key: 'profile.default' })
      assert.include(used.hint, 'solo')
      assert.strictEqual((yield* installationOf(solo)).profile?.default, 'minimal')

      // Another profile, or minimal for this project only, leaves sharing as it is.
      yield* solo.profiles.use({ name: 'full' })
      yield* solo.profiles.use({ name: 'minimal', thisProject: true })
      assert.deepStrictEqual(calls, ['sharing.stop'])

      const held = yield* setup({
        installation: { sharing: true },
        backToSolo: Effect.fail(new ProfileRefused({ name: 'minimal', message: 'this installation still shares: 1 public page', hint: 'Revoke it first.' })),
      })
      const refused = yield* Effect.flip(held.profiles.use({ name: 'minimal' }))
      assert.strictEqual(refused._tag, 'ProfileRefused')
      assert.include(refused.message, 'still shares')
      assert.deepStrictEqual(yield* installationOf(held), { sharing: true })
    }),
  )

  /** Owner round 35 (image 11): the active profile could only be switched away from, never edited. */
  live('update edits a stored profile in place (description, composition, plugin switches) and a rename keeps it the default', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ homeProfiles: [profile('mine', { description: 'me', config: { plugins: { builtin: { backlog: { enabled: true } } } } })] })
      yield* fixture.profiles.use({ name: 'mine' })
      const edited = yield* fixture.profiles.update({ name: 'mine', description: 'Mine at work', use: ['full'], enable: ['budgets'], inherit: ['backlog'] })
      assert.strictEqual(edited.place, 'home')
      assert.deepStrictEqual(edited.document, {
        format: 'notrecode.profile',
        version: 1,
        name: 'mine',
        description: 'Mine at work',
        use: ['full'],
        config: { plugins: { builtin: { budgets: { enabled: true } } } },
      })
      const renamed = yield* fixture.profiles.update({ name: 'mine', rename: 'mine-work' })
      assert.strictEqual(renamed.name, 'mine-work')
      assert.deepStrictEqual(
        (yield* fixture.profiles.list({})).profiles.filter(row => row.source === 'home').map(row => [row.name, row.active]),
        [['mine-work', true]],
      )
      assert.strictEqual((yield* fixture.boot()).config.profile?.name, 'mine-work')
      const builtin = yield* Effect.flip(fixture.profiles.update({ name: 'full', description: 'mine' }))
      assert.strictEqual(builtin._tag, 'ProfileRefused')
    }),
  )

  live('export → import round trip: preview writes nothing, apply needs confirm, the copy resolves to the same settings', () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      yield* fixture.profiles.create({ name: 'mine', extends: 'full', enable: ['backlog'], approvals: 'auto-edit', theme: 'light' })
      const exported = yield* fixture.profiles.export({ name: 'mine' })
      assert.isTrue(exported.share.startsWith('notreprofile1.'))
      const preview = yield* fixture.profiles.import({ share: exported.share, name: 'mine-copy', place: 'home' })
      assert.isFalse(preview.applied)
      assert.isFalse(preview.replaces)
      assert.isFalse((yield* fixture.store.listProfiles({ project: null })).includes('mine-copy'))
      const refused = yield* Effect.flip(fixture.profiles.import({ share: exported.share, name: 'mine-copy', apply: true }))
      assert.strictEqual(refused._tag, 'ConfigConfirmationRequired')
      const applied = yield* fixture.profiles.import({ share: exported.share, name: 'mine-copy', place: 'home', apply: true, confirm: true })
      assert.isTrue(applied.applied)
      const original = yield* fixture.profiles.get({ name: 'mine' })
      const copy = yield* fixture.profiles.get({ name: 'mine-copy' })
      assert.deepStrictEqual(copy.effective, original.effective)
      assert.deepStrictEqual(copy.diff, original.diff)
      assert.strictEqual(copy.document.theme, 'light')
      // The document form and a flattened (`resolved`) export carry the same settings.
      const flat = yield* fixture.profiles.export({ name: 'mine', resolved: true })
      assert.isUndefined(flat.document.extends)
      assert.deepStrictEqual(flat.document.config, original.effective)
      const garbled = yield* Effect.flip(fixture.profiles.import({ document: { format: 'notrecode.profile', version: 2, name: 'x' } }))
      assert.strictEqual(garbled._tag, 'ConfigImportInvalid')
    }),
  )
})

describe('user profiles: embedded snapshots from another installation', () => {
  live('compose a foreign overlay from a different home', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      // The source installation composes `team-default` from an ancestor it never exports.
      const source = yield* setup({
        homeProfiles: [
          profile('ancestor', { config: { plugins: { builtin: { backlog: { enabled: true } } } } }),
          profile('team-default', {
            extends: 'ancestor',
            config: { plugins: { builtin: { tracing: { enabled: true } } }, approvals: { mode: 'full-access' } },
            accounts: [{ provider: 'claude', name: 'claude-work' }],
          }),
        ],
      })
      const shared = yield* source.profiles.export({ name: 'team-default', resolved: true })
      // A resolved export is flattened: the ancestor's switches travel with it, and no parent is left to look up.
      assert.isUndefined(shared.document.extends)
      assert.isTrue(shared.document.config?.plugins?.builtin?.['backlog']?.enabled)

      // The receiver knows nothing of the source: only what the share pins, embedded under its own alias.
      const receiver = yield* setup()
      const created = yield* receiver.profiles.create({
        name: 'mine',
        place: 'home',
        imports: [`team=${shared.share}`],
        use: ['team/team-default[plugins]'],
        enable: ['budgets'],
      })
      assert.strictEqual(created.document.imports?.['team/team-default']?.name, 'team-default')

      const booted = (yield* receiver.boot({ NOTRECODE_PROFILE: 'mine' })).config
      assert.isTrue(booted.plugins.builtin['backlog']?.enabled, "the snapshot's inherited switch applies")
      assert.isTrue(booted.plugins.builtin['tracing']?.enabled)
      assert.isTrue(booted.plugins.builtin['budgets']?.enabled, 'the local override, written after the entry, wins')
      // `[plugins]` takes the switches and nothing else: the snapshot's approval mode is not inherited through it.
      assert.strictEqual(booted.approvals.mode, 'ask')

      const detail = yield* receiver.profiles.get({ name: 'mine' })
      const imported = detail.contributions.find(each => each.profile === 'team/team-default') ?? assert.fail('no qualified contribution')
      assert.deepStrictEqual([imported.source, imported.file, imported.parts, imported.via], ['home', created.file, ['plugins'], 'team/team-default[plugins]'])
      // The snapshot lives inside the receiver's own file: it is never a profile of its own, on disk or by name.
      assert.notInclude(yield* receiver.store.listProfiles({ project: null }), 'team-default')
      const unnamed = yield* Effect.flip(receiver.boot({ NOTRECODE_PROFILE: 'team-default' }))
      assert.include(unnamed.message, 'no profile is named team-default')

      // A document that names a qualified key nobody embedded says how to get one, instead of looking it up locally.
      yield* fs.writeFileString(created.file, JSON.stringify(profile('mine', { use: ['team/team-default[plugins]'] }), null, 2))
      const lost = yield* Effect.flip(receiver.boot({ NOTRECODE_PROFILE: 'mine' }))
      assert.include(lost.message, 'team/team-default')
      assert.include(lost.message, 'does not exist')
      assert.include(hintOf(lost), 'notre profiles export --resolved')
    }),
  )

  live('full-parts snapshots carry account references; the same short name may come from two origins', () =>
    Effect.gen(function* () {
      const one = yield* setup({
        homeProfiles: [
          profile('base', { config: { plugins: { builtin: { backlog: { enabled: true } } } }, accounts: [{ provider: 'claude', name: 'one-work' }] }),
        ],
      })
      const two = yield* setup({
        homeProfiles: [
          profile('base', { config: { plugins: { builtin: { tracing: { enabled: true } } } }, accounts: [{ provider: 'codex', name: 'two-work' }] }),
        ],
      })
      const strict = yield* setup({ homeProfiles: [profile('locked', { config: { approvals: { mode: 'full-access' } } })] })
      const shareOne = yield* one.profiles.export({ name: 'base' })
      const shareTwo = yield* two.profiles.export({ name: 'base' })
      const shareStrict = yield* strict.profiles.export({ name: 'locked' })

      const receiver = yield* setup()
      yield* receiver.profiles.create({
        name: 'both',
        place: 'home',
        imports: [`one=${shareOne.share}`, `two=${shareTwo.share}`],
        use: ['one/base', 'two/base'],
      })
      const booted = (yield* receiver.boot({ NOTRECODE_PROFILE: 'both' })).config
      assert.isTrue(booted.plugins.builtin['backlog']?.enabled)
      assert.isTrue(booted.plugins.builtin['tracing']?.enabled)
      const detail = yield* receiver.profiles.get({ name: 'both' })
      assert.deepStrictEqual(detail.chain, ['two/base', 'one/base'])
      // References only, inherited from both snapshots: a resolved export carries what the composition declares.
      const flattened = yield* receiver.profiles.export({ name: 'both', resolved: true })
      assert.deepStrictEqual(flattened.document.accounts, [
        { provider: 'claude', name: 'one-work' },
        { provider: 'codex', name: 'two-work' },
      ])
      assert.deepStrictEqual(flattened.references, ['claude:one-work', 'codex:two-work'])

      // The embedded entries travel with a plain (non-resolved) export, so a copy boots from them alone.
      const shipped = yield* receiver.profiles.export({ name: 'both' })
      const other = yield* setup()
      const preview = yield* other.profiles.import({ share: shipped.share, name: 'copy', place: 'home' })
      assert.isFalse(preview.applied)
      assert.notInclude(yield* other.store.listProfiles({ project: null }), 'copy')
      yield* other.profiles.import({ share: shipped.share, name: 'copy', place: 'home', apply: true, confirm: true })
      const copied = (yield* other.boot({ NOTRECODE_PROFILE: 'copy' })).config
      assert.isTrue(copied.plugins.builtin['backlog']?.enabled)
      assert.isTrue(copied.plugins.builtin['tracing']?.enabled)
      assert.notInclude(yield* other.store.listProfiles({ project: null }), 'base')

      // A qualified key nobody embedded, an unusable second import and an unused one are refused, and write nothing.
      const miss = yield* Effect.flip(receiver.profiles.create({ name: 'gone', place: 'home', imports: [`one=${shareOne.share}`], use: ['one/nope'] }))
      assert.strictEqual(miss._tag, 'ProfileRefused')
      assert.include(miss.hint, 'notre profiles export --resolved')
      const unusable = yield* Effect.flip(receiver.profiles.create({ name: 'bad', place: 'home', imports: ['one=not-a-share'], use: ['one/base'] }))
      assert.strictEqual(unusable._tag, 'ConfigImportInvalid')
      const duplicate = yield* Effect.flip(
        receiver.profiles.create({ name: 'dup', place: 'home', imports: [`one=${shareOne.share}`, `one=${shareTwo.share}`], use: ['one/base'] }),
      )
      assert.strictEqual(duplicate._tag, 'ProfileRefused')
      const unused = yield* Effect.flip(receiver.profiles.create({ name: 'loose', place: 'home', imports: [`one=${shareOne.share}`], use: ['full'] }))
      assert.strictEqual(unused._tag, 'ProfileRefused')
      for (const name of ['gone', 'bad', 'dup', 'loose']) assert.notInclude(yield* receiver.store.listProfiles({ project: null }), name)

      // A snapshot carrying a person's accounts never lands in a profile committed in a project.
      const shared = yield* Effect.flip(receiver.profiles.create({ name: 'shared', place: 'project', imports: [`one=${shareOne.share}`], use: ['one/base'] }))
      assert.strictEqual(shared._tag, 'ProfileRefused')
      assert.include(shared.message, 'imports.one/base.accounts')
      assert.notInclude(yield* receiver.store.listProfiles({ project: receiver.project }), 'shared')

      // An approval mode an embedded snapshot carries is saved by a person, and then it does apply.
      const attempt = receiver.profiles.create({ name: 'auto', place: 'home', imports: [`strict=${shareStrict.share}`], use: ['strict/locked'] })
      const agent = yield* Effect.flip(attempt.pipe(withInvocation(agentCaller('agent:default', { correlationId: 'c' }))))
      assert.strictEqual(agent._tag, 'ConfigScopeRefused')
      assert.notInclude(yield* receiver.store.listProfiles({ project: null }), 'auto')
      yield* receiver.profiles.create({ name: 'auto', place: 'home', imports: [`strict=${shareStrict.share}`], use: ['strict/locked'] })
      assert.strictEqual((yield* receiver.boot({ NOTRECODE_PROFILE: 'auto' })).config.approvals.mode, 'full-access')
    }),
  )
})

// Each case boots only the built-ins it switches or calls; the catalog its settings and profiles resolve against stays whole.
describe('user profiles in a runtime', () => {
  live(
    'config.resolve names the profile as the source of a value it set',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profiles-resolve-' })
        const home = path.join(root, 'home')
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'profiles', 'mine.json'),
          JSON.stringify(profile('mine', { config: { plugins: { builtin: { backlog: { enabled: true } } }, approvals: { mode: 'full-access' } } })),
        )
        const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home, NOTRECODE_PROFILE: 'mine' } }))
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const backlog = yield* kernel.invoke(configResolve, { key: 'backlog.enabled' })
          assert.deepInclude(backlog, { value: true, source: 'profile' })
          const approvals = yield* kernel.invoke(configResolve, { key: 'approvals.mode' })
          assert.deepInclude(approvals, { value: 'full-access', source: 'profile' })
          const tracing = yield* kernel.invoke(configResolve, { key: 'tracing.enabled' })
          assert.strictEqual(tracing.source, 'default')
        }).pipe(Effect.provide(local({ project: null, builtins: () => builtins, pluginLoad: 'off', onlyBuiltins: [] }).pipe(Layer.provide(environment))))
      }),
    // Boots a local runtime on SQLite.
    10_000,
  )

  live(
    'a profile file edited in an editor applies to the running runtime through the watcher',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profiles-watch-' })
        const home = path.join(root, 'home')
        const profileFile = path.join(home, 'profiles', 'mine.json')
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(profileFile, JSON.stringify(profile('mine')))
        const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home, NOTRECODE_PROFILE: 'mine' } }))
        yield* Effect.gen(function* () {
          const live = yield* LiveConfig
          const kernel = yield* Kernel
          assert.notInclude((yield* kernel.invoke(runtimeInfo, {})).plugins.builtin, 'backlog')
          // A real file-system watcher: retry the edit a few times in case the OS watcher is not registered yet, and
          // wait on the applied generation itself rather than on a sleep.
          const waiting = yield* Effect.forkScoped(Stream.runHead(live.applied), { startImmediately: true })
          const applied = yield* Effect.gen(function* () {
            yield* fs.writeFileString(profileFile, JSON.stringify(profile('mine', { config: { plugins: { builtin: { backlog: { enabled: true } } } } })))

            return Option.getOrThrow(yield* Fiber.join(waiting).pipe(Effect.timeout('3 seconds')))
          }).pipe(Effect.retry({ times: 3, schedule: Schedule.spaced('200 millis') }))
          assert.include(applied.changed, 'plugins.builtin.backlog')
          assert.include((yield* kernel.invoke(runtimeInfo, {})).plugins.builtin, 'backlog')
        }).pipe(
          Effect.provide(
            local({ project: null, builtins: () => builtins, pluginLoad: 'off', onlyBuiltins: ['backlog'], watchConfig: true }).pipe(
              Layer.provide(environment),
            ),
          ),
        )
      }),
    // Boots a local runtime and waits on a real file-system event: over 2 s when the suite saturates the CPU.
    25_000,
  )

  live(
    'a profile switches built-ins at boot; ids this entry point does not ship are skipped, not fatal',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profiles-runtime-' })
        const home = path.join(root, 'home')
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'profiles', 'mine.json'),
          JSON.stringify(profile('mine', { config: { plugins: { builtin: { backlog: { enabled: true }, 'not-shipped-here': { enabled: true } } } } })),
        )
        const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home, NOTRECODE_PROFILE: 'mine' } }))
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const info = yield* kernel.invoke(runtimeInfo, {})
          assert.include(info.plugins.builtin, 'backlog')
          const listed = yield* kernel.invokeEncoded('profiles.list', {})
          assert.include(JSON.stringify(listed), '"selectedBy":"invocation"')
        }).pipe(
          Effect.provide(
            local({ project: null, builtins: () => builtins, pluginLoad: 'off', onlyBuiltins: ['backlog', 'config'] }).pipe(Layer.provide(environment)),
          ),
        )
      }),
    // Boots a local runtime on SQLite.
    10_000,
  )
})

// portability R4: a profile that changes only the theme, the layout or the plugin set showed no difference.
describe('profiles.diff kinds', () => {
  live('theme, layout and plugin switches are rows of their own kind, against the defaults and against another profile', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        homeProfiles: [
          profile('light', { theme: 'neutral', layout: 'Review', config: { plugins: { builtin: { tracing: { enabled: true } } } } }),
          profile('dark', { theme: 'dracula', layout: 'Review' }),
        ],
      })
      const versus = yield* fixture.profiles.diff({ name: 'light', against: 'dark' })
      assert.deepStrictEqual(
        versus.rows.map(row => [row.kind, row.key, row.value, row.base]),
        [
          ['plugin', 'tracing.enabled', true, false],
          ['theme', 'theme', 'neutral', 'dracula'],
        ],
      )
      assert.strictEqual(versus.count, 2)
      const alone = yield* fixture.profiles.diff({ name: 'dark' })
      assert.deepStrictEqual(
        alone.rows.map(row => [row.kind, row.key, row.value, row.base, row.baseSource]),
        [
          ['theme', 'theme', 'dracula', null, 'default'],
          ['layout', 'layout', 'Review', null, 'default'],
        ],
      )
    }),
  )
})

// Blind council 2026-12-06 #11: a profile export skipped the scrub every config export runs.
describe('profiles.export scrub', () => {
  live('a credential pasted into a profile leaves only as a secret: reference, own or resolved, and is reported', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        homeProfiles: [
          profile('leaky', {
            config: { plugins: { installed: { acme: { config: { token: 'sk-live-1234567890abcdefghij', name: 'ok', key: 'secret:ACME' } } } } },
          }),
        ],
      })
      for (const resolved of [false, true]) {
        const exported = yield* fixture.profiles.export({ name: 'leaky', resolved })
        assert.notInclude(JSON.stringify(exported.document), 'sk-live-1234567890abcdefghij')
        assert.notInclude(exported.share, 'sk-live')
        assert.deepStrictEqual(exported.redacted, ['profile:leaky.config.plugins.installed.acme.config.token'])
        assert.include(JSON.stringify(exported.document), 'secret:REDACTED_TOKEN')
        assert.include(exported.references, 'secret:ACME')
      }
    }),
  )

  live('a write the active profile masks says so, `profile` writes that profile, and a built-in one refuses with how to make one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const fixture = yield* setup({
        installation: { profile: { default: 'mine' } },
        homeProfiles: [profile('mine', { description: 'Mine.', config: { plugins: { builtin: { backlog: { enabled: true } } } } })],
      })
      const masked = yield* fixture.config.set({ key: 'backlog.enabled', value: false, scope: 'installation' })
      assert.strictEqual(masked.scope, 'installation')
      assert.deepInclude(masked.effective, { source: 'profile', value: true })
      assert.include(masked.note, 'the mine profile sets it to true')
      assert.include(masked.note, '--scope profile')

      const there = yield* fixture.config.set({ key: 'backlog.enabled', value: false, scope: 'profile' })
      assert.strictEqual(there.scope, 'profile')
      assert.strictEqual(there.location, path.join(fixture.home, 'profiles', 'mine.json'))
      assert.deepInclude(there.effective, { source: 'profile', value: false })
      assert.isNull(there.note)
      const stored = Schema.decodeUnknownSync(Schema.fromJsonString(UserProfileFile))(yield* fs.readFileString(there.location))
      assert.deepInclude(stored, { name: 'mine', description: 'Mine.', config: { plugins: { builtin: { backlog: { enabled: false } } } } })

      const unset = yield* fixture.config.unset({ key: 'backlog.enabled', scope: 'profile' })
      assert.deepInclude(unset.effective, { source: 'installation', value: false })

      const builtin = yield* setup({ installation: { profile: { default: 'minimal' } } })
      const refused = yield* Effect.flip(builtin.config.set({ key: 'backlog.enabled', value: true, scope: 'profile' }))
      assert.strictEqual(refused._tag, 'ConfigScopeRefused')
      assert.include(refused.message, 'minimal is a built-in profile')
      assert.include(refused.hint, 'notre profiles create <name> --extends minimal')
      const none = yield* setup()
      const nothing = yield* Effect.flip(none.config.set({ key: 'backlog.enabled', value: true, scope: 'profile' }))
      assert.include(nothing.message, 'no profile is active')
    }),
  )

  live('an unscoped write lands where it wins: the layer that sets it, else the active profile for portable keys and the installation for machine ones', () =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        installation: { profile: { default: 'mine' }, plugins: { builtin: { reviews: { enabled: false } } } },
        homeProfiles: [profile('mine')],
      })
      const scopeOf = (key: string) => Effect.map(fixture.config.schema({ key }), answer => answer.plugins[0]?.settings[0]?.saves)
      assert.strictEqual(yield* scopeOf('backlog.enabled'), 'profile')
      assert.strictEqual(yield* scopeOf('approvals.mode'), 'profile')
      assert.strictEqual(yield* scopeOf('plugins.load'), 'installation')
      assert.strictEqual(yield* scopeOf('server.port'), 'installation')
      assert.strictEqual(yield* scopeOf('web.theme'), 'installation', 'a built-in declares its machine fields')
      assert.strictEqual(yield* scopeOf('paired-servers.servers'), 'installation')
      assert.strictEqual(yield* scopeOf('web.toolCalls'), 'profile')

      assert.strictEqual((yield* fixture.config.set({ key: 'backlog.enabled', value: true })).scope, 'profile')
      assert.strictEqual((yield* fixture.config.set({ key: 'plugins.load', value: 'once' })).scope, 'installation')
      const already = yield* fixture.config.set({ key: 'reviews.enabled', value: true })
      assert.strictEqual(already.scope, 'installation', 'the installation already sets it')
      assert.isNull(already.note)
      assert.strictEqual((yield* fixture.config.set({ key: 'backlog.enabled', value: false, scope: 'installation' })).scope, 'installation')

      const builtin = yield* setup({ installation: { profile: { default: 'minimal' } } })
      assert.strictEqual((yield* builtin.config.set({ key: 'backlog.enabled', value: true })).scope, 'installation', 'a built-in profile is never written')
    }),
  )
})

/** The distribution's built-ins with this plugin and the plugin manager, as `notre` composes them. */
const withManager = [...builtins, pluginManagerBuiltin]

const soloOwner = withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'profiles-solo' })

/**
 * `minimal` chosen by name (multiplayer M64, D155): the solo set is `minimal`, so `notre profiles use minimal` on a home
 * that shares is the way back to solo. It goes through the plugin manager's `sharing.stop`, the same write Switch back to
 * solo makes, then names the profile; `sharing.status` reads solo on minimal. Kept in this file rather than its own: a
 * runtime boot loads the transport, and the fan-in guard counts each test file that does.
 */
describe('profiles.use minimal in a runtime', () => {
  it.live(
    'on a home that shares, profiles.use minimal turns sharing off through sharing.stop, then writes minimal',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profiles-solo-' })
        const home = path.join(root, 'home')
        const file = path.join(home, 'config.json')
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.writeFileString(file, JSON.stringify({ sharing: true }))
        const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.strictEqual((yield* kernel.invoke(sharingStatus, {})).mode, 'shared')
          const used = yield* kernel.invoke(profilesUse, { name: 'minimal' }).pipe(soloOwner)
          assert.deepInclude(used, { name: 'minimal', previous: null, key: 'profile.default' })
          assert.include(used.hint, 'solo set')
          const solo = yield* kernel.invoke(sharingStatus, {})
          assert.deepStrictEqual([solo.on, solo.mode, solo.profile], [false, 'solo', 'minimal'])
          // Already solo: choosing it again writes nothing more and stops nothing.
          yield* kernel.invoke(profilesUse, { name: 'minimal' }).pipe(soloOwner)
        }).pipe(
          Effect.provide(
            local({ project: null, builtins: () => withManager, pluginLoad: 'off', onlyBuiltins: ['config', 'plugin-manager'] }).pipe(
              Layer.provide(environment),
            ),
          ),
        )
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(file)), { sharing: false, profile: { default: 'minimal' } })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots a local runtime, twice swapped live: seconds on a loaded machine.
    30_000,
  )

  // M64 review: setup's Pick a profile step defaults to minimal, and `notre setup --yes` runs it on a home that never chose
  // one. Since minimal is the way back to solo, that run would turn sharing off unasked (or fail on a home with a team), so
  // a home that shares has its set already, and setup counts the step settled instead of offering minimal.
  it.live(
    'setup never offers minimal to a home that shares: its Pick a profile step is settled by sharing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profiles-setup-' })
        const home = path.join(root, 'home')
        const file = path.join(home, 'config.json')
        yield* fs.makeDirectory(home, { recursive: true })
        const stepOf = (sharing: boolean) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(file, JSON.stringify({ sharing }))
            const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))
            return yield* Effect.gen(function* () {
              const kernel = yield* Kernel
              const report = yield* kernel.invoke(onboardingStatus, { plugin: 'config' }).pipe(soloOwner)

              return report.steps.find(step => step.id === 'profile')?.status
            }).pipe(
              Effect.provide(
                local({ project: null, builtins: () => withManager, pluginLoad: 'off', onlyBuiltins: ['config', 'plugin-manager'] }).pipe(
                  Layer.provide(environment),
                ),
              ),
            )
          })
        assert.strictEqual(yield* stepOf(true), 'done', 'a shared home is not offered the solo set')
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(file)), { sharing: true })
        assert.strictEqual(yield* stepOf(false), 'todo', 'a solo home that never chose a profile is still asked')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
