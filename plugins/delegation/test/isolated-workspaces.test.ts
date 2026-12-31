import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { AgentLoopFailure, agentRun } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { runsCancel } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { triggersPlugin } from '@notrecode/triggers'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Logger, Ref, Schema, type Scope } from 'effect'
import { agentChildren, agentDelegate } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

/** Handed to the runtime below: the first two with settings of their own, `workspace` as a stand-in that fails on demand. */
const ownPlugins = new Set(['delegation', 'triggers', 'workspace'])

const NoConfig = Schema.Struct({})

const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 60 }, () => (_request: ModelRequest) => ({ text: ['done'] }))

class WorkspaceStorageFailure extends Schema.TaggedError<WorkspaceStorageFailure>()('WorkspaceStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What the workspace plugin answers a forced removal of a folder that lost its checkout and still holds files. */
class WorkspaceHasIgnoredFiles extends Schema.TaggedError<WorkspaceHasIgnoredFiles>()('WorkspaceHasIgnoredFiles', {
  files: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

const workspacesCreate = defineOperation({
  id: 'workspaces.create',
  kind: 'mutation',
  input: Schema.Struct({ thread: Schema.String, project: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ path: Schema.String, base: Schema.String }),
  error: WorkspaceStorageFailure,
})

const workspacesRemove = defineOperation({
  id: 'workspaces.remove',
  kind: 'mutation',
  input: Schema.Struct({ thread: Schema.String, confirm: Schema.Literal(true), force: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: WorkspaceHasIgnoredFiles,
})

interface WorkspaceLedger {
  readonly asked: Ref.Ref<ReadonlyArray<string>>
  readonly created: Ref.Ref<ReadonlyArray<string>>
  readonly removed: Ref.Ref<ReadonlyArray<string>>
  /** Threads still live when their workspace was removed: a slow removal kept them on the user's list. */
  readonly removedLive: Ref.Ref<ReadonlyArray<string>>
  readonly inFlight: Ref.Ref<number>
}

const ledger = Effect.all({
  asked: Ref.make<ReadonlyArray<string>>([]),
  created: Ref.make<ReadonlyArray<string>>([]),
  removed: Ref.make<ReadonlyArray<string>>([]),
  removedLive: Ref.make<ReadonlyArray<string>>([]),
  inFlight: Ref.make(0),
})

/** Checkouts held until the test opens `gate`; `reached` fires once `at` of them are in flight together. */
interface Hold {
  readonly gate: Deferred.Deferred<void>
  readonly reached: Deferred.Deferred<void>
  readonly at: number
}

/**
 * A workspace plugin that fails the `failAt`-th create with the storage error the live serve answered, and, given `hold`,
 * keeps every checkout in flight until the test lets them go. Given `keeps`, it refuses each removal for those files. What it records is what the batch asked of it.
 */
const workspaceFixture = (input: {
  readonly ledger: WorkspaceLedger
  readonly failAt?: number
  readonly hold?: Hold
  readonly keeps?: ReadonlyArray<string>
}) =>
  definePlugin({
    id: 'fixture-workspace',
    version: '1.0.0',
    operations: [workspacesCreate, workspacesRemove],
    setup: Effect.succeed([
      contribute(workspacesCreate).impl({
        name: 'fixture',
        strength: 'default',
        run: create =>
          Effect.gen(function* () {
            const asked = yield* Ref.updateAndGet(input.ledger.asked, threads => [...threads, create.thread])
            const running = yield* Ref.updateAndGet(input.ledger.inFlight, count => count + 1)
            const hold = input.hold
            if (hold !== undefined && running === hold.at) yield* Deferred.succeed(hold.reached, undefined)
            yield* (hold === undefined ? Effect.void : Deferred.await(hold.gate)).pipe(Effect.ensuring(Ref.update(input.ledger.inFlight, count => count - 1)))
            if (asked.length === input.failAt)
              return yield* new WorkspaceStorageFailure({ message: 'Failed to execute statement', hint: 'Retry once the database is free.' })
            yield* Ref.update(input.ledger.created, threads => [...threads, create.thread])

            return { path: `/tmp/workspace-${create.thread}`, base: 'main' }
          }),
      }),
      contribute(workspacesRemove).impl({
        name: 'fixture',
        strength: 'default',
        run: remove =>
          Effect.gen(function* () {
            const thread = yield* Effect.orDie((yield* Kernel).invoke(threadsGet, { thread: remove.thread }))
            if (thread.archivedAt === null) yield* Ref.update(input.ledger.removedLive, threads => [...threads, remove.thread])
            if (input.keeps !== undefined) return yield* new WorkspaceHasIgnoredFiles({ files: input.keeps, hint: 'Save them first.' })
            yield* Ref.update(input.ledger.removed, threads => [...threads, remove.thread])

            return { removed: true }
          }),
      }),
    ]),
  })

/** Records every child thread the batch created, in order, so a test can ask what became of it. */
const childThreads = (children: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-child-threads',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(threadsCreate).observe({
        name: 'children',
        tap: event =>
          event._tag === 'Succeeded' && event.input.title !== 'parent' ? Ref.update(children, threads => [...threads, event.output.id]) : Effect.void,
      }),
    ]),
  })

