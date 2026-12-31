/**
 * A round whose instruction was already posted, or whose turn already started, is retried without repeating either.
 *
 * A round is one journaled activity, but two of its effects live outside the journal: the instruction message on the plan's
 * thread and the `agent.turn` it starts. A crash between either effect and the round's commit used to repeat both on the
 * retry — a second message the agent answers again, and a second turn nobody asked for. The round's journal key is the
 * identity that fixes it: the instruction is posted under a correlation derived from it and the turn is started with a run
 * id derived from it, so a retry finds what it already did. Real SQLite, the real runs engine, the real plans plugin and a
 * scripted `agent.run` (a plugin, not a mock) that starts a real `agent.turn` row and can stop the round at either point.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Message, type MessagePart, messagesList, messagesSend, threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { AgentLoopSettings, agentRun, ThreadSettings, turnRunKind } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { type CheckDefinition, ProjectChecksOptions } from '@notrecode/project-checks/contracts'
import { projectChecksPlugin } from '@notrecode/project-checks'
import { runsStop, runsCompensate, runsGet, runsList, runsRetry, runsStart } from '@notrecode/runs'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { withoutToolingBuiltins } from '@notrecode/runtime/testing'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Option, Path, Ref, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { planRunKind } from '../src/contracts.ts'
import { type PlanDefinition, plansGet, plansStart } from '../src/index.ts'
import { plansPlugin } from '../src/index.ts'
import { alice } from './harness.ts'

/**
 * Real SQLite migrations, the built-ins and the run worker: measured over the 2 s default on a cold cache.
 */
const SLOW = 30_000

const NoConfig = Schema.Struct({})

/** A scratch home and the directory a `Checks` condition spawns its checks in. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-plan-round-' })
  const home = path.join(root, 'home')
  // plans.start fills the plan thread's route from the person's Use for new threads, as setup picks one.
  yield* fs.makeDirectory(home, { recursive: true })
  const startRoute = { model: 'scripted/default', account: null, effort: null }
  yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { builtin: { 'agent-loop': { config: { modelRoute: startRoute } } } } }))

  return { root, home }
})

/** The `workspaceRoot` a scenario's checks run in: the only implementation, so nothing outranks it. */
const scratchWorkspace = (root: string) =>
  definePlugin({
    id: 'plans-test-workspace',
    version: '0.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'plans-test', strength: 'normal', run: () => Effect.succeed({ root }) })]),
  })

class DeployRefused extends Schema.TaggedError<DeployRefused>()('DeployRefused', { message: Schema.String }) {}

/** Work a step declares: it leaves a message, then does what `next` says; a crash happens to the first such call only. */
const deploy = defineOperation({
  id: 'plans-test.deploy',
  kind: 'mutation',
  description: 'Publishes once per call.',
  input: Schema.Struct({ thread: Schema.String, says: Schema.String, next: Schema.Literals(['answer', 'crash', 'refuse', 'cancel']) }),
  output: Schema.Struct({}),
  error: DeployRefused,
})
type Deploy = typeof deploy.input.Type

/** The same crash in work that says it may run again. */
const crashOnce = defineOperation({
  id: 'plans-test.crash-once',
  kind: 'mutation',
  idempotent: true,
  description: 'Loses its first answer.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
})

const deployer = Effect.map(Ref.make(false), crashed =>
  definePlugin({
    id: 'plans-test-deployer',
    version: '0.0.0',
    operations: [deploy, crashOnce],
    setup: Effect.succeed([
      contribute(deploy).impl({
        name: 'plans-test',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.orDie(kernel.invoke(messagesSend, { thread: input.thread, parts: [{ _tag: 'Text', text: input.says }] }))
            if (input.next === 'crash' && !(yield* Ref.getAndSet(crashed, true))) return yield* Effect.die('crashed after the deploy, before its answer')
            if (input.next === 'refuse') return yield* new DeployRefused({ message: `${input.says} was refused` })
            if (input.next === 'cancel') {
              const [plan] = yield* Effect.orDie(kernel.invoke(runsList, { kind: planRunKind, threadId: input.thread, limit: 1 }))
              if (plan !== undefined) yield* Effect.orDie(kernel.invoke(runsStop, { runId: plan.runId }))
            }

            return {}
          }),
      }),
      contribute(crashOnce).impl({
        name: 'plans-test',
        run: () => Effect.flatMap(Ref.getAndSet(crashed, true), before => (before ? Effect.succeed({}) : Effect.die('crashed before its answer'))),
      }),
    ]),
  }),
)

