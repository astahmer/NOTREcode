import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { builtin, local, type Runtime, type RuntimeServices } from '@notrecode/runtime'
import { withoutToolingBuiltins } from '@notrecode/runtime/testing'
import { runsGet } from '@notrecode/runs'
import { type Message, messagesList, threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Clock, ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, Ref, Schema, type Scope } from 'effect'
import { agentExternalAccount, type ExternalAccountLease, ExternalAccountUnavailable } from '@notrecode/agent-runtime-contracts/accounts'
import { vibeRuntime } from '@notrecode/agent-runtimes'
import { fleetEnroll, runWorker } from '@notrecode/fleet'
import { backlogCreate, backlogGet, backlogStart } from '../src/contracts.ts'
import { backlogPlugin, type BacklogPluginOptions } from '../src/plugin.ts'
import { as, scratch, untilItem } from './harness.ts'
import { hostedTestFleetPlugin } from '@notrecode/fleet/testing'

/**
 * A bound `backlog.start` names its executor: `execution: { workerId, account }` is the worker whose CLI profile holds
 * the account, and that account is the only one the turn may run as. Every case boots a real coordinator, two real
 * loopback workers and the fake Vibe CLI, so the two synthetic accounts are two profiles on two workers and "which
 * fixture ran" is what the CLI printed, not what a stub was told.
 */

const NoConfig = Schema.Struct({})

const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom, NodeSocket.layerWebSocketConstructor)

/**
 * Two worker processes, their snapshots and at least one remote CLI turn: the budget bounds a hung case, it asserts no
 * speed.
 */
const deadline = 90_000

const bound = (name: string, test: () => Effect.Effect<void, unknown, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), platformLayer)), deadline)

const owner: Participant = { id: 'human:owner', kind: 'human' }
const peer: Participant = { id: 'agent:alice', kind: 'agent' }

/** The worker each synthetic account's CLI profile lives on. Never a credential: the fake CLI only prints the path. */
const workersOf = new Map([
  ['vibe-w1', 'w1'],
  ['vibe-w2', 'w2'],
  ['vibe-spent', 'w1'],
])

const profileOf = (worker: string) => `/srv/notrecode/${worker}/vibe`

/** What one lease asked the account seam: the quota rule, and the exact account a bound turn names. */
interface Asked {
  readonly strict: boolean
  readonly required: string | null
}

/**
 * The two accounts, as the account plugin's seam answers it: a request naming an account is that account or a refusal,
 * never another one, and a spent plan answers with the reset that holds it.
 */
const accountsOnWorkers = (asked: Ref.Ref<ReadonlyArray<Asked>>) =>
  definePlugin({
    id: 'fixture-bound-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'two-workers',
        run: request =>
          Effect.gen(function* () {
            yield* Ref.update(asked, list => [...list, { strict: request.strictQuota === true, required: request.requiredAccount ?? null }])
            const wanted = request.requiredAccount ?? 'vibe-w1'
            const worker = workersOf.get(wanted)
            if (worker === undefined)
              return yield* new ExternalAccountUnavailable({
                agent: request.agent,
                message: `this installation has no account ${wanted}`,
                hint: 'Name an account `notre accounts list` shows, or add one with accounts.add, then start the item again.',
              })
            const lease: ExternalAccountLease = { account: wanted, environment: { VIBE_HOME: profileOf(worker) }, host: worker }
            if (wanted !== 'vibe-spent') return lease
            const until = (yield* Clock.currentTimeMillis) + 900_000
            return yield* new ExternalAccountUnavailable({
              agent: request.agent,
              message: `${wanted} is spent on ${worker} until ${new Date(until).toISOString()}`,
              hint: `Wait for that reset, or start the item on the worker that holds another account (\`notre accounts list\` shows where each one lives).`,
              resetAt: until,
            })
          }),
      }),
    ]),
  })

/** The thread's own directory when the call carries the thread, as a per-thread workspace plugin answers it. */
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
          Effect.map(Effect.service(CurrentInvocation), invocation => ({
            root: invocation.scope.thread === undefined ? options.withoutThread : options.root,
          })),
      }),
    ]),
  })

/** Holds every `threads.create` until the case releases it, so a start can be observed while it is still preparing. */
const heldThreads = (gate: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-held-threads',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(threadsCreate).around({
        name: 'hold',
        band: 'policy',
        wrap: next => input => Effect.andThen(Deferred.await(gate), next(input)),
      }),
    ]),
  })

