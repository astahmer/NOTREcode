import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsListRender, modelsPlugin, modelsRecommend, scriptedModels } from '@notrecode/models'
import { Effect, Schema } from 'effect'
import type { AccountView, AuthState } from '../src/contracts.ts'
import { subscriptionRoute } from '../src/subscription-route.ts'

const agentsGet = defineOperation({
  id: 'agents.get',
  kind: 'query',
  description: 'One agent.',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String }),
  error: Schema.Struct({ _tag: Schema.Literal('AgentNotFound') }),
})

const configGet = defineOperation({
  id: 'config.get',
  kind: 'query',
  description: 'One setting.',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) }),
})

/** The runtimes that are loaded (`codex` unless a test turns another on). */
const harness = (options: { readonly loaded?: ReadonlyArray<string> }) =>
  definePlugin({
    id: 'harness',
    version: '1.0.0',
    operations: [agentsGet, configGet],
    setup: Effect.succeed([
      contribute(agentsGet).impl({
        name: 'runtimes',
        run: input => ((options.loaded ?? ['codex']).includes(input.id) ? Effect.succeed({ id: input.id }) : Effect.fail({ _tag: 'AgentNotFound' as const })),
      }),
      contribute(configGet).impl({ name: 'config', run: () => Effect.succeed({ settings: [{ value: 'default' }] }) }),
    ]),
  })

/** An adopted CLI login as the store holds it: no token, its own profile, the auth state it was last seen in. */
const view = (id: string, kind: 'codex' | 'claude', auth: AuthState | null): AccountView => ({
  account: {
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
  },
  auth: auth === null ? null : { account: id, state: auth, method: null, detail: '', checkedAt: 0 },
  readDueAt: null,
  quota: null,
})

const kernelWith = (options: { readonly accounts: ReadonlyArray<AccountView>; readonly loaded?: ReadonlyArray<string>; readonly scripted?: boolean }) =>
  makeKernel([
    modelsPlugin({ usage: false }),
    ...(options.scripted === true ? [scriptedModels({ turns: [{ text: ['scripted answer'] }] })] : []),
    harness(options),
    definePlugin({
      id: 'route',
      version: '1.0.0',
      setup: Effect.succeed([
        subscriptionRoute({
          agents: { 'claude-code': 'claude', codex: 'codex' },
          list: Effect.succeed(options.accounts),
          status: () => Effect.succeed({ state: 'authenticated' as const }),
        }),
      ]),
    }),
  ])

/** One model row as `models.list` answers it: a provider model nothing can call without an API key. */
const uncallable = { id: 'anthropic/claude-sonnet-4-5', provider: 'anthropic', available: false, price: null }
const callable = { id: 'deepseek/deepseek-chat', provider: 'deepseek', available: true, price: null }

describe('a subscription that answers is a route, not a missing account (QA 2026-12-09, finding 3)', () => {
  it.effect('models.recommend words the answering subscription as data a screen prints verbatim', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith({ accounts: [view('codex-default', 'codex', 'authenticated')] })
      const recommended = yield* kernel.invoke(modelsRecommend, {})
      // No API model: `recommended` stays null, so a screen reading only it said "nothing answers yet" while `notre -p` did.
      assert.isNull(recommended.recommended)
      assert.isTrue(recommended.usable)
      assert.deepStrictEqual(recommended.answering, ['codex-default (codex) answers via the Codex CLI'])
    }),
  )

  it.effect('notre models list names the subscription instead of prefixing every row `no account`', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith({ accounts: [view('codex-default', 'codex', 'authenticated')] })
      const uncallableRows = yield* kernel.invoke(modelsListRender, { operation: 'models.list', input: {}, output: [uncallable] })
      assert.deepStrictEqual(uncallableRows.lines, [
        { status: false, text: 'no account\tanthropic/claude-sonnet-4-5\tanthropic\tprice unknown' },
        { status: false, text: 'ready\tcodex-default (codex) answers via the Codex CLI' },
      ])
      // An API model already answers: the rows say so, and the subscription line would only repeat it.
      const callableRows = yield* kernel.invoke(modelsListRender, { operation: 'models.list', input: {}, output: [callable] })
      assert.deepStrictEqual(callableRows.lines, [{ status: false, text: 'ready\tdeepseek/deepseek-chat\tdeepseek\tprice unknown' }])
    }),
  )

  it.effect('a replayed script keeps the turn: no subscription line beside it', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith({ accounts: [view('codex-default', 'codex', 'authenticated')], scripted: true })
      const recommended = yield* kernel.invoke(modelsRecommend, {})
      assert.deepStrictEqual(recommended.answering, [])
      const rows = yield* kernel.invoke(modelsListRender, { operation: 'models.list', input: {}, output: [uncallable] })
      assert.deepStrictEqual(
        rows.lines.map(line => line.text),
        ['no account\tanthropic/claude-sonnet-4-5\tanthropic\tprice unknown'],
      )
    }),
  )
})