/** The deploys a thread saw, oldest first. */
const deploysIn = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message =>
    message.parts.flatMap(part =>
      part._tag === 'Text' && 'text' in part && typeof part.text === 'string' && part.text.startsWith('deploy') ? [part.text] : [],
    ),
  )

/** What the scripted agent does with one `agent.run` call. Every case leaves the same thing behind: a real turn row. */
type RoundFault =
  /** Runs the native loop (`agent.run`'s own implementation), so the caller's grant decides. */
  | 'native'
  /** Crashes after the instruction was posted and before any turn row exists: the round never commits. */
  | 'die-before-turn'
  /** Starts the turn row, then crashes before the round commits: the turn exists, the round does not. */
  | 'die-after-turn-row'
  /** Starts the turn row and returns: the ordinary case. */
  | 'start'
  /** The plan is cancelled before the turn row exists, and the turn goes on until it is told to stop. */
  | 'cancel-before-turn'

/** The turn a scripted start journals: a well-formed `agent.turn` input, encoded as the JSON a run row carries. */
const turnInputOf = (threadId: string) =>
  Schema.decodeUnknownSync(Schema.Json)({ threadId, agent: 'default', model: 'offline/offline', user: alice.participant, project: null })

/**
 * The scripted `agent.run`: it starts a real `agent.turn` row instead of calling a model, so a scenario can count turns and
 * adopt one by id, and it crashes at the two points a retried round has to survive.
 */
const scriptedAgent = (input: { readonly faults: Ref.Ref<ReadonlyArray<RoundFault>>; readonly calls: Ref.Ref<ReadonlyArray<string | null>> }) =>
  definePlugin({
    id: 'plans-scripted-agent',
    version: '0.0.0',
    setup: Effect.map(Effect.all([Deferred.make<void>(), Deferred.make<void>()]), ([tooEarly, stopped]) => [
      contribute(runsStop).around({
        name: 'plans-test',
        band: 'outermost',
        wrap: next => call =>
          next(call).pipe(
            Effect.tapError(error => (error._tag === 'RunNotFound' ? Deferred.succeed(tooEarly, undefined) : Effect.void)),
            Effect.tap(() => (call.runId.endsWith('-turn') ? Deferred.succeed(stopped, undefined) : Effect.void)),
          ),
      }),
      contribute(agentRun).impl({
        name: 'scripted',
        strength: 'normal',
        overrides: ['agent-loop/native'],
        run: (call, previous) =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fault = yield* Ref.modify(input.faults, queue => [queue[0] ?? 'start', queue.slice(1)])
            yield* Ref.update(input.calls, seen => [...seen, call.runId ?? null])
            if (fault === 'native')
              return yield* Option.match(previous, {
                onNone: () => Effect.die('no native agent.run implementation to run this turn'),
                onSome: native => native(call),
              })
            if (fault === 'die-before-turn') return yield* Effect.die('crashed after the instruction, before the turn')
            // A round starts its turn under the run id it derived, which is how a retry finds the row again.
            const runId = call.runId
            if (fault === 'cancel-before-turn') {
              const [plan] = yield* Effect.orDie(kernel.invoke(runsList, { kind: planRunKind, threadId: call.threadId, limit: 1 }))
              if (plan === undefined) return yield* Effect.die('no plan runs on this thread')
              yield* Effect.orDie(kernel.invoke(runsStop, { runId: plan.runId }))
              yield* Deferred.await(tooEarly)
            }
            if (runId === undefined) return yield* Effect.die('the round asked for a turn without naming its run id')
            const started = yield* (
              kernel
                .invoke(runsStart, { kind: turnRunKind, input: turnInputOf(call.threadId), threadId: call.threadId, runId })
                // A fixture's bookkeeping failure is a broken test, not a scenario: it must not read as a turn refusal.
                .pipe(Effect.orDie)
            )
            if (fault === 'cancel-before-turn') yield* Deferred.await(stopped)
            if (fault === 'die-after-turn-row') return yield* Effect.die('crashed after the turn row, before the round committed')

            return { runId: started.runId, started: true, state: started.state }
          }),
      }),
    ]),
  })

