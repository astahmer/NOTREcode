import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, modelsRecommend, scriptedModels } from '@notrecode/models'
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

/** The agent runtimes that are loaded (`codex` unless a test turns another on: OpenCode has none at all). */
const harness = (options: { readonly loaded?: ReadonlyArray<string> }) =>
  definePlugin({
    id: 'harness',
    version: '1.0.0',
    operations: [agentsGet],
    setup: Effect.succeed([
      contribute(agentsGet).impl({
        name: 'runtimes',
        run: input => ((options.loaded ?? ['codex']).includes(input.id) ? Effect.succeed({ id: input.id }) : Effect.fail({ _tag: 'AgentNotFound' as const })),
      }),
    ]),
  })

const view = (id: string, kind: 'codex' | 'opencode' | 'claude' | 'vibe', auth: AuthState | null): AccountView => ({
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

const kernelWith = (options: {
  readonly accounts: ReadonlyArray<AccountView>
  readonly checked?: Array<string>
  /** The agent runtimes that are loaded; `codex` when a test does not say. */
  readonly loaded?: ReadonlyArray<string>
  /** What a probe-capable kind's own status command answers, when the test needs something other than the default. */
  readonly probe?: (account: string) => AuthState
  /** A replayed script (`NOTRECODE_SCRIPTED_MODEL`), loaded beside the providers as the CLI loads it. */
  readonly scripted?: boolean
}) =>
  makeKernel([
    modelsPlugin({ usage: false }),
    ...(options.scripted === true ? [scriptedModels({ turns: [{ text: ['scripted answer'] }] })] : []),
    harness(options),
    definePlugin({
      id: 'route',
      version: '1.0.0',
      setup: Effect.succeed([
        subscriptionRoute({
          // The shipped `agent-loop.agents` default, Vibe included: `notre accounts adopt` creates `vibe-default` there.
          agents: { 'claude-code': 'claude', codex: 'codex', vibe: 'vibe' },
          list: Effect.succeed(options.accounts),
          // The CLI's own status command, as `accounts.status` runs it: the adopted Codex login is signed in, and a kind
          // with no status command at all answers `unknown`.
          status: account =>
            Effect.sync(
              () => (options.checked?.push(account), { state: options.probe?.(account) ?? (account.startsWith('codex') ? 'authenticated' : 'unknown') }),
            ),
        }),
      ]),
    }),
  ])

describe('models.recommend with adopted subscriptions (dogfooding F7)', () => {
  it.effect('offers every connected subscription as a start, imported DSH accounts included (owner round 37)', () =>
    Effect.gen(function* () {
      // The owner's install: Codex signed in, and nine DSH accounts were just imported, four of them Claude.
      const imported = (id: string, name: string) => {
        const row = view(id, 'claude', 'authenticated')
        return { ...row, account: { ...row.account, displayName: name } }
      }
      const kernel = yield* kernelWith({
        accounts: [
          view('codex-default', 'codex', 'authenticated'),
          imported('claude_work_c956f3cb410d4f93a9ea563e5c29c236', 'Claude V'),
          imported('claude_work_9388d421aedf426ba60f5967e741c56b', 'Claude R'),
        ],
        loaded: ['codex', 'claude-code'],
      })
      const recommended = yield* kernel.invoke(modelsRecommend, {})
      const starts = recommended.starts ?? []
      assert.deepStrictEqual(
        starts.map(start => start.id),
        ['claude-code', 'codex'],
      )
      const claude = starts.find(start => start.id === 'claude-code')
      assert.strictEqual(claude?.name, 'Claude Code')
      assert.include(claude?.pitch ?? '', 'Claude V, Claude R')
    }),
  )

  it.effect('names the signed-in subscription agent as the cheapest usable route, checking a just-adopted login once', () =>
    Effect.gen(function* () {
      const checked: Array<string> = []
      // What `notre setup --yes` adopted in the dogfooding walk: Codex and OpenCode, never checked; OpenCode has no runtime.
      const kernel = yield* kernelWith({ accounts: [view('codex-default', 'codex', null), view('opencode-default', 'opencode', null)], checked })
      const recommended = yield* kernel.invoke(modelsRecommend, {})
      assert.deepStrictEqual(recommended.agents, ['codex'])
      assert.isTrue(recommended.usable, 'an adopted, signed-in subscription answers, so setup may call itself complete')
      assert.isNull(recommended.recommended, 'no API model: a live install offers no offline demo')
      assert.include(recommended.reason, 'your codex subscription runs turns through its official CLI as agent codex')
      assert.include(recommended.reason, '`notre chat --agent codex` runs a thread on it')
      assert.deepStrictEqual(checked, ['codex-default'], 'only kinds with a runtime are checked')
    }),
  )

  it.effect('offers nothing when the login is signed out or has no runtime', () =>
    Effect.gen(function* () {
      const signedOut = yield* kernelWith({ accounts: [view('codex-default', 'codex', 'unauthenticated')] })
      assert.deepStrictEqual((yield* signedOut.invoke(modelsRecommend, {})).agents, [])
      const plain = yield* (yield* kernelWith({ accounts: [view('opencode-default', 'opencode', 'authenticated')] })).invoke(modelsRecommend, {})
      assert.deepStrictEqual([plain.agents, plain.runtimesMissing], [[], []], 'OpenCode has no agent runtime at all')
      assert.notInclude(plain.reason, 'subscription')
    }),
  )

  it.effect('a replayed script keeps the turn: no subscription is offered over it', () =>
    Effect.gen(function* () {
      // A demo, a recording or an acceptance test replays a script; offering Codex there sent the turn to the real CLI,
      // which spent a real subscription turn and ignored the script (the day-in-the-life run on a machine with a login).
      const kernel = yield* kernelWith({ accounts: [view('codex-default', 'codex', 'authenticated')], scripted: true })
      const recommended = yield* kernel.invoke(modelsRecommend, {})
      assert.deepStrictEqual([recommended.agents, recommended.runtimesMissing], [[], []])
      assert.notInclude(recommended.reason, 'subscription')
      assert.strictEqual(recommended.recommended, 'scripted/default')
    }),
  )

  it.effect('offers a Mistral Vibe login whose CLI cannot be asked, and names it as the runtime to turn on first', () =>
    Effect.gen(function* () {
      // The Linux first run: the only login on the machine is Vibe, and `notre accounts status vibe-default` can only
      // answer `unknown` (the driver has no status command), so keeping only `authenticated` dropped the one account
      // there was and the fresh machine was told nothing could answer.
      const unchecked: Array<string> = []
      const unloaded = yield* kernelWith({ accounts: [view('vibe-default', 'vibe', null)], checked: unchecked })
      const missing = yield* unloaded.invoke(modelsRecommend, {})
      assert.deepStrictEqual([missing.agents, missing.runtimesMissing], [[], ['vibe']])
      assert.isFalse(missing.usable, 'a login whose runtime is off cannot answer yet')
      assert.include(missing.reason, 'your vibe subscription is not a model')
      assert.include(missing.reason, '`notre plugins enable agent-runtimes`')
      assert.deepStrictEqual(unchecked, [], 'a kind with no status command is not asked: the answer is always `unknown`')

      const loadedChecked: Array<string> = []
      const loaded = yield* kernelWith({ accounts: [view('vibe-default', 'vibe', null)], loaded: ['vibe'], checked: loadedChecked })
      const offered = yield* loaded.invoke(modelsRecommend, {})
      assert.deepStrictEqual(offered.agents, ['vibe'])
      assert.isTrue(offered.usable, 'the vibe runtime answers, though no API model does')
      assert.isNull(offered.recommended, 'Vibe stays an agent, never an API model')
      assert.include(offered.reason, 'your vibe subscription runs turns through its official CLI as agent vibe')
      assert.include(offered.reason, '`notre chat --agent vibe` runs a thread on it')
      assert.deepStrictEqual(loadedChecked, [])
    }),
  )

  it.effect('keeps a Vibe login once checked, and still drops the one that said it is signed out', () =>
    Effect.gen(function* () {
      // The `unknown` a check recorded is "could not ask", so the second read offers it without asking again.
      const cached = yield* kernelWith({ accounts: [view('vibe-default', 'vibe', 'unknown')], loaded: ['vibe'] })
      const again = yield* cached.invoke(modelsRecommend, {})
      assert.deepStrictEqual(again.agents, ['vibe'])
      assert.isTrue(again.usable)

      const signedOut = yield* kernelWith({ accounts: [view('vibe-default', 'vibe', 'unauthenticated')], loaded: ['vibe'] })
      const dropped = yield* signedOut.invoke(modelsRecommend, {})
      assert.deepStrictEqual([dropped.agents, dropped.runtimesMissing], [[], []], 'an explicit sign-out always excludes')
    }),
  )

  it.effect('still takes a kind that has a status command at its word: `unknown` there is not a login', () =>
    Effect.gen(function* () {
      const checked: Array<string> = []
      const timedOut = yield* kernelWith({ accounts: [view('codex-default', 'codex', null)], checked, probe: () => 'unknown' })
      assert.deepStrictEqual((yield* timedOut.invoke(modelsRecommend, {})).agents, [], 'a probe that answered nothing is not a login')
      assert.deepStrictEqual(checked, ['codex-default'], 'a probe-capable kind is asked once')
      const signedOut = yield* kernelWith({ accounts: [view('codex-default', 'codex', null)], probe: () => 'unauthenticated' })
      assert.deepStrictEqual((yield* signedOut.invoke(modelsRecommend, {})).agents, [])
    }),
  )

  it.effect('names a signed-in subscription whose runtime is not loaded, so setup turns the runtimes on first', () =>
    Effect.gen(function* () {
      // `claude-code` has no runtime in this harness, like the CLI before `notre plugins enable agent-runtimes`.
      const kernel = yield* kernelWith({ accounts: [view('claude-default', 'claude', 'authenticated')] })
      const recommended = yield* kernel.invoke(modelsRecommend, {})
      assert.deepStrictEqual([recommended.agents, recommended.runtimesMissing], [[], ['claude-code']])
      assert.isFalse(recommended.usable, 'a login whose runtime is off cannot answer yet')
      assert.include(recommended.reason, 'your claude subscription is not a model')
      assert.include(recommended.reason, '`notre plugins enable agent-runtimes`')
    }),
  )
})
