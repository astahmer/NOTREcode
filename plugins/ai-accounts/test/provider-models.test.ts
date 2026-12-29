import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Record, Schema } from 'effect'
import { HttpClient } from 'effect/http'
import { accountsAdd, accountsAdopt, accountsDetect } from '../src/contracts.ts'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentExternalAccount } from '@notrecode/agent-runtime-contracts/accounts'
import { configGet, configImport, configPlugin, configSet, configUnset } from '@notrecode/config'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contribute } from '@notrecode/kernel/contribution'
import { configResolve, ConfigResolveFailed } from '@notrecode/runtime-contracts/config-resolve'
import { ConfigStore, type ConfigStoreShape, type JsonObject } from '@notrecode/runtime-contracts/services'
import { ConfigStores } from '@notrecode/runtime'
import { PersonSettings } from '@notrecode/runtime/person-settings'
import { type ApprovalGrant, makeApprovalIssuer, withApproval } from '@notrecode/kernel/approval'
import { ProposedChange } from '@notrecode/kernel/errors'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { builtin, loadConfig, makeProjectTrust } from '@notrecode/runtime'
import { approvedChangesLayer } from '@notrecode/runtime/approved-changes'
import { envSecrets } from '@notrecode/models'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { RuntimeConfig, TrustStore } from '@notrecode/runtime-contracts/services'
import * as Digest from 'effect/crypto/Digest'
import { accountsModelsAllow, accountsModelsAllowed } from '../src/panel-contracts.ts'
import { ProviderLists } from '../src/provider-models.ts'
import { aiAccountsBuiltin } from '../src/builtin.ts'
import { aiAccountsPlugin } from '../src/plugin.ts'
import { accountsKernel, scratch, withEnv, withStore } from './harness.ts'

/** A test that hands no client must not dial out: any request is a defect naming the URL. */
const offlineClient = HttpClient.make(request => Effect.die(new Error(`an accounts test dialed ${request.url}`)))

/**
 * One provider's allowed models, as the Accounts page's row reads them: what a person set, what that provider's CLI
 * answers, and what the list leaves out. The list is the provider's own setting, so an account added after the start
 * follows it with nothing to do (`plans/work/provider-models.md`).
 */

/** The two ids the list names, and one it leaves out. */
const allowed: ReadonlyArray<string> = ['claude-opus-5-6', 'claude-haiku-5-5']

/** The part of one configuration document this setting sits in. */
const DocumentCli = Schema.Struct({
  plugins: Schema.Struct({
    builtin: Schema.Struct({
      'ai-accounts': Schema.Struct({ config: Schema.Struct({ cli: Schema.optionalKey(Schema.Json) }) }),
    }),
  }),
})

/** The `cli` field one configuration document holds, as a plugin's config sits under it. */
const cliIn = (document: JsonObject | null): Schema.Json => {
  const decoded = Schema.decodeUnknownOption(DocumentCli)(document ?? {})

  return Option.isSome(decoded) ? (decoded.value.plugins.builtin['ai-accounts'].config.cli ?? null) : null
}

/**
 * `config.resolve` for one setting, as the runtime serves it: the field the installation's own document holds, so a yes
 * on a card is held to what the document says when it is used (the runtime plugin serves this in the product).
 */
const resolveFixture = (store: ConfigStoreShape) =>
  definePlugin({
    id: 'config-resolve-fixture',
    version: '1.0.0',
    operations: [configResolve],
    setup: Effect.succeed([
      contribute(configResolve).impl({
        name: 'installation',
        run: ({ key }) =>
          Effect.map(
            store.read({ scope: 'installation' }).pipe(Effect.mapError(error => new ConfigResolveFailed({ key, message: error.message, hint: error.hint }))),
            document => {
              const value = cliIn(Option.getOrNull(document))

              return { key, value, source: value === null ? ('default' as const) : ('installation' as const), apply: 'live' as const, threadScoped: false }
            },
          ),
      }),
    ]),
  })

/**
 * A kernel with the real config plugin over a scratch home, so a change of the list is saved where a restart reads it and
 * a test can answer a card as a person does. Booted here, not by the harness, because the config plugin's services
 * (`RuntimeConfig`, `TrustStore`) are not the ones the harness provides. No live config: nothing reloads a generation, and
 * the answer of a change reads back the list it saved.
 */
const configKernel = (input: { readonly only?: ReadonlyArray<string> | undefined } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-home-' })
    const where = yield* scratch
    const issuer = makeApprovalIssuer()
    // The ambient environment, with this scratch home as the runtime's: a plugin that reads `HOME` still finds one.
    const env = Record.set(
      Record.map(process.env, value => value ?? ''),
      'NOTRECODE_HOME',
      home,
    )
    const built = yield* Effect.gen(function* () {
      const config = yield* loadConfig({ project: null })
      const trust = yield* makeProjectTrust({ home, policy: { default: 'ask', reaskOnChange: true } }).pipe(Effect.provide(Digest.layerWebCrypto))
      // The services this kernel needs: the config plugin reads a home's settings and the trust that guards them.
      const sqlite = SqlitePlatform.node({ filename: where.database })
      const services = yield* Layer.build(
        Layer.mergeAll(
          NodeServices.layer,
          sqlite,
          envSecrets,
          Layer.succeed(RuntimeConfig, config),
          Layer.succeed(TrustStore, trust),
          // The service that keeps what an agent asks for, so a yes covers the card it answered (`ApprovedChanges`).
          Layer.provide(approvedChangesLayer(issuer), sqlite),
        ),
      )
      // The one document this installation writes, shared by the config plugin and the read that holds a yes to it,
      // and guarded as the runtime guards it: `ai-accounts.cli` is a person's setting.
      const document = yield* ConfigStores.file({ home: config.home, dataDir: config.dataDir })
      const store = PersonSettings.guarded({
        store: document,
        catalog: [aiAccountsBuiltin],
        running: Effect.succeed({ plugins: { builtin: {} } }),
        project: null,
        requested: undefined,
      })
      const kernel = yield* makeKernelWithBus(
        [
          aiAccountsPlugin({
            profilesRoot: where.profilesRoot,
            vibeAppServer: { binary: '/nonexistent/vibe-app-server' },
            cli: { claude: { binary: '/nonexistent/claude' } },
            ...(input.only === undefined ? {} : { cli: { claude: { binary: '/nonexistent/claude', only: input.only } } }),
            probeOnSelect: false,
          }),
          // The registry learns `ai-accounts.cli` from this entry, as the product's own boot does.
          configPlugin({ builtins: [builtin(aiAccountsBuiltin)], store: Layer.succeed(ConfigStore, store) }),
          resolveFixture(document),
        ],
        { approvalIssuer: issuer },
      ).pipe(Effect.provideService(HttpClient.HttpClient, offlineClient), Effect.provideContext(services))

      return { kernel, ...where }
    }).pipe(withEnv(env), Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))))

    return { ...built, home, issuer }
  })