/**
 * One process lifetime on `home`: the local runtime without the plugins a plan would rather drive itself (goals, decide,
 * triggers, delegation), with this plugin under test, the project's checks and the scripted agent beside it. The agent loop
 * stays loaded because `agent.turn` — the kind the round's turn runs as — is registered there.
 */
const session = <A, E>(input: {
  readonly home: string
  readonly root: string
  readonly definitions: ReadonlyArray<CheckDefinition>
  readonly plugins: ReadonlyArray<Plugin<RuntimeServices>>
  readonly use: Effect.Effect<A, E, Kernel | Scope.Scope | SqlClient.SqlClient>
}) => {
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [
      // The tooling a default installation ships (the queue, and the `workspace` and `tools` it requires) stays out: this
      // scenario brings its own `workspace.root` for the checks it declares.
      ...withoutToolingBuiltins(distribution).filter(
        entry => !['plans', 'goals', 'decide', 'triggers', 'delegation', 'advisor', 'project-checks'].includes(entry.id),
      ),
      builtin({ id: 'plans', description: 'Plans under test.', enabledByDefault: true, config: NoConfig, plugins: () => [plansPlugin()] }),
      // The loop defines `agent.run` and registers `agent.turn`, the kind a round's turn runs as. It loads lazily, as the
      // real profile loads it, so this file never imports the loop's module graph itself.
      builtin({
        id: 'agent-loop',
        description: 'The native agent loop, for the kind and the operation a round calls.',
        enabledByDefault: true,
        config: AgentLoopSettings,
        threadSettings: ThreadSettings.fields,
        load: async () => [(await import('@notrecode/agent-loop')).agentLoopPlugin()],
      }),
      builtin({
        id: 'project-checks',
        description: 'The checks a scenario declares.',
        enabledByDefault: true,
        config: ProjectChecksOptions,
        plugins: () => [projectChecksPlugin({ checks: [...input.definitions] })],
      }),
      builtin({
        id: 'plans-test-workspace',
        description: 'A scratch workspace for the checks a scenario declares.',
        enabledByDefault: true,
        config: NoConfig,
        plugins: () => [scratchWorkspace(input.root)],
      }),
    ],
    plugins: input.plugins,
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: input.home } })))
  return input.use.pipe(Effect.provideService(CurrentInvocation, alice), Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

interface Fixture {
  readonly kernel: KernelShape
  readonly faults: Ref.Ref<ReadonlyArray<RoundFault>>
  readonly calls: Ref.Ref<ReadonlyArray<string | null>>
}

const scenario = (title: string, body: (fixture: Fixture) => Effect.Effect<void, unknown, SqlClient.SqlClient>, definitions: ReadonlyArray<CheckDefinition>) =>
  // The wall clock: a cancel that came before its turn is asked again after a real wait.
  it.live(
    title,
    () =>
      Effect.gen(function* () {
        const { root, home } = yield* scratch
        const faults = yield* Ref.make<ReadonlyArray<RoundFault>>([])
        const calls = yield* Ref.make<ReadonlyArray<string | null>>([])
        yield* session({
          home,
          root,
          definitions,
          plugins: [scriptedAgent({ faults, calls }), yield* deployer],
          use: Effect.gen(function* () {
            yield* body({ kernel: yield* Kernel, faults, calls })
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    SLOW,
  )

/** The `plan.step` extension a round posts its instruction with, decoded rather than reached into as raw JSON. */
const StepExtension = Schema.Struct({ round: Schema.Number })
const decodeStepExtension = Schema.decodeUnknownOption(StepExtension)
const stepExtensionOf = (part: MessagePart) => (part._tag === 'Extension' && part.kind === 'plan.step' ? decodeStepExtension(part.data) : Option.none())

const threadOf = (kernel: KernelShape, title: string) => kernel.invoke(threadsCreate, { title })

/** The instruction, as a one-step plan whose condition is one of the scenario's own checks. */
const planOf = (instruction: string, check: string, loop?: PlanDefinition['steps'][number]['loop']): PlanDefinition => {
  const step: PlanDefinition['steps'][number] = {
    key: 'fix',
    title: 'Fix the duplicate charge',
    do: instruction,
    condition: { _tag: 'Checks', checks: [check] },
  }
  return { title: 'Prove the round is retried once', steps: [loop === undefined ? step : { ...step, loop }] }
}

const deploying = (input: Deploy) => ({ _tag: 'Invoke' as const, operation: deploy.id, input })

/** One step proved by `check`, with whatever else a scenario declares. */
const stepPlan = (step: Partial<PlanDefinition['steps'][number]>, plan: Partial<PlanDefinition> = {}): PlanDefinition => ({
  title: 'Deploy, then watch it',
  ...plan,
  steps: [{ key: 'fix', run: [{ _tag: 'Invoke', operation: messagesList.id, input: {} }], condition: { _tag: 'Checks', checks: ['green'] }, ...step }],
})

/** The messages whose step extension names `round`: what one round actually posted, whatever its text. */
const instructionsOf = (messages: ReadonlyArray<Message>, round: number) =>
  messages.filter(message => message.parts.some(part => Option.exists(stepExtensionOf(part), data => data.round === round)))

const messagesIn = (kernel: KernelShape, threadId: string) =>
  kernel.invoke(messagesList, { thread: threadId, limit: 100, order: 'asc' }).pipe(Effect.map(page => page.messages))

/** Every `agent.turn` row the round's turns created on this thread: one round, one turn. */
const turnsIn = (kernel: KernelShape, threadId: string) => kernel.invoke(runsList, { kind: turnRunKind, threadId, limit: 100 })

describe('a do round retried after its instruction was posted', () => {
  scenario(
    'a crash after the instruction and before the turn costs one message and one turn, not two',
    ({ kernel, faults }) =>
      Effect.gen(function* () {
        const instruction = 'Fix the duplicate charge and keep the test that caught it.'
        const thread = yield* threadOf(kernel, 'a round that crashes before its turn')
        // The first attempt posts the instruction, then crashes: the round never commits, so the plan run fails.
        yield* Ref.set(faults, ['die-before-turn'])
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: planOf(instruction, 'green') })
        assert.strictEqual(started.state, 'failed', 'a crash inside the round leaves the plan run failed, ready for runs.retry')
        const before = yield* messagesIn(kernel, thread.id)
        assert.strictEqual(instructionsOf(before, 1).length, 1, 'the crashed attempt really posted its instruction')
        assert.deepStrictEqual(yield* turnsIn(kernel, thread.id), [], 'and never reached a turn')

        yield* kernel.invoke(runsRetry, { runId: started.runId })

        const after = yield* messagesIn(kernel, thread.id)
        assert.strictEqual(instructionsOf(after, 1).length, 1, 'the retried round reuses the instruction it already posted instead of posting a second one')
        const turns = yield* turnsIn(kernel, thread.id)
        assert.strictEqual(turns.length, 1, 'and runs exactly one turn for that instruction')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a crash after the turn row exists adopts that turn instead of starting a second',
    ({ kernel, faults, calls }) =>
      Effect.gen(function* () {
        const instruction = 'Fix the duplicate charge and keep the test that caught it.'
        const thread = yield* threadOf(kernel, 'a round that crashes after its turn started')
        yield* Ref.set(faults, ['die-after-turn-row'])
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: planOf(instruction, 'green') })
        assert.strictEqual(started.state, 'failed')
        const [first] = yield* turnsIn(kernel, thread.id)
        assert.isDefined(first, 'the crashed attempt left the turn row it started')

        yield* kernel.invoke(runsRetry, { runId: started.runId })

        const turns = yield* turnsIn(kernel, thread.id)
        assert.deepStrictEqual(
          turns.map(turn => turn.runId),
          [first.runId],
          'the retried round adopts the turn that already exists rather than starting a second one',
        )
        assert.deepStrictEqual(yield* Ref.get(calls), [first.runId], 'agent.run was called once, with the id the round derived')
        assert.strictEqual(instructionsOf(yield* messagesIn(kernel, thread.id), 1).length, 1, 'and the instruction is still one message')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a crash during the turn does not repeat the work the step ran before it',
    ({ kernel, faults }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a round that crashes after its deploy')
        yield* Ref.set(faults, ['die-after-turn-row'])
        const started = yield* kernel.invoke(plansStart, {
          threadId: thread.id,
          plan: stepPlan({ run: [deploying({ thread: thread.id, says: 'deploy', next: 'answer' })], do: 'Watch the deploy.' }),
        })
        assert.strictEqual(started.state, 'failed')

        const retried = yield* kernel.invoke(runsRetry, { runId: started.runId })

        assert.strictEqual(retried.state, 'completed')
        assert.deepStrictEqual(deploysIn(yield* messagesIn(kernel, thread.id)), ['deploy'])
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'work cut off before it answered is reported, not repeated',
    ({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a deploy whose answer was lost')
        const started = yield* kernel.invoke(plansStart, {
          threadId: thread.id,
          plan: stepPlan({ run: [deploying({ thread: thread.id, says: 'deploy', next: 'crash' })], do: 'Watch the deploy.' }),
        })
        assert.strictEqual(started.state, 'failed')

        const retried = yield* kernel.invoke(runsRetry, { runId: started.runId })

        assert.strictEqual(retried.state, 'completed', "the step's own check decides whether the work is there")
        const messages = yield* messagesIn(kernel, thread.id)
        assert.deepStrictEqual(deploysIn(messages), ['deploy'])
        assert.include(JSON.stringify(instructionsOf(messages, 1)), 'may already have happened', 'the agent is told to check before repeating it')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'an approval asked after work was cut off says first that the work may be half done',
    ({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'an approval after a lost deploy')
        const act = (says: string, next: Deploy['next'] = 'answer') => deploying({ thread: thread.id, says, next })
        const plan = stepPlan({
          run: [act('deploy 1'), act('deploy 2', 'crash')],
          condition: { _tag: 'Approval', reason: 'production', note: 'Read the release notes — then approve.' },
        })
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan })
        assert.strictEqual(started.state, 'failed')

        const retried = yield* kernel.invoke(runsRetry, { runId: started.runId })

        assert.strictEqual(retried.state, 'waitingApproval')
        const asked = (yield* kernel.invoke(runsGet, { runId: started.runId })).pendingApproval?.reason.split('\n')
        assert.deepStrictEqual(asked, [
          'The work before this approval was cut off and may be half done: the server stopped during action 2 of 2 and its result was lost. It was not run again, so check what it left behind before you approve.',
          'Read the release notes — then approve.',
        ])
        assert.deepStrictEqual(deploysIn(yield* messagesIn(kernel, thread.id)), ['deploy 1', 'deploy 2'])
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'work cut off before it answered is not repeated by a next round nobody asked for',
    ({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a lost deploy whose check fails')
        const plan = stepPlan({
          run: [deploying({ thread: thread.id, says: 'deploy', next: 'crash' })],
          condition: { _tag: 'Checks', checks: ['red'] },
          loop: { maxRounds: 3 },
        })
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan })

        const retried = yield* kernel.invoke(runsRetry, { runId: started.runId })

        assert.strictEqual(retried.state, 'waiting', 'a person decides whether it runs again')
        assert.deepStrictEqual(deploysIn(yield* messagesIn(kernel, thread.id)), ['deploy'])
      }),
    [{ id: 'red', command: 'sh', args: ['-c', 'exit 1'] }],
  )

  scenario(
    'a plan cancelled between two actions of a round stops there and undoes the first',
    ({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a cancel in the middle of a round')
        const act = (says: string, next: Deploy['next'] = 'answer') => deploying({ thread: thread.id, says, next })
        const plan = stepPlan({
          run: [act('deploy 1', 'cancel'), act('deploy 2')],
          do: 'Watch the deploy.',
          rollback: { _tag: 'Undo', run: [act('deploy undone')] },
        })

        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan })

        assert.strictEqual(started.state, 'cancelled')
        assert.deepStrictEqual(deploysIn(yield* messagesIn(kernel, thread.id)), ['deploy 1', 'deploy undone'])
        assert.deepStrictEqual(yield* turnsIn(kernel, thread.id), [], 'and the agent is not asked to go on')
        assert.strictEqual((yield* kernel.invoke(plansGet, { threadId: thread.id })).steps[0]?.state, 'failed', 'its step did not stay pending')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a plan cancelled before its turn exists still stops the turn',
    ({ kernel, faults }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a cancel just before the turn')
        yield* Ref.set(faults, ['cancel-before-turn'])

        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: planOf('Watch the deploy.', 'green') })

        assert.strictEqual(started.state, 'cancelled')
        assert.strictEqual((yield* turnsIn(kernel, thread.id)).length, 1, 'the turn ended because it was told to')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'work that stopped after a step was proved is journaled when its thread is archived',
    ({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a silent announcement')
        const archive = { _tag: 'Invoke' as const, operation: threadsArchive.id, input: { thread: thread.id } }
        const plan = stepPlan({ after: [archive, { _tag: 'Invoke', operation: 'plans-test.missing', input: {} }] })

        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan })

        assert.strictEqual(started.state, 'completed')
        const sql = yield* SqlClient.SqlClient
        const journaled = yield* sql`SELECT result FROM run_activities WHERE run_id = ${started.runId} AND name = 'step:fix:after'`
        assert.include(JSON.stringify(journaled), 'could not be posted')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'work a round finished is undone when the plan is cancelled before the round ends',
    ({ kernel, faults }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a deploy whose turn never ended')
        const act = (says: string) => deploying({ thread: thread.id, says, next: 'answer' })
        const plan = stepPlan({ run: [act('deploy')], do: 'Watch the deploy.', rollback: { _tag: 'Undo', run: [act('deploy undone')] } })
        yield* Ref.set(faults, ['die-after-turn-row'])
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan })
        assert.strictEqual(started.state, 'failed')

        yield* kernel.invoke(runsCompensate, { runId: started.runId, confirm: true })

        assert.deepStrictEqual(deploysIn(yield* messagesIn(kernel, thread.id)), ['deploy', 'deploy undone'])
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a group of actions that failed halfway does not repeat the ones that finished',
    ({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a crash inside a group')
        const act = (says: string, next: Deploy['next'] = 'answer') => deploying({ thread: thread.id, says, next })
        const undo = { _tag: 'Steps' as const, steps: [act('deploy undo 1'), act('deploy undo 2', 'refuse')] as const }
        const plan = stepPlan({
          run: [{ _tag: 'Steps', steps: [act('deploy 1'), act('deploy 2', 'cancel')] }],
          rollback: { _tag: 'Undo', run: [undo] },
        })
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan })
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).compensation?.state, 'failed')

        yield* kernel.invoke(runsCompensate, { runId: started.runId, confirm: true })

        const seen = deploysIn(yield* messagesIn(kernel, thread.id))
        assert.deepStrictEqual(seen, ['deploy 1', 'deploy 2', 'deploy undo 1', 'deploy undo 2', 'deploy undo 2'])
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a rollback that stopped halfway says so, and continues with the action that stopped',
    ({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a rollback that is refused')
        const act = (says: string, next: Deploy['next'] = 'answer') => deploying({ thread: thread.id, says, next })
        const plan = stepPlan({ run: [act('deploy', 'cancel')], rollback: { _tag: 'Undo', run: [act('deploy undo 1'), act('deploy undo 2', 'refuse')] } })
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan })
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).compensation?.state, 'failed')

        yield* kernel.invoke(runsCompensate, { runId: started.runId, confirm: true })

        assert.deepStrictEqual(deploysIn(yield* messagesIn(kernel, thread.id)), ['deploy', 'deploy undo 1', 'deploy undo 2', 'deploy undo 2'])
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'work cut off after a step was proved is reported in the thread',
    ({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a lost announcement')
        const act = (says: string, next: Deploy['next'] = 'answer') => deploying({ thread: thread.id, says, next })
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: stepPlan({ after: [act('deploy 1', 'crash'), act('deploy 2')] }) })

        const retried = yield* kernel.invoke(runsRetry, { runId: started.runId })

        assert.strictEqual(retried.state, 'completed')
        const messages = yield* messagesIn(kernel, thread.id)
        assert.deepStrictEqual(deploysIn(messages), ['deploy 1'])
        assert.include(JSON.stringify(messages), 'stopped at action 1 of 2')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a run the finished plan starts is started once, however often the action runs',
    ({ kernel }) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(kernel, 'a plan that starts the next run')
        const next = { _tag: 'StartRun' as const, kind: turnRunKind, input: turnInputOf(thread.id), threadId: thread.id }
        const plan = stepPlan({}, { onComplete: [{ _tag: 'Steps', steps: [next, { _tag: 'Invoke', operation: crashOnce.id, input: {} }] }] })
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan })
        assert.strictEqual((yield* turnsIn(kernel, thread.id)).length, 1, 'the crash came after the start')

        const retried = yield* kernel.invoke(runsRetry, { runId: started.runId })

        assert.strictEqual(retried.state, 'completed')
        assert.strictEqual((yield* turnsIn(kernel, thread.id)).length, 1)
        assert.notInclude(JSON.stringify(yield* messagesIn(kernel, thread.id)), 'stopped at action')
      }),
    [{ id: 'green', command: 'echo', args: ['ok'] }],
  )

  scenario(
    'a second round of the same step gets its own instruction and its own turn',
    ({ kernel }) =>
      Effect.gen(function* () {
        const instruction = 'Fix the duplicate charge and keep the test that caught it.'
        const thread = yield* threadOf(kernel, 'two rounds of one step')
        // The step's own condition fails once (the first run of the check writes the flag), so round 2 is a real second round.
        const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan: planOf(instruction, 'flip', { maxRounds: 3 }) })
        assert.strictEqual(started.state, 'completed', 'the second round passed the check the first one left failing')

        const messages = yield* messagesIn(kernel, thread.id)
        assert.strictEqual(instructionsOf(messages, 1).length, 1)
        assert.strictEqual(instructionsOf(messages, 2).length, 1)
        assert.notStrictEqual(
          instructionsOf(messages, 1)[0]?.correlationId,
          instructionsOf(messages, 2)[0]?.correlationId,
          'each round posts under its own correlation',
        )
        const turns = yield* turnsIn(kernel, thread.id)
        assert.strictEqual(turns.length, 2, 'each round runs its own turn')
        assert.notStrictEqual(turns[0]?.runId, turns[1]?.runId, 'and two rounds never share a turn id')
      }),
    [{ id: 'flip', command: 'sh', args: ['-c', 'if [ -f flip-flag ]; then exit 0; else : > flip-flag; exit 1; fi'] }],
  )

  scenario(
    'a narrowed grant refuses the turn exactly as before: no turn row, one instruction',
    ({ kernel, faults }) =>
      Effect.gen(function* () {
        const instruction = 'Fix the duplicate charge and keep the test that caught it.'
        const thread = yield* threadOf(kernel, 'a caller that may not run a turn')
        yield* Ref.set(faults, ['native', 'native'])
        // The caller keeps the plan and its instruction, and loses the turn: `agent.run` is not on its grant.
        const started = yield* kernel
          .invoke(plansStart, { threadId: thread.id, plan: planOf(instruction, 'red', { maxRounds: 1 }) })
          .pipe(Effect.provideService(CallerGrant, new Set(['plans.start', 'messages.send', 'runs.get'])))
        assert.strictEqual(started.state, 'waiting', 'the step parked on its round cap instead of proceeding without its turn')
        assert.deepStrictEqual(yield* turnsIn(kernel, thread.id), [], 'the narrowed caller started no turn of its own')
        assert.strictEqual(instructionsOf(yield* messagesIn(kernel, thread.id), 1).length, 1, 'and the instruction it may post stays one message')
      }),
    [{ id: 'red', command: 'sh', args: ['-c', 'exit 1'] }],
  )
})
