import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { assert, describe, it } from '@effect/vitest'
import { agentExternalModels } from '@notrecode/agent-runtime-contracts/cli'
import { deepseekProvider, modelsPlugin } from '@notrecode/models'
import { modelsProviders } from '@notrecode/models/providers-contracts'
import { Effect, Schema } from 'effect'
import { accountsAdd, accountsDisable, accountsList, accountsMarkRefused, accountsSelect } from '../src/contracts.ts'
import {
  accountsClearRefusal,
  accountsModelSettings,
  accountsModelSettingsUpdate,
  accountsMove,
  accountsRecovery,
  accountsUpdate,
} from '../src/panel-contracts.ts'
import { accountsKernel, scratch } from './harness.ts'

/**
 * The operations behind DSH's AI accounts panel, against the real store: renaming and ordering accounts, one account's
 * model curation (shown, favourite, order, effort, window, custom models, inherit), and quota recovery. The panel calls
 * exactly these, so the CLI and an agent get the same behaviour.
 */

/** A Codex account whose CLI catalog is the configured ids (the binary does not exist, so nothing is spawned). */
const codexModels = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-5.5']
const curated = () =>
  accountsKernel({
    accounts: { cli: { codex: { binary: '/nonexistent/codex', models: codexModels } } },
  })

