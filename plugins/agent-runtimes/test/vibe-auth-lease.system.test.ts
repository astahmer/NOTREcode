import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { builtin, local, type Runtime, type RuntimeServices } from '@notrecode/runtime'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { ConfigProvider, Effect, Layer, Ref, Schema } from 'effect'
import { agentExternalAccount, ExternalAccountUnavailable } from '@notrecode/agent-runtime-contracts/accounts'
import { vibeRuntime } from '../src/index.ts'
import { detailOf, live, messagesOf, scratch, spawns, textOf, threadWith, type Scratch } from './harness.ts'

const NoConfig = Schema.Struct({})

const agentLoop = builtin({
  id: 'agent-loop',
  description: 'Native agent loop operations; no model is called in these tests.',
  enabledByDefault: true,
  config: NoConfig,
  plugins: () => [agentLoopPlugin()],
})

/** Provides a plugin's spawner and file system from the test entry point, as the real CLI does at boot. */
const withServices = <R, Provided>(plugin: Plugin<R>, services: Layer.Layer<Provided>): Plugin<Exclude<R, Provided>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** Like a per-thread workspace plugin: the thread's directory only when the call carries the thread in its scope. */
const fixtureWorkspace = (options: { readonly root: string; readonly withoutThread: string }) =>
  definePlugin({
    id: 'fixture-workspace',
    version: '1.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([
      contribute(workspaceRoot).impl({
        name: 'fixture-root',
        strength: 'default',
        run: () =>
          Effect.map(Effect.service(CurrentInvocation), invocation => ({ root: invocation.scope.thread === undefined ? options.withoutThread : options.root })),
      }),
    ]),
  })

/** What one turn asked the account seam: the auth policy it carried is what this file proves reached it. */
interface Asked {
  readonly agent: string
  readonly strictQuota: boolean | undefined
  readonly requiredAccount: string | undefined
  readonly vibeAuth: 'oidc' | 'cli' | undefined
}

/**
 * A stand-in for `@notrecode/ai-accounts`: it leases one Vibe profile and records the request it answered. `refuse` answers
 * the way that package does for an OIDC turn whose only reading is a key login: no lease, a hint naming the browser
 * sign-in — and nothing started here.
 */
const accountsSeam = (options: {
  readonly asked: Ref.Ref<ReadonlyArray<Asked>>
  readonly profileDir: string
  readonly refuse?: boolean
  readonly environment?: Record<string, string | null>
}) =>
  definePlugin({
    id: 'fixture-vibe-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'vibe-profile',
        strength: 'normal',
        run: request =>
          Effect.gen(function* () {
            const asked: Asked = {
              agent: request.agent,
              strictQuota: request.strictQuota,
              requiredAccount: request.requiredAccount,
              vibeAuth: request.vibeAuth,
            }
            yield* Ref.update(options.asked, entries => [...entries, asked])
            if (options.refuse === true)
              return yield* new ExternalAccountUnavailable({
                agent: request.agent,
                message: "no vibe account can take a strict vibe turn: vibe-keyed (signed in with api-key, and this turn runs Vibe's OIDC sign-in)",
                hint: 'Sign vibe-keyed in with browser sign-in (`notre accounts login vibe-keyed`), refresh it (`notre accounts refresh`), then retry: a key login is not proof of the subscription sign-in this turn needs.',
              })

            return { account: 'vibe-mine', environment: { VIBE_HOME: options.profileDir, ...options.environment } }
          }),
      }),
    ]),
  })

interface BootOptions {
  readonly dirs: Scratch
  /** The Vibe runtime under test: the offline fixture, or a binary that is not installed (a launch would fail loudly). */
  readonly runtime: Plugin<RuntimeServices>
  /** Frozen on the turn's claim: whether this installation's turns are strict (`NOTRECODE_EXTERNAL_QUOTA_HOLDS`). */
  readonly strict: boolean
  readonly plugins: ReadonlyArray<Plugin<RuntimeServices>>
  /** What the installation's environment holds besides, a stored secret included. */
  readonly env?: Record<string, string>
}

/** One process lifetime on the scratch home: built-ins, the agent loop, a workspace root, the runtime and the seam. */
const boot = <A, E>(options: BootOptions, use: Effect.Effect<A, E, Kernel | Runtime | NodeServices.NodeServices>) => {
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution, agentLoop],
    plugins: [fixtureWorkspace({ root: options.dirs.workspace, withoutThread: options.dirs.home }), options.runtime, ...options.plugins],
  })
  // `false` is not strict: it says so explicitly, so a case never inherits the mode of another.
  const provider = ConfigProvider.fromEnv({
    env: { ...options.env, NOTRECODE_HOME: options.dirs.home, NOTRECODE_EXTERNAL_QUOTA_HOLDS: options.strict ? 'true' : 'false' },
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(provider))
  // The provider is also handed to the test itself: a runtime reads its own settings (strict quota, its `auth`) when a
  // turn is claimed, in the context of the call that started it.
  return use.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider), Effect.provide(runtime.pipe(Layer.provide(environment))))
}