const session = <A, E>(input: { readonly home: string; readonly plugins: ReadonlyArray<Plugin<never>> }, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          defaultAgent: 'worker',
          agents: [{ id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: do the task and answer briefly.', tools: [] }],
        }),
      ],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution.filter(entry => !ownPlugins.has(entry.id)), ...extra],
    plugins: [
      triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
      delegationPlugin({ stagger: { enabled: false } }),
      ...input.plugins,
    ],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: input.home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

const alice = human('alice', { correlationId: 'test' })

const scratchHome = Effect.flatMap(Effect.service(FileSystem.FileSystem), fs => fs.makeTempDirectoryScoped({ prefix: 'notrecode-isolated-' }))

const parentIn = (project: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'parent', project })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Split the fruit count.' }] })

    return thread.id
  }).pipe(Effect.provideService(CurrentInvocation, alice))

const tasks: readonly [{ readonly task: string; readonly title: string }, ...ReadonlyArray<{ readonly task: string; readonly title: string }>] = [
  { task: 'Task: apples', title: 'apples' },
  { task: 'Task: pears', title: 'pears' },
  { task: 'Task: plums', title: 'plums' },
]

const delegate = (input: { readonly threadId: string; readonly workspace: 'isolated' | 'shared'; readonly tasks?: typeof tasks }) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invoke(agentDelegate, { threadId: input.threadId, tasks: input.tasks ?? tasks, workspace: input.workspace }),
  ).pipe(Effect.provideService(CurrentInvocation, alice))

/** An undone child is archived. */
const archived = (thread: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(threadsGet, { thread })).pipe(
    Effect.map(found => found.archivedAt !== null),
    Effect.provideService(CurrentInvocation, alice),
  )

const childrenOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentChildren, { threadId })).pipe(Effect.provideService(CurrentInvocation, alice))

const hold = (at: number) => Effect.all({ gate: Deferred.make<void>(), reached: Deferred.make<void>(), at: Effect.succeed(at) })

/**
 * Delegates while every checkout is held: once `hold.at` are in flight, the batch gets a long head start to ask for more
 * before the checkouts are let go. Answers the batch and how many checkouts were in flight at that point.
 */
const delegateHeld = (input: { readonly threadId: string; readonly tasks: typeof tasks; readonly hold: Hold; readonly ledger: WorkspaceLedger }) =>
  Effect.gen(function* () {
    const batch = yield* Effect.forkChild(delegate({ threadId: input.threadId, workspace: 'isolated', tasks: input.tasks }))
    yield* Deferred.await(input.hold.reached)
    yield* Effect.replicateEffect(Effect.yieldNow, 500, { discard: true })
    const inFlight = yield* Ref.get(input.ledger.inFlight)
    yield* Deferred.succeed(input.hold.gate, undefined)

    return { delegated: yield* Fiber.join(batch), inFlight }
  })