/** Refuses the start to anyone but the installation owner: a peer with generic invoke access books nothing. */
const ownerOnly = (granted: Participant) =>
  definePlugin({
    id: 'fixture-owner-guard',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(backlogStart).admit({
        name: 'owner-only',
        guard: () =>
          Effect.map(CurrentInvocation, invocation =>
            invocation.participant.id === granted.id
              ? Verdict.allow
              : Verdict.deny(
                  `starting work with a named executor belongs to the installation owner (${granted.id}); a peer with generic invoke access may not book a worker or an account`,
                ),
          ),
      }),
    ]),
  })

/** Provides a plugin's setup services from the test entry point, as the real CLI does at boot. */
const withSpawner = <R, Provided>(plugin: Plugin<R>, services: Layer.Layer<Provided>): Plugin<Exclude<R, Provided>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

interface Fixture {
  readonly dirs: Effect.Success<typeof scratch>
  readonly asked: Ref.Ref<ReadonlyArray<Asked>>
}

/** One scratch installation: the built-ins a boot loads, the backlog board, the coordinator and the fake Vibe CLI. */
const boot = <A, E>(
  options: {
    readonly slots?: Readonly<Record<string, number>>
    readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  },
  use: (fixture: Fixture) => Effect.Effect<A, E, Kernel | Runtime | NodeServices.NodeServices>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    // A workspace always has files: the worker's snapshot carries the thread's content from here.
    yield* fs.writeFileString(path.join(dirs.workspace, 'README.md'), '# fixture\n')
    const fakeVibe = yield* path.fromFileUrl(new URL('../../agent-runtimes/test/fixtures/fake-vibe.mjs', import.meta.url))
    const settings: BacklogPluginOptions = { slots: options.slots ?? {} }
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: distribution => [
        // A fixture workspace root serves the turns here, so the tooling a default installation ships (the queue, and the
        // `workspace` and `tools` it requires) stays out.
        ...withoutToolingBuiltins(distribution).filter(entry => entry.id !== 'backlog'),
        builtin({
          id: 'agent-loop',
          description: 'The native agent loop; every case here starts an external CLI turn instead.',
          enabledByDefault: true,
          config: NoConfig,
          plugins: () => [agentLoopPlugin()],
        }),
        builtin({ id: 'backlog', description: 'backlog', enabledByDefault: true, config: NoConfig, plugins: () => [backlogPlugin(settings)] }),
      ],
      plugins: [
        fixtureWorkspace({ root: dirs.workspace, withoutThread: dirs.home }),
        withSpawner(vibeRuntime({ binary: process.execPath, args: [fakeVibe] }), NodeServices.layer),
        withSpawner(hostedTestFleetPlugin({ listen: { host: '127.0.0.1', port: 0 } }), NodeServices.layer),
        accountsOnWorkers(asked),
        ...(options.plugins ?? []),
      ],
    })
    const environment = Layer.mergeAll(platformLayer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: dirs.home } })))
    return yield* use({ dirs, asked }).pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
  })

/** Two real workers joined to this coordinator: one per synthetic account's home. Detached, so a case interrupts them. */
const joinWorkers = (home: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const path = yield* Path.Path
    const enrollment = yield* kernel.invoke(fleetEnroll, {})
    const join = (workerId: string) =>
      Effect.gen(function* () {
        const joined = yield* Deferred.make<void>()
        const fiber = yield* Effect.forkDetach(
          Effect.scoped(
            runWorker({
              url: enrollment.url,
              token: enrollment.token,
              workerId,
              homeDirectory: path.join(home, workerId),
              onJoined: Deferred.succeed(joined, undefined),
            }),
          ).pipe(Effect.provide(platformLayer)),
        )
        yield* Deferred.await(joined).pipe(Effect.timeout('20 seconds'))

        return fiber
      })
    const w1 = yield* join('w1')
    const w2 = yield* join('w2')

    return [w1, w2] as const
  })

const stop = (fibers: ReadonlyArray<Fiber.Fiber<unknown, unknown>>) => Effect.forEach(fibers, fiber => Fiber.interrupt(fiber), { discard: true })

const textOf = (messages: ReadonlyArray<Message>) =>
  messages
    .flatMap(message => message.parts)
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')

const threadText = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 200 }), page => textOf(page.messages)))

const linksOf = (links: ReadonlyArray<{ readonly type: string; readonly target: string }>) => links.map(link => `${link.type}:${link.target}`)