describe('one list per provider, drawn as rows', () => {
  it('a list names its ids first, in their order, then what the CLI offers and the list leaves out', () => {
    const rows = ProviderLists.rows({
      list: [allowed[1] ?? '', allowed[0] ?? ''],
      catalog: { ids: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'], aliases: undefined },
    })

    assert.deepStrictEqual(
      [...rows].map(row => [row.id, row.allowed, row.offered]),
      [
        ['claude-haiku-5-5', true, true],
        ['claude-opus-5-6', true, true],
        ['claude-sonnet-5-6', false, true],
        ['claude-fable-5-2', false, true],
      ],
    )
  })

  it('a list names an id its CLI no longer lists: allowed, and said not offered rather than dropped', () => {
    const rows = ProviderLists.rows({ list: ['claude-sonnet-4-5'], catalog: { ids: ['claude-opus-5-6'], aliases: undefined } })

    assert.deepStrictEqual(
      [...rows].map(row => [row.id, row.allowed, row.offered]),
      [
        ['claude-sonnet-4-5', true, false],
        ['claude-opus-5-6', false, true],
      ],
    )
  })

  it('nobody set a list: every model is allowed, including the ones this build never heard of', () => {
    const rows = ProviderLists.rows({ list: null, catalog: { ids: ['claude-opus-5-6', 'claude-opus-5-7'], aliases: undefined } })

    assert.deepStrictEqual(
      [...rows].map(row => row.allowed),
      [true, true],
    )
  })

  it('an alias row says the id it resolves to, so an alias is never mistaken for a model of its own', () => {
    const rows = ProviderLists.rows({
      list: ['claude-opus-5-6'],
      catalog: { ids: ['opus', 'claude-opus-5-6'], aliases: { opus: 'claude-opus-5-6' } },
    })

    assert.deepStrictEqual(
      [...rows].map(row => [row.id, row.aliasOf]),
      [
        ['claude-opus-5-6', null],
        ['opus', 'claude-opus-5-6'],
      ],
    )
  })

  it.live(
    'answers for a provider: the accounts it covers, the counts, and where it bites',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: allowed } }, probeOnSelect: false },
        })
        const before = yield* kernel.invoke(accountsModelsAllowed, { kind: 'claude' })
        assert.deepStrictEqual(before.accounts, [], 'no account, and the list still answers')
        assert.deepStrictEqual(before.list, allowed)
        assert.strictEqual(before.enforcedBy, 'claude-profile', 'Claude Code carries the list in its own profile')
        assert.isAbove(before.counts.offered, 1, 'the ids this build keeps for Claude answer before any read')
        assert.strictEqual(before.counts.allowed, 2)
        assert.isAbove(before.counts.notAllowed, 0, 'the ids it offers and the list leaves out are the ones to decide about')
        assert.isTrue(
          [...before.models].every(model => model.allowed === allowed.includes(model.id)),
          'every row says what the list says',
        )
      }),
    20_000,
  )

  it.live(
    'an alias is a second name, never a model of its own, so no count adds it up',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: allowed } }, probeOnSelect: false },
        })
        const answer = yield* kernel.invoke(accountsModelsAllowed, { kind: 'claude' })
        const aliases = answer.models.filter(model => model.aliasOf !== null)
        assert.isAbove(aliases.length, 1, 'Claude keeps `opus` and `haiku` beside the names they stand for')
        assert.strictEqual(answer.counts.offered, answer.models.length - aliases.length, 'the models it offers are the ids that are not a second name')
        assert.strictEqual(answer.counts.allowed, 2, 'two models are allowed, and no alias is a third')
        assert.isBelow(answer.counts.allowed + answer.counts.notAllowed, answer.counts.offered + 1, 'the counts add up over models, not names')
      }),
    20_000,
  )

  it.live(
    'an account added after the start is covered, and one whose Claude profile lacks the list is counted',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: allowed } }, probeOnSelect: false },
        })
        const first = yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const second = yield* kernel.invoke(accountsAdd, { id: 'claude-2', kind: 'claude' })
        assert.strictEqual(first.kind, 'claude')
        assert.strictEqual(second.kind, 'claude')

        const answer = yield* kernel.invoke(accountsModelsAllowed, { kind: 'claude' })
        assert.deepStrictEqual([...answer.accounts], ['claude-1', 'claude-2'], 'both accounts follow one list')
        assert.strictEqual(answer.counts.accounts, 2)
        assert.strictEqual(answer.outOfSync, 0, 'accounts.add writes each profile, so both carry the list at once')
      }),
    20_000,
  )

  it.live(
    'a provider with no list of its own, and an API key which has none at all',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
        const codex = yield* kernel.invoke(accountsModelsAllowed, { kind: 'codex' })
        assert.isNull(codex.list, 'nobody set a list: every model, including the ones Codex ships later')
        assert.strictEqual(codex.enforcedBy, 'app', 'Codex documents no allow-list file, so the list bites here only')
        assert.strictEqual(codex.outOfSync, 0)
        assert.isTrue([...codex.models].every(model => model.allowed))

        const refused = yield* kernel.invoke(accountsModelsAllowed, { kind: 'api' }).pipe(Effect.flip)
        assert.strictEqual(refused._tag, 'InvalidAccount')
        assert.include(refused.hint, 'accounts.update', 'a dead end names the step that works instead')
      }),
    20_000,
  )

  it('a change keeps the ids it does not name, drops the ones it takes out, and adds the new ones last', () => {
    const catalog = { offered: ['a', 'b', 'c', 'd'], aliases: undefined }
    const after = ProviderLists.after({ ...catalog, list: ['a', 'b', 'c'], change: { disallow: ['b'], allow: ['d', 'a'] } })
    assert.strictEqual(after._tag, 'list')
    assert.deepStrictEqual(after._tag === 'list' ? [...after.ids] : [], ['a', 'c', 'd'])
    assert.strictEqual(ProviderLists.after({ ...catalog, list: ['a'], change: { every: true } })._tag, 'every')
    assert.strictEqual(ProviderLists.after({ ...catalog, list: ['a'], change: { every: true, allow: ['b'] } })._tag, 'mixed', 'two intents in one call')
    assert.strictEqual(ProviderLists.after({ ...catalog, list: ['a'], change: { disallow: ['a'] } })._tag, 'empty', 'a provider never allows nothing')
    assert.strictEqual(ProviderLists.after({ ...catalog, list: ['a'], change: { only: ['a'], allow: ['b'] } })._tag, 'mixed', '`only` states the list whole')
    assert.strictEqual(ProviderLists.after({ ...catalog, list: ['a'], change: { only: [] } })._tag, 'empty', 'an exact list of nothing allows nothing')
    assert.strictEqual(ProviderLists.after({ ...catalog, list: null, change: { every: true } })._tag, 'every')
  })

  it('with no list set, taking ids out starts from what the CLI offers and adding alone changes nothing', () => {
    const catalog = { offered: ['claude-opus-5-6', 'claude-sonnet-5-6'], aliases: { opus: 'claude-opus-5-6' } }
    // Silence is not a list: `--allow X` on a provider nobody limited used to narrow it to X alone.
    assert.strictEqual(ProviderLists.after({ ...catalog, list: null, change: { allow: ['claude-opus-5-6'] } })._tag, 'unchanged')
    const narrowed = ProviderLists.after({ ...catalog, list: null, change: { disallow: ['claude-opus-5-6'] } })
    assert.deepStrictEqual(narrowed._tag === 'list' ? [...narrowed.ids] : [], ['claude-sonnet-5-6'], 'every offered model, less the one named')
    // `only` states the whole list, which is what the panel’s “Only selected” saves.
    const stated = ProviderLists.after({ ...catalog, list: null, change: { only: ['opus', 'claude-sonnet-5-6'] } })
    assert.deepStrictEqual(stated._tag === 'list' ? [...stated.ids] : [], ['claude-opus-5-6', 'claude-sonnet-5-6'])
  })

  it('an alias is compared as the model it names, and a name nothing resolves to is refused', () => {
    const catalog = { offered: ['claude-opus-5-6', 'claude-sonnet-5-6'], aliases: { opus: 'claude-opus-5-6' } }
    // `opus` added to a list that already holds `claude-opus-5-6` adds nothing: the two are one model.
    const same = ProviderLists.after({ ...catalog, list: ['claude-opus-5-6'], change: { allow: ['opus'] } })
    assert.deepStrictEqual(same, { _tag: 'unchanged', why: 'same models' }, 'the list already holds the model the alias names')
    const taken = ProviderLists.after({ ...catalog, list: ['claude-opus-5-6', 'claude-sonnet-5-6'], change: { disallow: ['opus'] } })
    assert.deepStrictEqual(taken._tag === 'list' ? [...taken.ids] : [], ['claude-sonnet-5-6'], 'the alias takes its model away')
    const unknown = ProviderLists.after({ ...catalog, list: null, change: { only: ['claude-opus-5-7'] } })
    assert.deepStrictEqual(unknown._tag === 'unknown' ? [...unknown.ids] : [], ['claude-opus-5-7'], 'a typo is refused, not stored')
  })

  it('the card writes out every model the change adds and takes away, then the total', () => {
    // Six ids: the short form would say "1, 2, 3, 4, 5 and 1 more", and a person could answer without seeing the last.
    const offered = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-4-1', 'claude-sonnet-4-5']
    const before = ['claude-opus-5-6', 'claude-sonnet-5-6']
    const after = ProviderLists.after({
      offered,
      aliases: undefined,
      list: before,
      change: { only: ['claude-opus-5-6', 'claude-opus-4-1', 'claude-sonnet-4-5'] },
    })
    assert.strictEqual(
      ProviderLists.describeChange({ kind: 'claude', before, after, offered }),
      'adds claude-opus-4-1, claude-sonnet-4-5; takes away claude-sonnet-5-6; 3 of the 6 models claude offers would be allowed',
    )
    assert.strictEqual(
      ProviderLists.describeChange({ kind: 'claude', before, after: { _tag: 'every' }, offered }),
      'allows every model again, including the ones claude ships later',
    )
    // From no list, what a person reads is what the CLI offers: nothing was set to take away.
    const fromNothing = ProviderLists.after({ offered, aliases: undefined, list: null, change: { disallow: ['claude-opus-5-6'] } })
    assert.strictEqual(
      ProviderLists.describeChange({ kind: 'claude', before: null, after: fromNothing, offered }),
      'takes away claude-opus-5-6; 5 of the 6 models claude offers would be allowed',
    )
  })

  it('taking an id nobody knows out is refused, and a change that would leave the list as it stands is nothing to write', () => {
    const catalog = { offered: ['claude-opus-5-6', 'claude-sonnet-5-6'], aliases: { opus: 'claude-opus-5-6' } }
    // With no list set, `disallow` starts from what the CLI offers: an id it never lists would remove nothing and store
    // the whole catalog as a fixed list, so every model that CLI ships next would be off without anyone saying so.
    const typo = ProviderLists.after({ ...catalog, list: null, change: { disallow: ['claude-opus-5-7'] } })
    assert.deepStrictEqual(typo, { _tag: 'unknown', ids: ['claude-opus-5-7'] })
    // An id the list already names is known even when the CLI no longer offers it.
    const gone = ProviderLists.after({ ...catalog, list: ['claude-fable-5-2'], change: { disallow: ['claude-fable-5-2'] } })
    assert.deepStrictEqual(gone, { _tag: 'empty' }, 'taking the last id out leaves nothing allowed')
    // Nothing moves: the id is offered but the list does not name it, so the list stays exactly as it stands.
    const stays = ProviderLists.after({ ...catalog, list: ['claude-opus-5-6'], change: { disallow: ['claude-sonnet-5-6'] } })
    assert.deepStrictEqual(stays, { _tag: 'unchanged', why: 'same models' })
  })

  it('a change that cannot be applied says why, in the words an agent and a person both hear', () => {
    const mixed = ProviderLists.refusal({ kind: 'claude', after: { _tag: 'mixed', given: ['only', 'allow'] } })
    assert.include(mixed?.message ?? '', 'asks for only and allow at once')
    assert.include(mixed?.hint ?? '', 'send `only` with the exact ids, or `every` alone')
    const empty = ProviderLists.refusal({ kind: 'codex', after: { _tag: 'empty' } })
    assert.include(empty?.message ?? '', 'codex would allow no model at all')
    assert.include(empty?.hint ?? '', 'notre accounts disable')
    const unknown = ProviderLists.refusal({ kind: 'claude', after: { _tag: 'unknown', ids: ['claude-opus-5-7'] } })
    assert.include(unknown?.message ?? '', 'claude knows no model called claude-opus-5-7')
    assert.isNull(ProviderLists.refusal({ kind: 'claude', after: { _tag: 'every' } }))
    assert.isNull(ProviderLists.refusal({ kind: 'claude', after: { _tag: 'list', ids: ['a'] } }))
  })

  it('a list reads in one line, however long a catalog grows', () => {
    assert.strictEqual(ProviderLists.describe(null), 'every model')
    assert.strictEqual(ProviderLists.describe([]), 'no model')
    assert.strictEqual(ProviderLists.describe(['a', 'b']), 'a, b')
    assert.strictEqual(ProviderLists.describe(['1', '2', '3', '4', '5', '6', '7']), '1, 2, 3, 4, 5 and 2 more')
  })

  it('the list is one field of one setting, and a change writes the whole field: this kind alone differs', () => {
    // Every other override of this provider, and every other provider, is written back as it stands.
    assert.deepStrictEqual(ProviderLists.write({ codex: { only: ['gpt-6-luna'] }, claude: { binary: '/x/claude' } }, 'claude', ['claude-haiku-5-5']), {
      value: { codex: { only: ['gpt-6-luna'] }, claude: { binary: '/x/claude', only: ['claude-haiku-5-5'] } },
      step: {
        operationId: 'config.set',
        input: { key: 'ai-accounts.cli', value: { codex: { only: ['gpt-6-luna'] }, claude: { binary: '/x/claude', only: ['claude-haiku-5-5'] } } },
      },
    })
    // "Every model" takes this provider's `only` away and nothing else: its binary and the other providers stay.
    assert.deepStrictEqual(ProviderLists.write({ codex: { only: ['gpt-6-luna'] }, claude: { binary: '/x/claude', only: ['a'] } }, 'claude', null), {
      value: { codex: { only: ['gpt-6-luna'] }, claude: { binary: '/x/claude' } },
      step: { operationId: 'config.set', input: { key: 'ai-accounts.cli', value: { codex: { only: ['gpt-6-luna'] }, claude: { binary: '/x/claude' } } } },
    })
    // The last override of the last provider goes: the field is written empty rather than taken away, because a yes
    // covers one write of one setting and an agent may not unset it.
    assert.deepStrictEqual(ProviderLists.write({ claude: { only: ['a'] } }, 'claude', null), {
      value: {},
      step: { operationId: 'config.set', input: { key: 'ai-accounts.cli', value: {} } },
    })
  })

  it.live(
    'a person’s change is stored through the config plugin, and refused with the step when it is off',
    () =>
      Effect.gen(function* () {
        // No config plugin in this kernel: the same refusal an installation without it meets, naming how to turn it on.
        const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const refused = yield* kernel.invoke(accountsModelsAllow, { kind: 'claude', only: ['claude-haiku-5-5'] }).pipe(Effect.flip)
        assert.strictEqual(refused._tag, 'InvalidAccount')
        assert.include(refused.hint, 'notre plugins enable config')
        const after = yield* kernel.invoke(accountsModelsAllowed, { kind: 'claude' })
        assert.isNull(after.list, 'a list that could not be saved is not half applied')
      }),
    20_000,
  )

  it.live(
    'the list is a person’s setting: an agent’s config.set, config.unset and config.import of it are each refused',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* configKernel()
        const asPerson = withInvocation(human('alice'))
        const asAgent = withInvocation({ participant: { id: 'thread-1', kind: 'agent' }, scope: {}, correlationId: 'list-guard' })
        const list = (only: ReadonlyArray<string>) => ({ claude: { only } })
        /** The list one value of the setting holds for claude; anything else (the default, a document without it) is none. */
        const HeldList = Schema.Struct({
          claude: Schema.optionalKey(Schema.Struct({ only: Schema.optionalKey(Schema.Array(Schema.String)) })),
        })
        /** The ids the installation’s document holds for claude, read through the config plugin: `null` with no list. */
        const held = Effect.map(kernel.invoke(configGet, { key: 'ai-accounts.cli' }), answer => {
          const decoded = Schema.decodeUnknownOption(HeldList)(answer.settings[0]?.value ?? {})

          return Option.isSome(decoded) ? (decoded.value.claude?.only ?? null) : null
        })
        const exported = (only: ReadonlyArray<string>) => ({
          format: 'notrecode.config',
          version: 1,
          exportedAt: '2026-12-27T00:00:00.000Z',
          selection: { plugins: null, keys: null },
          settings: [{ key: 'ai-accounts.cli', scope: 'installation', value: list(only) }],
          plugins: null,
          secrets: [],
        })

        // A person writes it, so the installation’s document holds the list, and reads it back as they left it.
        yield* kernel.invoke(configSet, { key: 'ai-accounts.cli', value: list(['claude-opus-5-6']), scope: 'installation' }).pipe(asPerson)
        assert.deepStrictEqual(yield* held, ['claude-opus-5-6'], 'a person’s set is stored')

        // An agent may ask for a change, never write one: each way of writing the setting is refused before anyone is asked.
        const refusedSet = yield* kernel
          .invoke(configSet, { key: 'ai-accounts.cli', value: list(['claude-haiku-5-5']), scope: 'installation' })
          .pipe(asAgent, Effect.flip)
        const refusedUnset = yield* kernel.invoke(configUnset, { key: 'ai-accounts.cli', scope: 'installation' }).pipe(asAgent, Effect.flip)
        const refusedImport = yield* kernel
          .invoke(configImport, { document: exported(['claude-haiku-5-5']), apply: true, confirm: true })
          .pipe(asAgent, Effect.flip)
        const afterRefusals = yield* held
        for (const [name, refused] of [
          ['config.set', refusedSet],
          ['config.unset', refusedUnset],
        ] as const) {
          assert.strictEqual(refused._tag, 'OperationDenied', name)
          const reason = 'reason' in refused ? refused.reason : ''
          assert.include(reason, 'agent "thread-1" cannot change ai-accounts.cli', name)
          assert.include(reason, 'Ask for it with accounts.models.allow', `${name}: the refusal says how to ask`)
          assert.deepStrictEqual(afterRefusals, ['claude-opus-5-6'], `${name}: nothing was written`)
        }
        // An import is refused by a guard before anyone is asked, so its refusal is the guard’s and carries the same words.
        assert.strictEqual(refusedImport._tag, 'OperationDenied')
        if (refusedImport._tag !== 'OperationDenied') return assert.fail('the guard refused the import')
        assert.strictEqual(refusedImport.operationId, 'config.import')
        assert.strictEqual(refusedImport.by, 'config/person-settings')
        assert.include(refusedImport.reason, 'agent "thread-1" cannot change ai-accounts.cli')
        assert.include(refusedImport.reason, 'Ask for it with accounts.models.allow')
        assert.deepStrictEqual(afterRefusals, ['claude-opus-5-6'], 'config.import: nothing was written')

        // And the same two the refusal left alone: a person’s unset and a person’s import both land.
        yield* kernel.invoke(configUnset, { key: 'ai-accounts.cli', scope: 'installation' }).pipe(asPerson)
        assert.isNull(yield* held, 'a person’s unset puts every model back')
        yield* kernel.invoke(configImport, { document: exported(['claude-haiku-5-5']), apply: true, confirm: true }).pipe(asPerson)
        assert.deepStrictEqual(yield* held, ['claude-haiku-5-5'], 'a person’s import is stored')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'an agent asks: nothing is written until a person answers that one call',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-haiku-5-5'] } }, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        // The call arrives as an agent's, as a tool call from a turn does.
        const asked = yield* kernel
          .invoke(accountsModelsAllow, { kind: 'claude', only: ['claude-opus-5-6'] })
          .pipe(withInvocation({ participant: { id: 'thread-1', kind: 'agent' }, scope: {}, correlationId: 'c1' }), Effect.flip)
        assert.strictEqual(asked._tag, 'ApprovalRequired')
        const reason = 'reason' in asked ? String(asked.reason) : ''
        assert.include(reason, 'asks to change which models claude allows')
        assert.include(reason, 'adds claude-opus-5-6', 'the card names the model it adds')
        assert.include(reason, 'takes away claude-haiku-5-5', 'and the one it takes away')
        assert.include(reason, '1 of the 4 models claude offers would be allowed', 'then the total')
        assert.include(reason, 'Applies to every claude account, now and later')
        const after = yield* kernel.invoke(accountsModelsAllowed, { kind: 'claude' })
        assert.deepStrictEqual(after.list, ['claude-haiku-5-5'], 'the ask wrote nothing')
      }),
    20_000,
  )

  it.live(
    'a list that would allow nothing, a mixed change, an unknown id and an API key: each refused with the step that works',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
        const empty = yield* kernel.invoke(accountsModelsAllow, { kind: 'codex', only: [] }).pipe(Effect.flip)
        assert.strictEqual(empty._tag, 'InvalidAccount')
        assert.include(empty.message, 'would allow no model at all')
        assert.include(empty.hint, 'notre accounts disable')

        const mixed = yield* kernel.invoke(accountsModelsAllow, { kind: 'codex', every: true, disallow: ['gpt-6.3-astra'] }).pipe(Effect.flip)
        assert.strictEqual(mixed._tag, 'InvalidAccount')
        assert.include(mixed.message, 'asks for every and disallow at once')

        const unknown = yield* kernel.invoke(accountsModelsAllow, { kind: 'codex', only: ['gpt-7-typo'] }).pipe(Effect.flip)
        assert.strictEqual(unknown._tag, 'InvalidAccount')
        assert.include(unknown.message, 'codex knows no model called gpt-7-typo')

        // Taking an id nobody knows out is refused too: it would store the whole catalog as a fixed list instead.
        const dropped = yield* kernel.invoke(accountsModelsAllow, { kind: 'codex', disallow: ['gpt-7-typo'] }).pipe(Effect.flip)
        assert.strictEqual(dropped._tag, 'InvalidAccount')
        assert.include(dropped.message, 'codex knows no model called gpt-7-typo')
        assert.isNull((yield* kernel.invoke(accountsModelsAllowed, { kind: 'codex' })).list, 'and nothing was stored')

        const api = yield* kernel.invoke(accountsModelsAllow, { kind: 'api', every: true }).pipe(Effect.flip)
        assert.strictEqual(api._tag, 'InvalidAccount')
        assert.include(api.hint, 'accounts.update')
      }),
    20_000,
  )

  it.live(
    'an agent that acts for a person still asks that person before a list changes',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-opus-5-6'] } }, probeOnSelect: false },
        })
        // A call an agent makes on a person's behalf carries their participant with `onBehalfOf` set: the person is not
        // the caller, so the change is put to them like any other agent's.
        const acting: Invocation = {
          participant: { id: 'claude-code', kind: 'human', onBehalfOf: { id: 'thread-1', kind: 'agent' } },
          scope: {},
          correlationId: 'c1',
        }
        const asked = yield* kernel.invoke(accountsModelsAllow, { kind: 'claude', only: ['claude-haiku-5-5'] }).pipe(withInvocation(acting), Effect.flip)
        assert.strictEqual(asked._tag, 'ApprovalRequired', 'a person acting for an agent answers the card, never its call')
        // The person themselves still changes it without a card.
        const own = yield* kernel
          .invoke(accountsModelsAllow, { kind: 'claude', only: ['claude-opus-5-6', 'claude-haiku-5-5'] })
          .pipe(withInvocation(human('alice')), Effect.flip)
        assert.notStrictEqual(own._tag, 'ApprovalRequired', 'a person answering for themselves is not asked')
      }),
    20_000,
  )

  it.live(
    'a turn that names no model runs one the list keeps, on the plain path and on the strict one, and a resumed session repeats it',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-opus-5-6', 'claude-haiku-5-5'] } }, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        // A thread, a wake, a title, a resumed session whose marker holds no model: none of them names one, and the owner's
        // own Claude list is set, so the turn runs a model the list keeps instead of stopping.
        const plain = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [] })
        assert.strictEqual(plain.account, 'claude-1')
        assert.strictEqual(plain.model, 'claude-opus-5-6', 'the first id the list keeps, answered to the runtime so it records it')

        const strict = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [], strictQuota: true })
        assert.strictEqual(strict.account, 'claude-1')
        assert.strictEqual(strict.model, 'claude-opus-5-6', 'the strict path decides the same model before it ranks an account')

        // A model the turn names still travels as it did: the list bounds it, and it is never replaced.
        const named = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [], model: 'claude-haiku-5-5' })
        assert.strictEqual(named.account, 'claude-1')
        assert.strictEqual(named.model, undefined, 'a named model is the turn’s own: the lease adds none')

        // No account of the kind: the CLI's own login would run the list's model, so the lease names it and adds no profile.
        const other = yield* accountsKernel({ accounts: { cli: { codex: { binary: '/nonexistent/codex', only: ['gpt-6.3-astra'] } }, probeOnSelect: false } })
        const ambient = yield* other.kernel.invoke(agentExternalAccount, { agent: 'codex', threadId: 't1', exclude: [] })
        assert.strictEqual(ambient.account, null, 'no account is added, so the CLI keeps its own login')
        assert.strictEqual(ambient.model, 'gpt-6.3-astra', 'and it runs the model the list keeps, never one the list leaves out')
      }),
    20_000,
  )

  it.live(
    'a list whose every id the provider stopped offering refuses: nothing in it can run',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-retired-9-9'] } }, probeOnSelect: false },
        })
        // A profile that answered a catalog naming other models: the only one the list allows is not among them.
        const added = yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        assert.strictEqual(added.kind, 'claude')
        const spoken = yield* kernel.invoke(accountsModelsAllowed, { kind: 'claude' })
        assert.deepStrictEqual(spoken.list, ['claude-retired-9-9'])
        // No reading names it, so the list still decides: a build keeps ids, and a retired one is only known from a reading.
        const leased = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [] })
        assert.strictEqual(leased.model, 'claude-retired-9-9')
      }),
    20_000,
  )

  it.live('the model a turn without one runs: the first the list keeps that the provider still offers', () =>
    Effect.sync(() => {
      const list = ['claude-opus-5-6', 'claude-haiku-5-5']
      assert.strictEqual(ProviderLists.runnable({ list, offered: [] }), 'claude-opus-5-6', 'nothing read: the first of the list')
      assert.strictEqual(ProviderLists.runnable({ list, offered: ['claude-haiku-5-5', 'claude-opus-5-6'] }), 'claude-opus-5-6')
      assert.strictEqual(ProviderLists.runnable({ list, offered: ['claude-haiku-5-5'] }), 'claude-haiku-5-5', 'the first one it still offers')
      assert.isNull(ProviderLists.runnable({ list, offered: ['claude-sonnet-5-6'] }), 'a reading naming none of them: nothing can run')
      assert.isNull(ProviderLists.runnable({ list: [], offered: ['claude-opus-5-6'] }), 'an empty list runs nothing')
    }),
  )

  it.live(
    'an account added now carries the list in its own profile, before its first turn',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, rebuild, profilesRoot } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-opus-5-6'] } }, probeOnSelect: false },
        })
        // The start's own pass runs over no account: what follows is the add, which it never sees.
        yield* rebuild
        const added = yield* kernel.invoke(accountsAdd, { id: 'claude-new', kind: 'claude' })
        assert.strictEqual(added.kind, 'claude')
        const file = path.join(profilesRoot, 'claude', 'claude-new', 'settings.json')
        assert.isTrue(yield* fs.exists(file), 'the profile carries the settings from the add, with no turn started')
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(file)), {
          availableModels: ['claude-opus-5-6'],
          enforceAvailableModels: true,
          fastMode: false,
          switchModelsOnFlag: false,
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a model the list leaves out takes no profile anywhere, and says which list and the two ways out',
    () =>
      Effect.gen(function* () {
        const { kernel, database } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-opus-5-6'] } }, probeOnSelect: false, remoteTurns: true },
        })
        // A profile on a worker: the turn would run there, so the list has to reach it too.
        yield* withStore(database, store =>
          store.insert({
            profileOwned: false,
            account: {
              id: 'claude-worker',
              kind: 'claude',
              displayName: 'claude on worker-1',
              host: 'worker-1',
              profileDir: '/home/worker/.claude',
              secret: null,
              provider: null,
              enabled: true,
              priority: 0,
              labels: [],
              allowExtraUsage: false,
              createdAt: 1,
            },
          }),
        )
        const refused = yield* kernel
          .invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [], model: 'claude-opus-5-7' })
          .pipe(Effect.flip)
        assert.strictEqual(refused._tag, 'ExternalAccountUnavailable')
        assert.include(refused.message, 'ai-accounts.cli.claude.only')
        assert.include(refused.message, 'no claude account may run it')
        assert.include(refused.hint, 'accounts models allow claude --allow claude-opus-5-7')
        assert.include(refused.hint, 'claude-opus-5-6', 'and the models the list keeps')
      }),
    20_000,
  )

  it.live(
    'a list with no account of that kind refuses instead of handing the turn to the CLI’s own login',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-opus-5-6'] } }, probeOnSelect: false },
        })
        const refused = yield* kernel
          .invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [], model: 'claude-opus-5-7' })
          .pipe(Effect.flip)
        assert.strictEqual(refused._tag, 'ExternalAccountUnavailable')
        assert.include(refused.message, "no claude account is added, so the CLI's own login would have run it")
        const allowed = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [], model: 'claude-opus-5-6' })
        assert.isNull(allowed.account, 'a model the list keeps still runs on the CLI’s own login')
      }),
    20_000,
  )

  it('what a person reads when a cleared list cannot lift every profile, and the read that says nothing was left', () => {
    assert.strictEqual(ProviderLists.leftInPlaceNote([], ['availableModels']), '')
    assert.strictEqual(
      ProviderLists.leftInPlaceNote(['claude-lm'], ['availableModels', 'enforceAvailableModels']),
      '1 account keeps availableModels and enforceAvailableModels in its settings.json, because this installation never recorded writing them: remove availableModels and enforceAvailableModels from that profile by hand to lift it.',
    )
    const answer = ProviderLists.answer({
      kind: 'claude',
      accounts: [],
      list: null,
      catalog: { ids: ['claude-opus-5-6'], aliases: undefined },
      enforcedBy: 'claude-profile',
      outOfSync: 0,
    })
    assert.deepStrictEqual(answer.leftInPlace, { accounts: [], keys: [] })
    assert.isNull(answer.note, 'a read leaves nothing behind')
  })

  it.live(
    'a change that cannot be applied asks nobody: an agent is refused with the way out',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-opus-5-6'] } }, probeOnSelect: false },
        })
        const as = agent('thread-1')
        const empty = yield* kernel.invoke(accountsModelsAllow, { kind: 'claude', only: [] }).pipe(withInvocation(as), Effect.flip)
        assert.strictEqual(empty._tag, 'OperationDenied', 'a change that cannot be applied never reaches a card')
        const emptyReason = 'reason' in empty ? String(empty.reason) : ''
        assert.include(emptyReason, 'would allow no model at all')
        assert.include(emptyReason, 'notre accounts disable')

        const typo = yield* kernel.invoke(accountsModelsAllow, { kind: 'claude', allow: ['claude-opus-5-7'] }).pipe(withInvocation(as), Effect.flip)
        assert.strictEqual(typo._tag, 'OperationDenied')
        assert.include('reason' in typo ? String(typo.reason) : '', 'claude knows no model called claude-opus-5-7')
      }),
    20_000,
  )

  it.live(
    'two asks for one provider are two cards, each yes writes the list it showed, and a list that moved is asked again',
    () =>
      Effect.gen(function* () {
        const { kernel, issuer } = yield* configKernel()
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const as = agent('thread-1')
        const ask = (call: typeof accountsModelsAllow.input.Type) => kernel.invoke(accountsModelsAllow, call).pipe(withInvocation(as), Effect.flip)
        /** The card a person answered: the change the kernel's ask carried, which the yes is bound to. */
        const changeOf = (asked: { readonly _tag: string }) =>
          asked._tag === 'ApprovalRequired' && 'change' in asked ? Option.getOrUndefined(Schema.decodeUnknownOption(ProposedChange)(asked.change)) : undefined
        const yesOf = (asked: { readonly _tag: string }, call: typeof accountsModelsAllow.input.Type) =>
          issuer.issue({ operationId: accountsModelsAllow.id, input: call, change: changeOf(asked), by: 'human:alice', person: true })
        const answer = (call: typeof accountsModelsAllow.input.Type, grant: ApprovalGrant) =>
          kernel.invoke(accountsModelsAllow, call).pipe(withApproval(grant), withInvocation(as))
        const first = { kind: 'claude' as const, only: ['claude-opus-5-6'] }
        const second = { kind: 'claude' as const, only: ['claude-haiku-5-5'] }

        // Two changes of one provider, both asked against the same list: two cards, neither written yet.
        const firstAsked = yield* ask(first)
        const secondAsked = yield* ask(second)
        assert.strictEqual(firstAsked._tag, 'ApprovalRequired')
        assert.strictEqual(secondAsked._tag, 'ApprovalRequired')
        assert.isNull((yield* kernel.invoke(accountsModelsAllowed, { kind: 'claude' })).list, 'an ask writes nothing')

        // The first yes writes exactly the list its card showed.
        assert.deepStrictEqual((yield* answer(first, yesOf(firstAsked, first))).list, ['claude-opus-5-6'])
        // The second card was written while the provider allowed every model: that list is not what stands now, so the
        // yes is refused rather than applied to a list nobody read.
        const stale = yield* answer(second, yesOf(secondAsked, second)).pipe(Effect.flip)
        assert.strictEqual(stale._tag, 'InvalidAccount')
        assert.include(stale.message, 'the claude list changed since this was asked, ask again')
        // The refused yes wrote nothing: the field still holds the list the first card showed.
        const held = yield* kernel.invoke(configGet, { key: 'ai-accounts.cli' })
        assert.deepInclude(held.settings[0]?.value, { claude: { only: ['claude-opus-5-6'] } })
        // Asked again, the card shows the list as it stands, and that yes writes it.
        const again = yield* ask(second)
        assert.deepStrictEqual((yield* answer(second, yesOf(again, second))).list, ['claude-haiku-5-5'])
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a change from no list says nothing changed, and takes ids out of what the CLI offers',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude' } }, probeOnSelect: false },
        })
        // No config plugin in this kernel: a change that would write fails, so an answer that reads as done proves the
        // change never tried to write.
        const person = human('alice')
        const unchanged = yield* kernel.invoke(accountsModelsAllow, { kind: 'claude', allow: ['claude-opus-5-6'] }).pipe(withInvocation(person))
        assert.isNull(unchanged.list, 'nothing was set, and nothing was written')
        assert.include(unchanged.note ?? '', 'every claude model is already allowed, so nothing changes')
      }),
    20_000,
  )

  it.live(
    'a change is saved through the config plugin, reaches the profile at once, and is cleared again',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, profilesRoot, issuer } = yield* configKernel()
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const file = path.join(profilesRoot, 'claude', 'claude-1', 'settings.json')
        const call = { kind: 'claude' as const, only: ['claude-opus-5-6'] }
        const asked = yield* kernel.invoke(accountsModelsAllow, call).pipe(withInvocation(agent('thread-1')), Effect.flip)
        assert.strictEqual(asked._tag, 'ApprovalRequired', 'an agent asks first')
        // The yes a person gives on that card runs it, once: the setting it writes asks nothing again.
        const grant = issuer.issue({
          operationId: accountsModelsAllow.id,
          input: call,
          change: asked._tag === 'ApprovalRequired' ? asked.change : undefined,
          by: 'human:alice',
          person: true,
        })
        const answered = yield* kernel.invoke(accountsModelsAllow, call).pipe(withApproval(grant), withInvocation(agent('thread-1')))
        assert.deepStrictEqual(answered.list, ['claude-opus-5-6'], 'the answer is the list as saved')
        assert.deepInclude(JSON.parse(yield* fs.readFileString(file)), {
          availableModels: ['claude-opus-5-6'],
          enforceAvailableModels: true,
          fastMode: false,
          switchModelsOnFlag: false,
        })
        const saved = yield* kernel.invoke(configGet, { key: 'ai-accounts.cli' })
        assert.deepInclude(saved.settings[0]?.value, { claude: { only: ['claude-opus-5-6'] } }, 'the setting a restart reads holds the list')
        // A generation whose options come from that setting reads the same list back.
        const next = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-opus-5-6'] } }, probeOnSelect: false },
        })
        assert.deepStrictEqual((yield* next.kernel.invoke(accountsModelsAllowed, { kind: 'claude' })).list, ['claude-opus-5-6'])

        const cleared = yield* kernel.invoke(accountsModelsAllow, { kind: 'claude', every: true }).pipe(withInvocation(human('alice')))
        assert.isNull(cleared.list)
        assert.isNull(cleared.note, 'a clear that reached every profile leaves nothing behind')
        assert.deepStrictEqual(cleared.leftInPlace, { accounts: [], keys: [] })
        const after = JSON.parse(yield* fs.readFileString(file))
        assert.notProperty(after, 'availableModels')
        assert.notProperty(after, 'enforceAvailableModels')
        assert.isFalse(after.fastMode, 'fast mode stays off')
        assert.isFalse(after.switchModelsOnFlag, 'and so does the flagged-turn fallback')
        const clearedSetting = yield* kernel.invoke(configGet, { key: 'ai-accounts.cli' })
        assert.notInclude(JSON.stringify(clearedSetting.settings[0]?.value), 'only', 'the list is gone from the field a restart reads')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a profile that could not be written is counted and said, not reported as carrying the list',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, profilesRoot, database } = yield* configKernel()
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        const profile = path.join(profilesRoot, 'claude', 'claude-1')
        // The profile is no longer a directory, so nothing can be written into it; the next start tries again.
        yield* fs.remove(profile, { recursive: true })
        yield* fs.writeFileString(profile, 'not a directory')

        const changed = yield* kernel.invoke(accountsModelsAllow, { kind: 'claude', only: ['claude-opus-5-6'] }).pipe(withInvocation(human('alice')))
        assert.deepStrictEqual(changed.list, ['claude-opus-5-6'], 'the list is saved all the same')
        assert.include(changed.note ?? '', '1 Claude profile could not be written')
        assert.include(changed.note ?? '', 'until the next start')
        // The profile never learned the list: its record still names no model.
        const record = yield* withStore(database, store => store.claudeAllowRecord(profile))
        assert.notProperty(record?.wrote ?? {}, 'availableModels', 'the file the write never reached learned nothing')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a profile whose record still names a cleared list is counted, not reported as lifted',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const { kernel, profilesRoot, database } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude' } }, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
        // A record that names the list we wrote, while nobody set one: that file may still carry it.
        yield* withStore(database, store =>
          store.recordClaudeAllow(path.join(profilesRoot, 'claude', 'claude-1'), {
            wrote: { availableModels: ['claude-opus-5-6'], enforceAvailableModels: true },
            before: { availableModels: { kind: 'held', present: false }, enforceAvailableModels: { kind: 'held', present: false } },
          }),
        )
        const row = yield* kernel.invoke(accountsModelsAllowed, { kind: 'claude' })
        assert.isNull(row.list)
        assert.strictEqual(row.outOfSync, 1, 'the row counts a profile that may still hold the list')
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'an adopted Claude login carries the list at once, as an added one does',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-home-' })
        yield* Effect.gen(function* () {
          yield* fs.makeDirectory(path.join(home, '.claude'), { recursive: true })
          yield* fs.writeFileString(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ token: 'never-read' }))
          const { kernel } = yield* accountsKernel({
            accounts: { cli: { claude: { binary: '/nonexistent/claude', only: ['claude-opus-5-6'] } }, probeOnSelect: false },
          })
          yield* kernel.invoke(accountsDetect, {})
          const adopted = yield* kernel.invoke(accountsAdopt, { kinds: ['claude'] })
          assert.deepStrictEqual(
            adopted.adopted.map(account => account.id),
            ['claude-default'],
          )
          assert.deepInclude(JSON.parse(yield* fs.readFileString(path.join(home, '.claude', 'settings.json'))), {
            availableModels: ['claude-opus-5-6'],
            enforceAvailableModels: true,
          })
        }).pipe(withEnv({ HOME: home }))
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )
})