describe('a delegated batch in isolated workspaces', () => {
  it.live('a failed workspace names the workspace error, not a missing plugin', () =>
    Effect.gen(function* () {
      const home = yield* scratchHome
      const workspaces = yield* ledger
      yield* session(
        { home, plugins: [workspaceFixture({ ledger: workspaces, failAt: 1 })] },
        Effect.gen(function* () {
          const parent = yield* parentIn(home)
          const failure = yield* Effect.flip(delegate({ threadId: parent, workspace: 'isolated' }))
          assert.strictEqual(failure._tag, 'DelegationFailure')
          assert.include(failure.message, 'WorkspaceStorageFailure: Failed to execute statement')
          assert.strictEqual(failure.hint, 'Retry once the database is free.')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a refused input names the operation and the field, never the value', () =>
    Effect.gen(function* () {
      const home = yield* scratchHome
      const strictCreate = defineOperation({
        id: 'workspaces.create',
        kind: 'mutation',
        input: Schema.Struct({ thread: Schema.String, project: Schema.Literal('elsewhere') }),
        output: Schema.Struct({ path: Schema.String, base: Schema.String }),
      })
      const strict = definePlugin({
        id: 'fixture-strict-workspace',
        version: '1.0.0',
        operations: [strictCreate],
        setup: Effect.succeed([
          contribute(strictCreate).impl({ name: 'fixture', strength: 'default', run: () => Effect.succeed({ path: '/tmp/workspace', base: 'main' }) }),
        ]),
      })
      yield* session(
        { home, plugins: [strict] },
        Effect.gen(function* () {
          const parent = yield* parentIn(home)
          const failure = yield* Effect.flip(delegate({ threadId: parent, workspace: 'isolated' }))
          assert.strictEqual(failure._tag, 'DelegationFailure')
          assert.include(failure.message, 'the field `project` is not what workspaces.create accepts')
          assert.notInclude(`${failure.message} ${failure.hint}`, home, 'the refused value stays out of the text')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a workspace that fails mid-batch leaves no child thread, workspace or row behind', () =>
    Effect.gen(function* () {
      const home = yield* scratchHome
      const workspaces = yield* ledger
      const children = yield* Ref.make<ReadonlyArray<string>>([])
      yield* session(
        { home, plugins: [workspaceFixture({ ledger: workspaces, failAt: 2 }), childThreads(children)] },
        Effect.gen(function* () {
          const parent = yield* parentIn(home)
          yield* Effect.flip(delegate({ threadId: parent, workspace: 'isolated' }))
          const created = yield* Ref.get(children)
          assert.isAbove(created.length, 0, 'the batch created children before the failure')
          for (const thread of created) assert.isTrue(yield* archived(thread), `child ${thread} is archived`)
          const removed = yield* Ref.get(workspaces.removed)
          for (const thread of yield* Ref.get(workspaces.asked)) assert.include(removed, thread, `the workspace asked for ${thread} is removed`)
          assert.deepStrictEqual(yield* Ref.get(workspaces.removedLive), [], 'each child is archived before its workspace is removed')
          assert.lengthOf(yield* childrenOf(parent), 0, 'no delegation row holds a maxChildren slot')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an agent whose batch fails half way has the child already at work stopped by force', () =>
    Effect.gen(function* () {
      const home = yield* scratchHome
      const workspaces = yield* ledger
      const starts = yield* Ref.make(0)
      const forced = yield* Ref.make<ReadonlyArray<string>>([])
      const secondStartFails = definePlugin({
        id: 'fixture-second-start-fails',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(agentRun).around({
            name: 'second-fails',
            wrap: next => input =>
              Effect.flatMap(
                Ref.updateAndGet(starts, count => count + 1),
                count => (count === 2 ? Effect.fail(new AgentLoopFailure({ message: 'no start', hint: 'none' })) : next(input)),
              ),
          }),
          // In line, and inside the guards of both operations: a refused stop never gets here.
          contribute(runsCancel).around({
            name: 'forced',
            wrap: next => input => (input.force === true ? Ref.update(forced, seen => [...seen, input.runId]) : Effect.void).pipe(Effect.andThen(next(input))),
          }),
        ]),
      })
      yield* session(
        { home, plugins: [workspaceFixture({ ledger: workspaces }), secondStartFails] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const parent = yield* parentIn(home)
          const agent = { id: 'agent:worker', kind: 'agent', onBehalfOf: alice.participant } as const
          const failed = yield* kernel
            .invoke(agentDelegate, {
              threadId: parent,
              tasks: [
                { task: 'Task: apples', agent: 'worker' },
                { task: 'Task: pears', agent: 'worker' },
              ],
              workspace: 'isolated',
            })
            .pipe(withInvocation({ participant: agent, scope: { thread: parent }, correlationId: 'undo' }), Effect.flip)
          assert.include(failed.message, 'no start', 'the batch failed at its second start')
          assert.lengthOf(yield* Ref.get(forced), 1, 'the undo stops the one child that had started')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a folder the installation made for a child of a shared batch goes with the batch', () =>
    Effect.gen(function* () {
      const home = yield* scratchHome
      const workspaces = yield* ledger
      const starts = yield* Ref.make(0)
      // What `workspace.autoWorkspace` does before a thread's first turn; the second child then fails to start.
      const automatic = definePlugin({
        id: 'fixture-automatic-workspace',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(agentRun).around({
            name: 'automatic',
            wrap: next => input =>
              Effect.gen(function* () {
                if ((yield* Ref.updateAndGet(starts, count => count + 1)) === 2) return yield* new AgentLoopFailure({ message: 'no start', hint: 'none' })
                yield* (yield* Kernel).invoke(workspacesCreate, { thread: input.threadId }).pipe(Effect.orDie)

                return yield* next(input)
              }),
          }),
        ]),
      })
      yield* session(
        { home, plugins: [workspaceFixture({ ledger: workspaces }), automatic] },
        Effect.gen(function* () {
          const failed = yield* Effect.flip(delegate({ threadId: yield* parentIn(home), workspace: 'shared' }))
          assert.include(failed.message, 'no start', 'the batch failed at its second start')
          const made = yield* Ref.get(workspaces.created)
          assert.lengthOf(made, 1, 'the first child got a folder')
          assert.include(yield* Ref.get(workspaces.removed), made[0], 'its folder is removed; a child without one has nothing to remove')
          assert.deepStrictEqual(yield* Ref.get(workspaces.removedLive), [], 'after its thread was archived')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a workspace the undo may not remove is named with the files it was kept for', () =>
    Effect.gen(function* () {
      const home = yield* scratchHome
      const workspaces = yield* ledger
      const logged: Array<string> = []
      const capture = Logger.make(({ message }) => {
        logged.push(JSON.stringify(message))
      })
      yield* session(
        { home, plugins: [workspaceFixture({ ledger: workspaces, failAt: 1, keeps: ['shot.png', 'report.md'] })] },
        Effect.gen(function* () {
          const parent = yield* parentIn(home)
          const failure = yield* Effect.flip(delegate({ threadId: parent, workspace: 'isolated' }))
          assert.include(failure.message, 'WorkspaceStorageFailure', 'the batch still answers why it failed')
          assert.deepStrictEqual(yield* Ref.get(workspaces.removed), [])
        }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([capture]))),
      )
      const kept = logged.filter(line => line.includes('an undone batch kept a workspace folder for its files'))
      assert.isAbove(kept.length, 0, 'the refusal is not dropped')
      for (const line of kept) assert.include(line, '"files":["shot.png","report.md"]')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live(
    'the batch checks its workspaces out side by side, not one after the other',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const workspaces = yield* ledger
        const held = yield* hold(tasks.length)
        yield* session(
          { home, plugins: [workspaceFixture({ ledger: workspaces, hold: held })] },
          Effect.gen(function* () {
            const parent = yield* parentIn(home)
            const { delegated, inFlight } = yield* delegateHeld({ threadId: parent, tasks, hold: held, ledger: workspaces })
            assert.strictEqual(inFlight, 3, 'every workspace of the batch was in flight at once')
            assert.deepStrictEqual(
              delegated.children.map(child => child.title),
              ['apples', 'pears', 'plums'],
              'children keep task order',
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a large batch checks out at most four workspaces at once',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const workspaces = yield* ledger
        const held = yield* hold(4)
        const six: typeof tasks = [
          ...tasks,
          { task: 'Task: figs', title: 'figs' },
          { task: 'Task: kiwis', title: 'kiwis' },
          { task: 'Task: limes', title: 'limes' },
        ]
        yield* session(
          { home, plugins: [workspaceFixture({ ledger: workspaces, hold: held })] },
          Effect.gen(function* () {
            const parent = yield* parentIn(home)
            const { delegated, inFlight } = yield* delegateHeld({ threadId: parent, tasks: six, hold: held, ledger: workspaces })
            assert.strictEqual(inFlight, 4, 'four checkouts in flight, never more')
            assert.lengthOf(delegated.children, 6)
            assert.lengthOf(yield* Ref.get(workspaces.created), 6)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