describe('backlog bound executor', () => {
  bound('a bound start runs the named account on the worker that holds it', () =>
    boot({}, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const workers = yield* joinWorkers(fixture.dirs.home)
        yield* Effect.gen(function* () {
          const item = yield* kernel.invoke(backlogCreate, { title: 'Bound', status: 'todo' }).pipe(as(owner))
          const started = yield* kernel
            .invoke(backlogStart, { id: item.id, agent: 'vibe', execution: { workerId: 'w1', account: 'vibe-w1' }, wait: true })
            .pipe(as(owner))

          const run = yield* kernel.invoke(runsGet, { runId: started.runId })
          assert.strictEqual(run.state, 'completed', run.reason ?? '')
          assert.deepInclude(run.output, { ranOn: 'w1', account: 'vibe-w1' }, 'the run names the worker and the account it ran as')

          const board = yield* kernel.invoke(backlogGet, { id: item.id })
          assert.strictEqual(board.item.status, 'doing')
          assert.include(linksOf(board.item.links), 'host:w1', 'the attempt holds a slot on the worker it was bound to')

          const text = yield* threadText(started.threadId)
          assert.include(text, `profile:${profileOf('w1')}`, 'the CLI ran with the profile that lives on the named worker')
          assert.notInclude(text, profileOf('w2'), 'the other worker’s profile never ran')
          assert.strictEqual(text.split('prompt:').length - 1, 1, 'exactly one CLI process ran')
          assert.deepStrictEqual(yield* Ref.get(fixture.asked), [
            { strict: true, required: 'vibe-w1' },
            { strict: true, required: 'vibe-w1' },
          ])

          // A binding is exclusive with the legacy fields: naming both is a refusal, not a silent pick of one.
          const ambiguous = yield* kernel.invoke(backlogCreate, { title: 'Ambiguous', status: 'todo' }).pipe(as(owner))
          const refused = yield* Effect.flip(
            kernel.invoke(backlogStart, { id: ambiguous.id, host: 'w2', execution: { workerId: 'w1', account: 'vibe-w1' } }).pipe(as(owner)),
          )
          assert.strictEqual(refused._tag, 'ItemInvalid', 'a bound start cannot also name a legacy host')
          const untouched = yield* kernel.invoke(backlogGet, { id: ambiguous.id })
          assert.isNull(untouched.item.claim, 'the refused start reserved nothing')
          assert.notInclude(linksOf(untouched.item.links), 'host:w2')
        }).pipe(Effect.ensuring(stop(workers)))
      }),
    ),
  )

  bound('a bound start that names another worker, an unknown account or a peer starts nothing', () =>
    boot({ plugins: [ownerOnly(owner)] }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const workers = yield* joinWorkers(fixture.dirs.home)
        yield* Effect.gen(function* () {
          const threadsBefore = (yield* kernel.invoke(threadsList, {})).threads.length

          // The account lives on w1; the start named w2. Nothing runs, and the reason says where the profile is.
          const wrong = yield* kernel.invoke(backlogCreate, { title: 'Wrong worker', status: 'todo' }).pipe(as(owner))
          const elsewhere = yield* kernel
            .invoke(backlogStart, { id: wrong.id, agent: 'vibe', execution: { workerId: 'w2', account: 'vibe-w1' }, wait: true })
            .pipe(as(owner))
          const elsewhereRun = yield* kernel.invoke(runsGet, { runId: elsewhere.runId })
          assert.strictEqual(elsewhereRun.state, 'failed')
          assert.include(elsewhereRun.reason ?? '', 'and this start named w2')
          assert.notInclude(yield* threadText(elsewhere.threadId), 'prompt:', 'no CLI process ran on either worker')

          // The seam has no such account: a refusal, before any CLI or any worker is contacted.
          const unknown = yield* kernel.invoke(backlogCreate, { title: 'Unknown account', status: 'todo' }).pipe(as(owner))
          const missing = yield* kernel
            .invoke(backlogStart, { id: unknown.id, agent: 'vibe', execution: { workerId: 'w1', account: 'vibe-nope' }, wait: true })
            .pipe(as(owner))
          const missingRun = yield* kernel.invoke(runsGet, { runId: missing.runId })
          assert.strictEqual(missingRun.state, 'failed')
          assert.include(missingRun.reason ?? '', 'this installation has no account vibe-nope')
          assert.notInclude(yield* threadText(missing.threadId), 'prompt:')

          // A peer with generic invoke access is refused before a reservation, a thread or a launch.
          const denied = yield* kernel.invoke(backlogCreate, { title: 'Peer', status: 'todo' }).pipe(as(owner))
          const refused = yield* Effect.flip(
            kernel.invoke(backlogStart, { id: denied.id, agent: 'vibe', execution: { workerId: 'w1', account: 'vibe-w1' } }).pipe(as(peer)),
          )
          assert.strictEqual(refused._tag, 'OperationDenied')
          const after = yield* kernel.invoke(backlogGet, { id: denied.id })
          assert.isNull(after.item.claim, 'the refused peer left no claim')
          assert.deepStrictEqual(after.item.links, [], 'and reserved no host')
          assert.strictEqual(after.item.status, denied.status)

          // A refused turn keeps its thread (the refusal is the run's own reason), and the peer's call never got one: three
          // starts, two threads, no CLI process either way.
          assert.lengthOf((yield* kernel.invoke(threadsList, {})).threads, threadsBefore + 2)
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.asked)).map(ask => ask.required),
            ['vibe-w1', 'vibe-nope'],
            'the peer never reached the account seam, and the unknown account was asked once',
          )
        }).pipe(Effect.ensuring(stop(workers)))
      }),
    ),
  )

  bound('a spent bound account waits on its reset and never switches worker', () =>
    boot({}, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const workers = yield* joinWorkers(fixture.dirs.home)
        yield* Effect.gen(function* () {
          const item = yield* kernel.invoke(backlogCreate, { title: 'Spent', status: 'todo' }).pipe(as(owner))
          const started = yield* kernel
            .invoke(backlogStart, { id: item.id, agent: 'vibe', execution: { workerId: 'w1', account: 'vibe-spent' }, wait: true })
            .pipe(as(owner))
          const run = yield* kernel.invoke(runsGet, { runId: started.runId })
          assert.strictEqual(run.state, 'waiting')
          assert.strictEqual(run.pendingWait?.kind, 'timer', 'the wait is the reset the account reported')
          assert.notInclude(yield* threadText(started.threadId), 'prompt:', 'no CLI process ran while the account is spent')
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.asked)).map(ask => ask.required),
            ['vibe-spent'],
            'the turn asked for the account it was bound to and no other',
          )
        }).pipe(Effect.ensuring(stop(workers)))
      }),
    ),
  )

  bound(
    'a host cap of one refuses a second bound start while the first is preparing',
    (): Effect.Effect<void, unknown, Scope.Scope | NodeServices.NodeServices> =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        yield* boot({ slots: { w1: 1 }, plugins: [heldThreads(gate)] }, fixture =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const workers = yield* joinWorkers(fixture.dirs.home)
            yield* Effect.gen(function* () {
              const first = yield* kernel.invoke(backlogCreate, { title: 'Preparing', status: 'todo' }).pipe(as(owner))
              const second = yield* kernel.invoke(backlogCreate, { title: 'Second', status: 'todo' }).pipe(as(owner))
              const threadsBefore = (yield* kernel.invoke(threadsList, {})).threads.length
              // The first start reserves its worker before it prepares, so it is held at `threads.create` with the slot taken.
              const preparing = yield* Effect.forkChild(
                Effect.result(
                  kernel.invoke(backlogStart, { id: first.id, agent: 'vibe', execution: { workerId: 'w1', account: 'vibe-w1' }, wait: true }).pipe(as(owner)),
                ),
              )
              yield* untilItem(first.id, item => item.claim !== null)

              const attempted = yield* kernel
                .invoke(backlogStart, { id: second.id, agent: 'vibe', execution: { workerId: 'w1', account: 'vibe-w2' } })
                .pipe(as(owner), Effect.result, Effect.timeoutOption('20 seconds'))
              assert.isTrue(Option.isSome(attempted), 'the second start is refused while the first is still preparing')
              const settled = Option.getOrUndefined(attempted)
              const refused = settled === undefined || settled._tag === 'Success' ? undefined : settled.failure
              assert.strictEqual(refused?._tag, 'TransitionRefused')
              if (refused?._tag === 'TransitionRefused') {
                assert.include(refused.message, 'w1 runs 1 of 1')
                assert.include(refused.message, `b:${first.id}`, 'the refusal names the attempt holding the slot')
              }
              const untouched = yield* kernel.invoke(backlogGet, { id: second.id })
              assert.isNull(untouched.item.claim, 'the refused start reserved nothing')
              assert.deepStrictEqual(untouched.item.links, [], 'and holds no slot of its own')
              assert.strictEqual(untouched.item.status, second.status)
              assert.lengthOf((yield* kernel.invoke(threadsList, {})).threads, threadsBefore, 'the refused start created no thread')

              yield* Deferred.succeed(gate, undefined)
              const outcome = yield* Fiber.join(preparing)
              assert.strictEqual(outcome._tag, 'Success', outcome._tag === 'Failure' ? String(outcome.failure) : '')
              assert.lengthOf((yield* kernel.invoke(threadsList, {})).threads, threadsBefore + 1, 'the held start created its one thread')
            }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined).pipe(Effect.andThen(stop(workers)))))
          }),
        )
      }),
  )
})