describe('AI accounts panel operations', () => {
  it.effect('the profile command starts the official CLI with a quoted path and no inherited credentials', () =>
    Effect.gen(function* () {
      const { profilesRoot } = yield* scratch
      const root = `${profilesRoot}/Sam's work`
      const { kernel } = yield* accountsKernel({ accounts: { profilesRoot: root } })
      yield* kernel.invoke(accountsAdd, { id: 'work', kind: 'claude' })
      const profileDir = `${root}/claude/work`
      const [work] = yield* kernel.invoke(accountsList, {})
      assert.strictEqual(work?.account.profileDir, profileDir)
      assert.strictEqual(
        work?.launchCommand,
        `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR='${profilesRoot}/Sam'\\''s work/claude/work' claude`,
      )
    }),
  )

  it.effect('accounts.update renames and accounts.move reorders within the kind, which routing follows', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude', displayName: 'Claude A' })
      yield* kernel.invoke(accountsAdd, { id: 'claude-b', kind: 'claude', displayName: 'Claude B', priority: 5 })
      const renamed = yield* kernel.invoke(accountsUpdate, { account: 'claude-b', displayName: 'Claude R' })
      assert.strictEqual(renamed.displayName, 'Claude R')
      const order = yield* kernel.invoke(accountsMove, { account: 'claude-b', direction: 'earlier' })
      assert.deepStrictEqual(
        order.map(account => [account.id, account.priority]),
        [
          ['claude-b', 0],
          ['claude-a', 1],
        ],
      )
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude' })).account.id, 'claude-b', 'priority routing follows the new order')
      const listed = yield* kernel.invoke(accountsList, { kind: 'claude' })
      assert.deepStrictEqual(
        listed.map(view => view.account.displayName),
        ['Claude R', 'Claude A'],
      )
      // At the edge nothing moves.
      const same = yield* kernel.invoke(accountsMove, { account: 'claude-b', direction: 'earlier' })
      assert.deepStrictEqual(
        same.map(account => account.id),
        ['claude-b', 'claude-a'],
      )
      const missing = yield* Effect.flip(kernel.invoke(accountsUpdate, { account: 'nobody', displayName: 'x' }))
      assert.strictEqual(missing._tag, 'AccountNotFound')
    }),
  )

  it.effect('accounts.move puts an account in front of another of its kind, or at the end, and routing picks the new top', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      for (const id of ['claude-a', 'claude-b', 'claude-c']) yield* kernel.invoke(accountsAdd, { id, kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'codex-a', kind: 'codex' })
      const ids = (accounts: ReadonlyArray<{ readonly id: string }>) => accounts.map(account => account.id)

      const dropped = yield* kernel.invoke(accountsMove, { account: 'claude-c', before: 'claude-a' })
      assert.deepStrictEqual(ids(dropped), ['claude-c', 'claude-a', 'claude-b'])
      assert.deepStrictEqual(
        dropped.map(account => account.priority),
        [0, 1, 2],
      )
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude' })).account.id, 'claude-c', 'routing picks the top account')

      assert.deepStrictEqual(
        ids(yield* kernel.invoke(accountsMove, { account: 'claude-c', before: null })),
        ['claude-a', 'claude-b', 'claude-c'],
        'null is the end',
      )
      assert.deepStrictEqual(
        ids(yield* kernel.invoke(accountsMove, { account: 'claude-a', before: 'claude-c' })),
        ['claude-b', 'claude-a', 'claude-c'],
        'a drop below',
      )
      assert.deepStrictEqual(
        ids(yield* kernel.invoke(accountsMove, { account: 'claude-a', before: 'claude-a' })),
        ['claude-b', 'claude-a', 'claude-c'],
        'onto itself',
      )

      yield* kernel.invoke(accountsDisable, { account: 'claude-b' })
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude' })).account.id, 'claude-a', 'the top enabled account')
      assert.deepStrictEqual(
        (yield* kernel.invoke(accountsList, { kind: 'claude' })).map(view => view.account.id),
        ['claude-b', 'claude-a', 'claude-c'],
        'the list shows the routing order',
      )

      const decode = Schema.decodeUnknownExit(accountsMove.input)
      assert.strictEqual(decode({ account: 'claude-a', direction: 'sideways' })._tag, 'Failure')
      assert.strictEqual(decode({ account: 'claude-a', before: 'Not An Id' })._tag, 'Failure')
      const neither = yield* Effect.flip(kernel.invoke(accountsMove, { account: 'claude-a' }))
      assert.strictEqual(neither._tag, 'InvalidAccount', 'a move names a direction or a place')
      const both = yield* Effect.flip(kernel.invoke(accountsMove, { account: 'claude-a', direction: 'earlier', before: null }))
      assert.strictEqual(both._tag, 'InvalidAccount')
      const otherKind = yield* Effect.flip(kernel.invoke(accountsMove, { account: 'claude-a', before: 'codex-a' }))
      assert.strictEqual(otherKind._tag, 'InvalidAccount')
      const unknown = yield* Effect.flip(kernel.invoke(accountsMove, { account: 'claude-a', before: 'nobody' }))
      assert.strictEqual(unknown._tag, 'AccountNotFound')
      assert.deepStrictEqual(
        (yield* kernel.invoke(accountsList, { kind: 'claude' })).map(view => view.account.id),
        ['claude-b', 'claude-a', 'claude-c'],
        'a refused move writes nothing',
      )
    }),
  )

  it.effect('accounts.modelSettings starts inheriting the catalog, and a row edit switches to the account’s own settings', () =>
    Effect.gen(function* () {
      const { kernel } = yield* curated()
      yield* kernel.invoke(accountsAdd, { id: 'codex-mine', kind: 'codex', displayName: 'Codex Alan2' })
      const first = yield* kernel.invoke(accountsModelSettings, { account: 'codex-mine' })
      assert.isTrue(first.inherit)
      assert.deepStrictEqual(
        first.models.map(model => model.id),
        codexModels,
      )
      assert.strictEqual(first.catalog.state, 'configured')
      assert.deepStrictEqual([first.shown, first.available], [3, 3])
      assert.isTrue(first.models.every(model => !model.overridden && model.shown && model.effort === null))
      assert.deepStrictEqual(
        first.models.map(model => [model.id, model.efforts.at(-1)]),
        [
          ['gpt-6-luna', 'max'],
          ['gpt-6.1-terra', 'ultra'],
          ['gpt-5.5', 'high'],
        ],
        'each model offers its own efforts',
      )
      assert.deepStrictEqual(first.effortChoices, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'the account default may be any of them')
      const ultra = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', defaultEffort: 'ultra' })
      assert.deepStrictEqual(
        ultra.models.map(model => model.autoEffort),
        [null, 'ultra', null],
        'and applies to the models that take it',
      )
      yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', defaultEffort: null })

      const starred = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', model: 'gpt-5.5', favorite: true })
      assert.isFalse(starred.inherit, 'a row edit customizes the account')
      assert.strictEqual(starred.models[0]?.id, 'gpt-5.5', 'a favourite leads')
      assert.isTrue(starred.models[0]?.overridden)

      const effort = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', model: 'gpt-6-luna', effort: 'high' })
      assert.strictEqual(effort.models.find(model => model.id === 'gpt-6-luna')?.effort, 'high')
      const hidden = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', model: 'gpt-6.1-terra', shown: false })
      assert.deepStrictEqual([hidden.shown, hidden.available], [2, 3])

      const moved = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', model: 'gpt-6.1-terra', move: 'up' })
      assert.deepStrictEqual(
        moved.models.map(model => model.id),
        ['gpt-5.5', 'gpt-6.1-terra', 'gpt-6-luna'],
      )

      const custom = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', addModel: 'gpt-5.3-codex-spark' })
      assert.isTrue(custom.models.find(model => model.id === 'gpt-5.3-codex-spark')?.custom)
      const duplicate = yield* Effect.flip(kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', addModel: 'gpt-5.5' }))
      assert.strictEqual(duplicate._tag, 'InvalidAccount')

      // Inheriting pauses every choice but keeps it: back on, they are all there again.
      const paused = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', inherit: true })
      assert.isTrue(paused.models.every(model => model.shown && !model.favorite && model.effort === null))
      assert.isUndefined(
        paused.models.find(model => model.id === 'gpt-5.3-codex-spark'),
        'a custom model is paused too',
      )
      const resumed = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', inherit: false })
      assert.strictEqual(resumed.models.find(model => model.id === 'gpt-6-luna')?.effort, 'high')
      assert.isFalse(resumed.models.find(model => model.id === 'gpt-6.1-terra')?.shown)

      // Read back from the store: the same answer after the writes.
      const again = yield* kernel.invoke(accountsModelSettings, { account: 'codex-mine' })
      assert.deepStrictEqual(again, resumed)
    }),
  )

  it.effect('the model picker’s catalog lists an account’s favourites first, then its own order, and leaves hidden ones out', () =>
    Effect.gen(function* () {
      const { kernel } = yield* curated()
      yield* kernel.invoke(accountsAdd, { id: 'codex-alan', kind: 'codex' })
      const ids = () => Effect.map(kernel.invoke(agentExternalModels, { agent: 'codex', read: true }), catalog => catalog.choices.map(choice => choice.id))
      assert.deepStrictEqual(yield* ids(), codexModels, 'inheriting keeps the catalog’s order')
      yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-alan', model: 'gpt-5.5', favorite: true })
      assert.deepStrictEqual(yield* ids(), ['gpt-5.5', 'gpt-6-luna', 'gpt-6.1-terra'], 'a favourite leads the picker')
      yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-alan', model: 'gpt-6.1-terra', move: 'up' })
      assert.deepStrictEqual(yield* ids(), ['gpt-5.5', 'gpt-6.1-terra', 'gpt-6-luna'], 'the account’s order follows the favourites')
      yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-alan', model: 'gpt-6-luna', shown: false })
      assert.deepStrictEqual(yield* ids(), ['gpt-5.5', 'gpt-6.1-terra'])
      yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-alan', inherit: true })
      assert.deepStrictEqual(yield* ids(), codexModels, 'inheriting pauses favourites and order too')
    }),
  )

  it.effect('accounts.modelSettings.update refuses what the account cannot take, with the next step', () =>
    Effect.gen(function* () {
      const { kernel } = yield* curated()
      yield* kernel.invoke(accountsAdd, { id: 'codex-mine', kind: 'codex' })
      yield* kernel.invoke(accountsAdd, { id: 'opencode-go', kind: 'opencode' })
      const badEffort = yield* Effect.flip(kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', model: 'gpt-6-luna', effort: 'ultra' }))
      assert.strictEqual(badEffort._tag, 'InvalidAccount')
      assert.include(badEffort._tag === 'InvalidAccount' ? badEffort.hint : '', 'low, medium, high, xhigh, max,')
      const noModel = yield* Effect.flip(kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', shown: false }))
      assert.include(noModel._tag === 'InvalidAccount' ? noModel.message : '', 'needs `model`')
      const unknown = yield* Effect.flip(kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', model: 'gpt-0', shown: false }))
      assert.include(unknown._tag === 'InvalidAccount' ? unknown.hint : '', 'accounts.modelSettings')
      const noWindow = yield* Effect.flip(kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', model: 'gpt-6-luna', contextWindow: 64_000 }))
      assert.include(noWindow._tag === 'InvalidAccount' ? noWindow.hint : '', 'lists no window')
      const opencode = yield* kernel.invoke(accountsModelSettings, { account: 'opencode-go' })
      assert.deepStrictEqual(opencode.effortChoices, ['off', 'low', 'medium', 'high', 'xhigh', 'max'], 'the levels its models take between them')
      yield* kernel.invoke(accountsAdd, { id: 'copilot-mine', kind: 'copilot' })
      const copilot = yield* kernel.invoke(accountsModelSettings, { account: 'copilot-mine' })
      assert.deepStrictEqual(copilot.effortChoices, [], 'Copilot’s runtime passes no reasoning effort')
    }),
  )

  it.effect('show all and hide all, and removing a custom model drops its other choices', () =>
    Effect.gen(function* () {
      const { kernel } = yield* curated()
      yield* kernel.invoke(accountsAdd, { id: 'codex-mine', kind: 'codex' })
      const none = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', showAll: false })
      assert.strictEqual(none.shown, 0)
      const all = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', showAll: true })
      assert.strictEqual(all.shown, 3)
      yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', addModel: 'my-model' })
      yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', model: 'my-model', favorite: true })
      const removed = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', removeModel: 'my-model' })
      assert.deepStrictEqual(
        removed.models.map(model => model.id),
        codexModels,
      )
      const notCustom = yield* Effect.flip(kernel.invoke(accountsModelSettingsUpdate, { account: 'codex-mine', removeModel: 'gpt-5.5' }))
      assert.strictEqual(notCustom._tag, 'InvalidAccount')
    }),
  )

  it.effect('an API key account lists its provider’s models with their windows, and a window cap needs no customizing', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), deepseekProvider()] })
      yield* kernel.invoke(accountsAdd, { id: 'deepseek-key', kind: 'api', provider: 'deepseek', secret: 'secret:DEEPSEEK_API_KEY' })
      const settings = yield* kernel.invoke(accountsModelSettings, { account: 'deepseek-key' })
      assert.isAbove(settings.available, 0)
      assert.isTrue(settings.models.every(model => model.id.startsWith('deepseek/')))
      const windowed = settings.models.find(model => model.contextWindowChoices.length > 0)
      assert.isDefined(windowed, 'the catalog knows a deepseek window')
      const choice = windowed?.contextWindowChoices[0] ?? 0
      const capped = yield* kernel.invoke(accountsModelSettingsUpdate, { account: 'deepseek-key', model: windowed?.id ?? '', contextWindow: choice })
      assert.isTrue(capped.inherit, 'a window is not curation')
      assert.strictEqual(capped.models.find(model => model.id === windowed?.id)?.contextWindowOverride, choice)
      const providers = yield* kernel.invoke(modelsProviders, {})
      assert.deepInclude(
        providers.map(provider => ({ id: provider.id, label: provider.label })),
        { id: 'deepseek', label: 'DeepSeek' },
      )
    }),
  )

  it.effect('accounts.recovery names spent and signed-out accounts with their way out, and clearRefusal lifts a hold', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'claude-b', kind: 'claude' })
      assert.deepStrictEqual(yield* kernel.invoke(accountsRecovery, {}), [])
      yield* kernel.invoke(accountsMarkRefused, { account: 'claude-a', refusal: 'quota', message: 'usage limit reached' })
      yield* kernel.invoke(accountsMarkRefused, { account: 'claude-b', refusal: 'auth', message: 'token expired' })
      const entries = yield* kernel.invoke(accountsRecovery, {})
      assert.deepStrictEqual(
        entries.map(entry => [entry.account, entry.state]),
        [
          ['claude-a', 'exhausted'],
          ['claude-b', 'signed-out'],
        ],
      )
      assert.isNotNull(entries[0]?.until)
      assert.include(entries[1]?.hint ?? '', 'notre accounts sign-in --account claude-b')
      assert.deepStrictEqual(
        (yield* kernel.invoke(accountsRecovery, { account: 'claude-b' })).map(entry => entry.account),
        ['claude-b'],
      )
      const lifted = yield* kernel.invoke(accountsClearRefusal, { account: 'claude-a' })
      assert.isFalse(lifted.quota?.exhausted ?? false)
      assert.deepStrictEqual(
        (yield* kernel.invoke(accountsRecovery, {})).map(entry => entry.account),
        ['claude-b'],
      )
    }),
  )

  it.effect('accounts.update limits an API-key account to named models, deduplicated, and null clears the list', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'key-m', kind: 'api', provider: 'p', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsUpdate, { account: 'key-m', models: ['p/m', 'p/m'] })
      const listed = yield* kernel.invoke(accountsList, { kind: 'api' })
      assert.deepStrictEqual(listed[0]?.account.models, ['p/m'])
      yield* kernel.invoke(accountsUpdate, { account: 'key-m', models: null })
      const cleared = yield* kernel.invoke(accountsList, { kind: 'api' })
      assert.isUndefined(cleared[0]?.account.models)
    }),
  )

  it.effect('accounts.update refuses a model list an account cannot honour, each with a message and a hint', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'key-m', kind: 'api', provider: 'p', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude' })
      const invalid: ReadonlyArray<ReadonlyArray<string>> = [[], ['other/m']]
      for (const models of invalid) {
        const error = yield* Effect.flip(kernel.invoke(accountsUpdate, { account: 'key-m', models }))
        assert.strictEqual(error._tag, 'InvalidAccount')
        if (error._tag === 'InvalidAccount') {
          assert.isAbove(error.message.length, 0)
          assert.isAbove(error.hint.length, 0)
        }
      }
      const wrongKind = yield* Effect.flip(kernel.invoke(accountsUpdate, { account: 'claude-a', models: ['p/m'] }))
      assert.strictEqual(wrongKind._tag, 'InvalidAccount')
      if (wrongKind._tag === 'InvalidAccount') {
        assert.isAbove(wrongKind.message.length, 0)
        assert.isAbove(wrongKind.hint.length, 0)
      }
      const unchanged = yield* kernel.invoke(accountsList, { kind: 'api' })
      assert.isUndefined(unchanged[0]?.account.models)
    }),
  )
})

