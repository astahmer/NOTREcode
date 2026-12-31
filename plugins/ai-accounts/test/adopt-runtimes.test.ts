import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import { adoptRuntimes } from '../src/adopt-runtimes.ts'
import { type Account, type AccountKind, accountsAdd, accountsAdopt, accountsStatus } from '../src/contracts.ts'

const agentsGet = defineOperation({
  id: 'agents.get',
  kind: 'query',
  description: 'One agent.',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String }),
  error: Schema.Struct({ _tag: Schema.Literal('AgentNotFound') }),
})

const pluginsEnable = defineOperation({
  id: 'plugins.enable',
  kind: 'mutation',
  description: 'Turns a plugin on.',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String }),
})

const adopted = (id: string, kind: 'claude' | 'codex'): Account => ({
  id,
  kind,
  displayName: id,
  host: 'local',
  profileDir: `/profiles/${id}`,
  secret: null,
  provider: null,
  enabled: true,
  priority: 0,
  labels: [],
  allowExtraUsage: false,
  createdAt: 0,
})

/** An adopt that creates `accounts`, the agents `loaded` answer agents.get, and plugins.enable records what it turned on. */
const kernelWith = (options: { readonly accounts: ReadonlyArray<Account>; readonly loaded: Array<string>; readonly enabled: Array<string> }) =>
  makeKernel([
    definePlugin({
      id: 'harness',
      version: '1.0.0',
      operations: [accountsAdopt, agentsGet, pluginsEnable],
      setup: Effect.succeed([
        contribute(accountsAdopt).impl({ name: 'store', run: () => Effect.succeed({ adopted: [...options.accounts], skipped: [], runtimesEnabled: false }) }),
        contribute(agentsGet).impl({
          name: 'runtimes',
          run: input => (options.loaded.includes(input.id) ? Effect.succeed({ id: input.id }) : Effect.fail({ _tag: 'AgentNotFound' as const })),
        }),
        contribute(pluginsEnable).impl({
          name: 'manager',
          run: input =>
            Effect.sync(() => {
              options.enabled.push(input.id)
              options.loaded.push('claude-code', 'codex')
              return { id: input.id }
            }),
        }),
        ...adoptRuntimes({ 'claude-code': 'claude', codex: 'codex' }),
      ]),
    }),
  ])

describe('adopting a login turns its runtime on (daily-drive P3)', () => {
  it.effect('a Claude or Codex login whose agent is not loaded turns agent-runtimes on in the same call', () =>
    Effect.gen(function* () {
      const enabled: Array<string> = []
      const kernel = yield* kernelWith({ accounts: [adopted('claude-default', 'claude')], loaded: [], enabled })
      const result = yield* kernel.invoke(accountsAdopt, {})
      assert.deepStrictEqual(enabled, ['agent-runtimes'])
      assert.isTrue(result.runtimesEnabled)
    }),
  )

  it.effect('nothing adopted, or the runtime already loaded, leaves the plugins as they are', () =>
    Effect.gen(function* () {
      const enabled: Array<string> = []
      const none = yield* kernelWith({ accounts: [], loaded: [], enabled })
      assert.isFalse((yield* none.invoke(accountsAdopt, {})).runtimesEnabled)
      const loaded = yield* kernelWith({ accounts: [adopted('codex-default', 'codex')], loaded: ['codex'], enabled })
      assert.isFalse((yield* loaded.invoke(accountsAdopt, {})).runtimesEnabled)
      assert.deepStrictEqual(enabled, [])
    }),
  )
})

/** An add that stores what it is given, a status that answers `signedIn`, and the same agents and plugins.enable as above. */
const addKernel = (options: { readonly signedIn: boolean; readonly loaded: Array<string>; readonly enabled: Array<string>; readonly probed: Array<string> }) =>
  makeKernel([
    definePlugin({
      id: 'harness',
      version: '1.0.0',
      operations: [accountsAdd, accountsStatus, agentsGet, pluginsEnable],
      setup: Effect.succeed([
        contribute(accountsAdd).impl({
          name: 'store',
          run: input => Effect.succeed({ ...adopted(input.id ?? 'claude-1', 'claude'), kind: input.kind, profileDir: input.profileDir ?? '/profiles/fresh' }),
        }),
        contribute(accountsStatus).impl({
          name: 'cli',
          run: input =>
            Effect.sync(() => {
              options.probed.push(input.account)
              return {
                account: input.account,
                state: options.signedIn ? ('authenticated' as const) : ('unauthenticated' as const),
                method: null,
                detail: '',
                checkedAt: 0,
              }
            }),
        }),
        contribute(agentsGet).impl({
          name: 'runtimes',
          run: input => (options.loaded.includes(input.id) ? Effect.succeed({ id: input.id }) : Effect.fail({ _tag: 'AgentNotFound' as const })),
        }),
        contribute(pluginsEnable).impl({
          name: 'manager',
          run: input =>
            Effect.sync(() => {
              options.enabled.push(input.id)
              options.loaded.push('claude-code', 'codex')
              return { id: input.id }
            }),
        }),
        ...adoptRuntimes({ 'claude-code': 'claude', codex: 'codex' }),
      ]),
    }),
  ])

describe('adding a CLI account turns its runtime on and names the next step from its status (QA 2026-12-12 #1)', () => {
  it.effect('a signed-in profile added by hand turns agent-runtimes on and points at the models, not at a login', () =>
    Effect.gen(function* () {
      const enabled: Array<string> = []
      const kernel = yield* addKernel({ signedIn: true, loaded: [], enabled, probed: [] })
      const added = yield* kernel.invoke(accountsAdd, { id: 'claude-r', kind: 'claude', profileDir: '/home/me/.claude' })
      assert.deepStrictEqual(enabled, ['agent-runtimes'])
      assert.isTrue(added.runtimesEnabled)
      assert.strictEqual(added.next, 'notre models list')
    }),
  )

  it.effect('a fresh profile is not probed and asks for a login; a loaded runtime is left alone', () =>
    Effect.gen(function* () {
      const enabled: Array<string> = []
      const probed: Array<string> = []
      const kernel = yield* addKernel({ signedIn: true, loaded: ['codex'], enabled, probed })
      const kind: AccountKind = 'codex'
      const added = yield* kernel.invoke(accountsAdd, { id: 'codex-2', kind })
      assert.deepStrictEqual([enabled, probed], [[], []])
      assert.isFalse(added.runtimesEnabled)
      assert.strictEqual(added.next, 'notre accounts sign-in codex-2')
    }),
  )
})