const reasonOf = (runId: string) => Effect.map(detailOf(runId), run => run.reason ?? '')

describe("a Vibe turn's lease auth policy", () => {
  live(
    "carries the runtime's oidc policy to the account seam before it starts one CLI",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
        const runtime = withServices(vibeRuntime({ binary: process.execPath, args: [dirs.fakeVibe], auth: 'oidc' }), NodeServices.layer)
        yield* boot(
          {
            dirs,
            runtime,
            strict: true,
            plugins: [accountsSeam({ asked, profileDir: `${dirs.home}/profiles/vibe/vibe-mine` })],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('hello')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
            assert.strictEqual(run.state, 'completed')
            // One spawn, running the subscription login the policy named: the environment and the lease agree.
            assert.include(textOf(yield* messagesOf(threadId)), 'oidc:true inheritedMistralKey:false')
            const requests = yield* Ref.get(asked)
            assert.isAtLeast(requests.length, 1, 'the seam answered')
            assert.strictEqual(requests[0]?.vibeAuth, 'oidc', 'the strict admission proves the login this turn will run')
            assert.strictEqual(requests.at(-1)?.vibeAuth, 'oidc', 'the lease the CLI starts under carries the same policy')
            assert.isTrue(
              requests.every(entry => entry.strictQuota === true),
              'a strict turn proves quota before anything starts',
            )
          }),
        )
      }),
    spawns(1),
  )

  live(
    'runs a lease that names the API-key mechanism on its key, under the oidc default too',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
        const runtime = withServices(vibeRuntime({ binary: process.execPath, args: [dirs.fakeVibe], auth: 'oidc' }), NodeServices.layer)
        // What ai-accounts leases once the subscription is spent (`vibe-credit.ts`).
        const environment = {
          VIBE_AUTH_MECHANISM: 'api_key',
          VIBE_CLI_OIDC_ENABLED: null,
          MISTRAL_API_KEY: 'secret:VIBE_LEASE_KEY',
        }
        yield* boot(
          {
            dirs,
            runtime,
            strict: true,
            plugins: [accountsSeam({ asked, profileDir: `${dirs.home}/profiles/api/mistral-key`, environment })],
            env: { NOTRECODE_SECRET_VIBE_LEASE_KEY: 'sk-sentinel-never-print-77ab' },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('hello')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
            assert.strictEqual(run.state, 'completed', yield* reasonOf(run.runId))
            const text = textOf(yield* messagesOf(threadId))
            assert.include(text, 'oidc:false inheritedMistralKey:true')
            assert.include(text, 'mechanism:api_key keyResolved:true')
            assert.notInclude(text, 'sk-sentinel-never-print')
            assert.include(text, 'profiles/api/mistral-key')
          }),
        )
      }),
    spawns(1),
  )

  live(
    'carries no policy on a turn that lets the CLI keep its own login',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
        const runtime = withServices(vibeRuntime({ binary: process.execPath, args: [dirs.fakeVibe], auth: 'oidc' }), NodeServices.layer)
        yield* boot(
          { dirs, runtime, strict: false, plugins: [accountsSeam({ asked, profileDir: `${dirs.home}/profiles/vibe/vibe-mine` })] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('hello')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
            assert.strictEqual(run.state, 'completed')
            const requests = yield* Ref.get(asked)
            assert.strictEqual(requests.length, 1)
            assert.isUndefined(requests[0]?.vibeAuth, 'a turn nobody bound sends exactly the request it always sent')
          }),
        )
      }),
    spawns(1),
  )

  live(
    'a refusal from the seam launches nothing and names the browser sign-in',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
        // A binary that is not installed: a launch would fail loudly instead of quietly proving nothing.
        const runtime = withServices(vibeRuntime({ binary: '/nonexistent/vibe', auth: 'oidc' }), NodeServices.layer)
        yield* boot(
          { dirs, runtime, strict: true, plugins: [accountsSeam({ asked, profileDir: `${dirs.home}/profiles/vibe/vibe-mine`, refuse: true })] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('hello')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
            assert.strictEqual(run.state, 'failed')
            const reason = yield* reasonOf(run.runId)
            assert.match(reason, /api-key/)
            assert.match(reason, /browser sign-in/)
            assert.notInclude(reason, 'could not start', 'the CLI was never started')
            assert.strictEqual(textOf(yield* messagesOf(threadId)).trim(), 'hello', 'the agent posted no answer')
            assert.strictEqual((yield* Ref.get(asked))[0]?.vibeAuth, 'oidc', 'the policy reached the seam before the refusal')
          }),
        )
      }),
    spawns(0),
  )
})