describe('removing a custom model', () => {
  /**
   * A kernel whose agent loop answers `agents.list` with `agents`, whose settings resolve the value `pick` gives (none by
   * default) and whose `threads.list` holds `threads` (none by default): the three reads a removal makes. `agents` may
   * write to the store first, as another panel saving its own change while the scan runs would.
   */
  const routesKernel = (options: {
    readonly agents: Effect.Effect<Schema.Json, never, Kernel>
    readonly threads?: Schema.Json
    readonly pick?: (key: string, threadId: string | undefined) => Schema.Json
  }) => {
    const threads = defineOperation({ id: 'threads.list', kind: 'query', description: 'Threads.', input: Schema.Json, output: Schema.Json })
    const agents = defineOperation({ id: 'agents.list', kind: 'query', description: 'Agents.', input: Schema.Json, output: Schema.Json })

    return accountsKernel({
      accounts: { cli: { codex: { binary: '/nonexistent/codex', models: codexModels } } },
      plugins: [
        definePlugin({
          id: 'model-users',
          version: '1.0.0',
          operations: [threads, agents, configResolve],
          setup: Effect.succeed([
            contribute(threads).impl({ name: 'local', run: () => Effect.succeed(options.threads ?? { threads: [], next: null }) }),
            contribute(agents).impl({ name: 'routes', run: () => options.agents }),
            contribute(configResolve).impl({
              name: 'picks',
              run: ({ key, threadId }) =>
                Effect.succeed({
                  key,
                  source: threadId === undefined ? ('installation' as const) : ('thread' as const),
                  apply: 'live' as const,
                  threadScoped: true,
                  value: options.pick?.(key, threadId) ?? null,
                }),
            }),
          ]),
        }),
      ],
    })
  }

  it.effect('reports every route and preserves the model until explicitly forced', () =>
    Effect.gen(function* () {
      const { kernel } = yield* routesKernel({
        agents: Effect.succeed([{ id: 'planner', model: null, fallbacks: [{ model: 'codex/mine' }] }]),
        threads: { threads: [{ id: 'thread-one' }], next: null },
        pick: key => (key === 'agent-loop.modelRoute' ? { model: 'codex/mine', account: 'cx' } : null),
      })
      const account = 'cx'
      yield* kernel.invoke(accountsAdd, { id: account, kind: 'codex' })
      const before = yield* kernel.invoke(accountsModelSettingsUpdate, { account, addModel: 'mine' })
      const change = { account, removeModel: 'mine' }
      const error = yield* Effect.flip(kernel.invoke(accountsModelSettingsUpdate, change))
      assert.strictEqual(error._tag, 'InvalidAccount')
      if (error._tag === 'InvalidAccount') {
        for (const user of ['thread-one', 'default', 'planner', 'fallback']) assert.include(error.message, user)
        assert.include(error.hint, 'forceRemoveModel')
      }
      assert.deepStrictEqual(yield* kernel.invoke(accountsModelSettings, { account }), before)
      const removed = yield* kernel.invoke(accountsModelSettingsUpdate, { ...change, forceRemoveModel: true })
      assert.isFalse(removed.models.some(row => row.id === 'mine'))
    }),
  )

  it.effect('keeps what another panel saved while it looked for users', () =>
    Effect.gen(function* () {
      const account = 'cx'
      // `agents.list` is where the other panel writes: it stars a model of the same account while the removal scans.
      const { kernel } = yield* routesKernel({
        agents: Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(accountsModelSettingsUpdate, { account, model: 'gpt-6-luna', favorite: true }).pipe(Effect.orDie)

          return []
        }),
      })
      yield* kernel.invoke(accountsAdd, { id: account, kind: 'codex' })
      yield* kernel.invoke(accountsModelSettingsUpdate, { account, addModel: 'mine' })
      const removed = yield* kernel.invoke(accountsModelSettingsUpdate, { account, removeModel: 'mine' })
      assert.isFalse(
        removed.models.some(row => row.id === 'mine'),
        'the removal answers without mine',
      )
      assert.isTrue(removed.models.find(row => row.id === 'gpt-6-luna')?.favorite ?? false, 'the star saved during the scan is in the answer')
      const stored = yield* kernel.invoke(accountsModelSettings, { account })
      assert.isFalse(
        stored.models.some(row => row.id === 'mine'),
        'mine is gone from the stored settings too',
      )
      assert.isTrue(stored.models.find(row => row.id === 'gpt-6-luna')?.favorite ?? false, 'and the star saved during the scan is stored')
    }),
  )

  it.effect('an agent on another harness does not hold the model', () =>
    Effect.gen(function* () {
      const account = 'cx'
      const elsewhere = yield* routesKernel({
        agents: Effect.succeed([
          { id: 'other', harness: 'claude-code', model: 'mine' },
          { id: 'other-route', harness: 'claude-code', model: null, fallbacks: [{ harness: 'claude-code', model: 'mine' }] },
        ]),
      })
      yield* elsewhere.kernel.invoke(accountsAdd, { id: account, kind: 'codex' })
      yield* elsewhere.kernel.invoke(accountsModelSettingsUpdate, { account, addModel: 'mine' })
      const removed = yield* elsewhere.kernel.invoke(accountsModelSettingsUpdate, { account, removeModel: 'mine' })
      assert.isFalse(
        removed.models.some(row => row.id === 'mine'),
        'another harness holds nothing here, so no force is needed',
      )

      // The same bare id on this account's own harness still holds the model, and so does an agent that names no harness.
      const refusalOf = (agent: Schema.Json) =>
        Effect.gen(function* () {
          const held = yield* routesKernel({ agents: Effect.succeed([agent]) })
          yield* held.kernel.invoke(accountsAdd, { id: account, kind: 'codex' })
          yield* held.kernel.invoke(accountsModelSettingsUpdate, { account, addModel: 'mine' })
          return yield* Effect.flip(held.kernel.invoke(accountsModelSettingsUpdate, { account, removeModel: 'mine' }))
        })
      const same = yield* refusalOf({ id: 'same', harness: 'codex', model: 'mine' })
      assert.strictEqual(same._tag, 'InvalidAccount')
      if (same._tag === 'InvalidAccount') assert.include(same.message, 'same')
      const unsaid = yield* refusalOf({ id: 'unsaid', harness: null, model: 'mine' })
      assert.strictEqual(unsaid._tag, 'InvalidAccount')
      if (unsaid._tag === 'InvalidAccount') assert.include(unsaid.message, 'unsaid')
    }),
  )
})
