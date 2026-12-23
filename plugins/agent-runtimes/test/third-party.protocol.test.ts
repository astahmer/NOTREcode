import { EventBus, EventBuses } from '@notrecode/events-bus'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { protocolRegistry } from '@notrecode/agent-runtime-contracts/protocol'
import { harnessVersionTargets } from '@notrecode/agent-runtime-contracts/version-targets'
import { fakeProtocol, protocolCases } from '@notrecode/agent-runtime-contracts/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { Effect, Layer, Option, Schema } from 'effect'
import { builtinProtocols, externalAgentPlugin, withProtocols } from '../src/index.ts'
import { live, messagesOf, firstBootInSetup, scratch, session, sessionMarkers, spawns, textOf, threadWith, type Scratch } from './harness.ts'

firstBootInSetup()

/** Provides a plugin's spawner from the test entry point, as an entry point does at boot. */
const withSpawner = <R, Provided>(plugin: Plugin<R>, services: Layer.Layer<Provided>): Plugin<Exclude<R, Provided>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** Registers the operation the runtimes append to; `@notrecode/ai-accounts` does this in a real installation. */
const versionTargetsPlugin = definePlugin({
  id: 'test-version-targets',
  version: '1',
  operations: [harnessVersionTargets],
  setup: Effect.succeed([contribute(harnessVersionTargets).impl({ name: 'targets', run: () => Effect.succeed([]) })]),
})

/** One process lifetime whose only external runtime is the one `plugins` names, reporting what it loaded. */
const versionTargets = (plugins: ReadonlyArray<Plugin<EventBus>>) =>
  Effect.flatMap(scratch, options =>
    session(
      {
        ...options,
        mode: 'claude',
        plugins,
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        return yield* kernel.invoke(harnessVersionTargets, {})
      }),
    ),
  )

/**
 * One process lifetime on a scratch home whose only runtimes are the providers' own: each names its protocol by id, and
 * the harness provides the protocols as the layer, so nothing passes them to one runtime.
 */
const providerTurn = <A, E>(use: (dirs: Scratch) => Effect.Effect<A, E, Kernel | NodeServices.NodeServices>) =>
  Effect.flatMap(scratch, dirs =>
    session(
      {
        ...dirs,
        mode: 'protocols',
        providers: [
          {
            definition: {
              id: 'fake-cli',
              description: 'A CLI this repository does not ship.',
              protocol: 'fake-cli',
              binary: process.execPath,
              args: [dirs.protocolCli],
            },
            protocols: [fakeProtocol],
          },
        ],
      },
      use(dirs),
    ),
  )

/** The refusal a boot raises for an id nothing registered, as the fields a message needs. */
const Refusal = Schema.Struct({
  _tag: Schema.Literal('UnknownProtocol'),
  protocol: Schema.String,
  known: Schema.Array(Schema.String),
  hint: Schema.String,
})

describe('a protocol this repository does not ship', () => {
  it.effect('runs as an external agent beside the built-in runtimes', () =>
    Effect.gen(function* () {
      const runtime = externalAgentPlugin(
        { id: 'fake-cli', description: 'A CLI this repository does not ship.', protocol: 'fake-cli' },
        { protocols: [fakeProtocol] },
      )
      const targets = yield* versionTargets([withSpawner(runtime, NodeServices.layer), versionTargetsPlugin])
      assert.deepStrictEqual(
        targets.find(target => target.agent === 'fake-cli'),
        { agent: 'fake-cli', protocol: 'fake-cli', binary: 'fake-cli', args: [] },
      )
      // The built-ins are still there: a provider adds itself, it does not replace them.
      assert.isTrue(targets.some(target => target.agent === 'claude-code'))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  live(
    'one turn runs through a third-party protocol: its CLI answers and the reply lands in the thread',
    () =>
      providerTurn(() =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('hello from a CLI this repository does not ship')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'fake-cli', wait: true })
          assert.isTrue(started.started)
          assert.strictEqual(started.state, 'completed')

          const messages = yield* messagesOf(threadId)
          // The fixture CLI's answer, on the protocol's own line format: it never prints claude's or codex's shapes.
          assert.include(textOf(messages), 'fake-cli heard: hello from a CLI this repository does not ship')
          // The session the fixture named is what a follow-up turn would resume.
          assert.deepStrictEqual(sessionMarkers(messages), ['fake-session'])
        }),
      ),
    spawns(1),
  )

  it.effect('an id nothing registered is refused at boot, naming the id and the protocols this boot loaded', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        Effect.scoped(
          Effect.flatMap(Layer.build(Layer.mergeAll(NodeServices.layer, withProtocols([fakeProtocol]), EventBuses.layerInProcess())), context =>
            Effect.provide(externalAgentPlugin({ id: 'nope-cli', description: 'Names a protocol nothing registered.', protocol: 'nope' }).setup, context),
          ),
        ),
      )
      const refusal = Schema.decodeUnknownSync(Refusal)(refused)
      assert.strictEqual(refusal.protocol, 'nope')
      assert.include(refusal.known, 'fake-cli')
      assert.include(refusal.known, 'claude-code')
      // The hint names what to do instead of leaving the provider with a Schema error or a silent default.
      assert.include(refusal.hint, 'fake-cli')
    }),
  )

  it.effect('every protocol obeys the same cases, the fake and the built-ins alike', () =>
    Effect.sync(() => {
      for (const protocol of [fakeProtocol, ...builtinProtocols]) {
        for (const protocolCase of protocolCases) {
          const { ok, observed } = protocolCase.verify(protocol)
          assert.isTrue(ok, `${protocol.id}: ${protocolCase.name}: ${JSON.stringify(observed)}`)
        }
      }
    }),
  )

  it.effect('an id nothing registered is not resolved, so the runtime can name the ids it has', () =>
    Effect.sync(() => {
      const registry = protocolRegistry(builtinProtocols)
      assert.isTrue(Option.isNone(registry.of('fake-cli')))
      assert.deepStrictEqual(registry.known(), ['claude-code', 'codex', 'codex-app-server', 'opencode', 'copilot', 'vibe', 'pi', 'antigravity'])
      assert.isTrue(Option.isSome(protocolRegistry([...builtinProtocols, fakeProtocol]).of('fake-cli')))
    }),
  )
})
