import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun, agentsList } from '@notrecode/agent-loop'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { delegationChain, principalOf } from '@notrecode/kernel/delegation'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { modelsInvoke, type ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import {
  messagesList,
  messagesSend,
  type Message,
  messagesWatch,
  ModelChanges,
  threadsArchive,
  threadsCreate,
  threadsGet,
  threadsLink,
  threadsModel,
  threadsTree,
  ThreadTitles,
} from '@notrecode/threads/contracts'
import { threadsCounts, threadsFacts } from '@notrecode/threads/facts'
import { awaitEvent, runKind, runsCancel, runsGet, runsLease, runsList, runsSignal, runsStart, runsWatch, WaitOutcome } from '@notrecode/runs'
import { turnUserOf } from '@notrecode/runs/turn-user'
import { type Fire, triggersDisable, triggersHistory, triggersList, triggersPlugin, triggersRun, wakeMe } from '@notrecode/triggers'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ConfigProvider, Context, Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, Queue, Ref, Schema, type Scope, Stream, Tracer } from 'effect'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { subagentsCard } from '../src/ui-metadata.ts'
import {
  agentChildren,
  agentDelegate,
  delegationActivity,
  delegationReport,
  delegationRunning,
  delegationSettled,
  delegationPageTurnChildren,
  delegationSubagentsWatch,
  delegationThreadSubagents,
  delegationLineage,
  delegationTurnChildren,
} from '../src/contracts.ts'
import { delegationPlugin } from '../src/index.ts'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { SqlClient } from 'effect/sql'
import { ThreadSubagentsSource } from '../src/ui/thread-subagents-source.ts'

const NoConfig = Schema.Struct({})

/** The cases of a group run side by side in one thread, so each waits for the others' boots: 10 s for the longest at load 11 on 12 cores. */
const caseLimit = 30_000
const decodeRecap = Schema.decodeUnknownEffect(Schema.Struct({ status: Schema.String, subagentsRunning: Schema.Number }))

const contentOf = (request: ModelRequest) =>
  request.messages
    .map(message => (message.role === 'user' ? message.content : message.role === 'tool' ? JSON.stringify(message.content) : JSON.stringify(message)))
    .join('\n')

/**
 * One stateless script for every agent: workers answer their task, the coordinator delegates, ends its turn, and once
 * the results message arrives it summarizes both. Children run concurrently, so the reply depends only on the request.
 */
const router = (request: ModelRequest) => {
  const text = contentOf(request)
  // A coordinator that only watches its children end: woken, it acknowledges and delegates nothing more.
  if (text.includes('Watch breakers.')) return { text: ['noted'] }
  // BREAKER fails its turn the way its latest task asks: a provider error, or a provider quota.
  if (request.system?.includes('BREAKER') === true) {
    const last = request.messages.findLast(message => message.role === 'user')
    const asked = last === undefined ? '' : JSON.stringify(last.content)
    if (asked.includes('quota')) return { fail: 'quota' as const }
    if (asked.includes('crash')) return { fail: 'invalid-request' as const }
    return { text: ['done: ok'] }
  }
  // NESTED delegates once to a worker, then answers when that child reports back.
  if (request.system?.includes('NESTED') === true) {
    if (text.includes('Subagent result')) return { text: ['Inner handled.'] }
    if (request.messages.at(-1)?.role === 'tool') return { text: ['Inner started; ending my turn.'] }
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: count apples', agent: 'worker', title: 'inner' }] } }] }
  }
  if (text.includes('Nest one level')) {
    if (request.messages.at(-1)?.role === 'tool' || text.includes('Subagent result')) return { text: ['Nested delegation done.'] }
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: go one level deeper', agent: 'nested', title: 'outer' }] } }] }
  }
  // BACKGROUNDER leaves work running past its turn, as a Claude Code turn ending with a background task does.
  if (request.system?.includes('BACKGROUNDER') === true)
    return request.messages.at(-1)?.role === 'tool'
      ? { text: ['Waiting on the background job; its end wakes me.'] }
      : { toolCalls: [{ name: 'fixture_background', params: {} }] }
  if (text.includes('Run it in the background')) {
    if (request.messages.at(-1)?.role === 'tool' || text.includes('Subagent result') || text.includes('Subagent stalled'))
      return { text: ['Background delegated.'] }
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: start the job', agent: 'backgrounder', title: 'bg' }] } }] }
  }
  if (request.system?.includes('AUDITOR') === true)
    return request.messages.at(-1)?.role === 'tool' ? { text: ['checked'] } : { toolCalls: [{ name: 'fixture_whoami', params: {} }] }
  // LEAD delegates a held subagent, then holds its own turn open until the test releases it.
  if (request.system?.includes('LEAD') === true) {
    if (request.messages.at(-1)?.role !== 'tool')
      return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: hold the line', agent: 'holder', title: 'line' }] } }] }
    return text.includes('released') ? { text: ['Both done.'] } : { toolCalls: [{ name: 'fixture_hold-turn', params: {} }] }
  }
  if (request.system?.includes('HOLDER') === true)
    return request.messages.at(-1)?.role === 'tool'
      ? { text: ['released'] }
      : { text: ['Now holding the line.'], toolCalls: [{ name: 'fixture_hold', params: {} }] }
  if (request.system?.includes('WORKER') === true) {
    if (text.includes('count apples')) return { text: ['apples: 3'] }
    if (text.includes('count pears')) return { text: ['pears: 5'] }
    return { text: ['nothing to do'] }
  }
  if (text.includes('Subagent results')) {
    const found = [...text.matchAll(/(apples|pears): \d/g)].map(match => match[0])
    return { text: [`Summary: ${[...new Set(found)].toSorted().join(', ')}`] }
  }
  if (text.includes('Hold the line in a subagent'))
    return request.messages.at(-1)?.role === 'tool'
      ? { text: ['Holding in a subagent; ending my turn.'] }
      : { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: hold the line', agent: 'holder', title: 'line' }] } }] }
  if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated to two subagents; ending my turn until they report.'] }
  return {
    toolCalls: [
      {
        name: 'agent_delegate',
        params: {
          tasks: [
            { task: 'Task: count apples', agent: 'worker', title: 'apples' },
            { task: 'Task: count pears', agent: 'worker', title: 'pears' },
          ],
        },
      },
    ],
  }
}

const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 40 }, () => router)

const session = <A, E>(
  home: string,
  use: Effect.Effect<A, E, Kernel | Scope.Scope>,
  fixtures: ReadonlyArray<Plugin<never>> = [],
  delegation: Parameters<typeof delegationPlugin>[0] = {},
  lifetime: typeof HostLifetime.Service = {},
) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns, models: ['default', 'lead'] })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          agents: [
            {
              id: 'coordinator',
              model: 'scripted/default',
              systemPrompt: 'COORDINATOR: split the work, delegate, summarize.',
              tools: ['agent.delegate', 'agent.children'],
            },
            { id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: do the task and answer briefly.', tools: [] },
            { id: 'auditor', model: 'scripted/default', systemPrompt: 'AUDITOR: call the tool.', tools: ['fixture.whoami'] },
            { id: 'holder', model: 'scripted/default', systemPrompt: 'HOLDER: call the tool and wait.', tools: ['fixture.hold'] },
            { id: 'lead', model: 'scripted/default', systemPrompt: 'LEAD: delegate, then hold.', tools: ['agent.delegate', 'fixture.hold-turn'] },
            { id: 'nested', model: 'scripted/default', systemPrompt: 'NESTED: delegate to a worker, then answer.', tools: ['agent.delegate'] },
            { id: 'backgrounder', model: 'scripted/default', systemPrompt: 'BACKGROUNDER: start the job, then end.', tools: ['fixture.background'] },
            { id: 'breaker', model: 'scripted/default', systemPrompt: 'BREAKER: answer, or fail as the task says.', tools: [] },
          ],
        }),
      ],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    recoverRuns: lifetime.recoverRuns ?? true,
    // Only what these cases call: loading every built-in was nine tenths of the first case's time, and a fixture here
    // stands in for some of the others (the workspace root, the host's load).
    builtins: distribution => [...distribution.filter(entry => ['threads', 'runs', 'usage', 'catch-up'].includes(entry.id)), ...extra],
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), delegationPlugin(delegation), ...fixtures],
  })
  const environment = Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })),
    Layer.succeed(HostLifetime, lifetime),
  )
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

const alice = human('alice', { correlationId: 'test' })

/** Set while `delegation.threadSubagents` runs: the card test's read counter counts that call's reads only. */
const Counted = Context.Reference<boolean>('test/Counted', { defaultValue: () => false })

const whoami = defineOperation({
  id: 'fixture.whoami',
  kind: 'mutation',
  input: Schema.Struct({}),
  output: Schema.Struct({ chain: Schema.Array(Schema.String) }),
})

/** Records the chain the kernel carried into a tool call, so the test can read it after the turn. */
const whoamiFixture = (seen: Queue.Queue<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture.whoami',
    version: '1.0.0',
    operations: [whoami],
    setup: Effect.succeed([
      contribute(whoami).impl({
        name: 'fixture',
        strength: 'default',
        run: () =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const chain = delegationChain(invocation.participant).map(hop => hop.id)
            yield* Queue.offer(seen, chain)

            return { chain }
          }),
      }),
    ]),
  })

const hold = defineOperation({ id: 'fixture.hold', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({ released: Schema.Boolean }) })

/**
 * The holding turn's own call: released on its own, so a test can end the turn while the child it delegated still
 * holds — otherwise one release frees both and which of them settles first is a race.
 */
const holdTurn = defineOperation({ id: 'fixture.hold-turn', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({ released: Schema.Boolean }) })

class HostLoadFailure extends Schema.TaggedError<HostLoadFailure>()('HostLoadFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const hostMetrics = defineOperation({
  id: 'host.metrics',
  kind: 'query',
  description: 'test: the host load average',
  input: Schema.Struct({}),
  output: Schema.Json,
  error: HostLoadFailure,
})

interface HostReading {
  load: number | null
  error: boolean
}

/** Stands in for host-monitor's `host.metrics`: one mutable reading and the number of reads made. */
const hostLoadFixture = (input: { readonly reads: Ref.Ref<number>; readonly reading: HostReading }) =>
  definePlugin({
    id: 'fixture-host-load',
    version: '1.0.0',
    operations: [hostMetrics],
    setup: Effect.succeed([
      contribute(hostMetrics).impl({
        name: 'fixture',
        strength: 'default',
        run: () =>
          Effect.gen(function* () {
            yield* Ref.update(input.reads, count => count + 1)
            if (input.reading.error) return yield* new HostLoadFailure({ message: 'the load probe did not answer', hint: 'Check host-monitor.' })
            const one = input.reading.load

            return { load: one === null ? null : { one, five: one, fifteen: one } }
          }),
      }),
    ]),
  })

/** A tool call that answers once the test releases it: the child that made it is still working until then. */
const holdFixture = (released: Deferred.Deferred<void>, releasedTurn: Deferred.Deferred<void> = released) =>
  definePlugin({
    id: 'fixture.hold',
    version: '1.0.0',
    operations: [hold, holdTurn],
    setup: Effect.succeed([
      contribute(hold).impl({ name: 'fixture', strength: 'default', run: () => Deferred.await(released).pipe(Effect.as({ released: true })) }),
      contribute(holdTurn).impl({ name: 'fixture', strength: 'default', run: () => Deferred.await(releasedTurn).pipe(Effect.as({ released: true })) }),
    ]),
  })

const background = defineOperation({
  id: 'fixture.background',
  kind: 'mutation',
  input: Schema.Struct({}),
  output: Schema.Struct({ runId: Schema.String }),
})

/** A tool call that leaves a run of its own on the caller's thread, waiting until the test signals `done`. */
const backgroundWork = (timer: boolean) =>
  definePlugin({
    id: 'fixture.background',
    version: '1.0.0',
    operations: [background],
    setup: Effect.succeed([
      ...runKind({
        kind: 'fixture.background',
        description: 'Work that outlives the turn that started it.',
        input: Schema.Struct({}),
        output: WaitOutcome,
        startOperation: null,
        run: () => awaitEvent('done', { key: 'background' }),
      }),
      contribute(background).impl({
        name: 'fixture',
        strength: 'default',
        run: () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const invocation = yield* CurrentInvocation
            const thread = invocation.scope.thread
            if (timer && thread !== undefined) {
              yield* kernel
                .invoke(wakeMe, { threadId: thread, on: 'timer', target: '30m', message: 'Check the deploy.' })
                .pipe(withInvocation(alice), Effect.orDie)
              return { runId: 'timer' }
            }
            // Started by the runtime, as a CLI's background run is, not by the agent's own grant.
            yield* kernel
              .invoke(runsStart, { kind: 'fixture.background', runId: 'fixture-background', input: {}, ...(thread === undefined ? {} : { threadId: thread }) })
              .pipe(
                withInvocation({
                  participant: { id: 'automation:fixture', kind: 'automation' },
                  scope: invocation.scope,
                  correlationId: invocation.correlationId,
                }),
                Effect.orDie,
              )

            return { runId: 'fixture-background' }
          }),
      }),
    ]),
  })

const backgroundFixture = backgroundWork(false)

const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

/** Workers answer only once `turnEnded`: a child that finishes earlier reports into the running turn and wakes nobody. */
const workersAnswerAfter = (turnEnded: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture.workers-answer-after',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(modelsInvoke).around({
        name: 'after-the-turn',
        wrap: next => request =>
          request.system?.includes('WORKER') === true ? Stream.unwrap(Effect.as(Deferred.await(turnEnded), next(request))) : next(request),
      }),
    ]),
  })

/**
 * Holds what comes before a coordinator's wake, at the call `at` names, until the coordinator's runs were listed three
 * times more: a follower that takes the gap for quiet ends before that, and `followerEnded` then lets the wake go, so the
 * case fails on what was followed instead of on its time limit.
 */
const wakeHeldForThreeLooks = Effect.fnUntraced(function* (at: 'the spent trigger' | 'the late notice') {
  const looks = yield* Queue.unbounded<string>()
  const coordinator = yield* Deferred.make<string>()
  const followerEnded = yield* Deferred.make<void>()
  const threeLooks = Effect.gen(function* () {
    const thread = yield* Deferred.await(coordinator)
    yield* Queue.clear(looks)
    yield* Queue.take(looks).pipe(
      Effect.repeat({ until: looked => looked === thread }),
      Effect.repeat({ times: 2 }),
      Effect.raceFirst(Deferred.await(followerEnded)),
    )
  })

  return {
    coordinator,
    followerEnded,
    plugin: definePlugin({
      id: 'fixture.wake-held',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(runsList).observe({
          name: 'looks',
          tap: event =>
            event._tag === 'Started' && event.input.threadId !== undefined ? Effect.asVoid(Queue.offer(looks, event.input.threadId)) : Effect.void,
        }),
        // A report disables its spent trigger between marking its children reported and waking their coordinator.
        contribute(triggersDisable).around({
          name: 'held',
          wrap: next => input => (at === 'the spent trigger' ? Effect.andThen(threeLooks, next(input)) : next(input)),
        }),
        contribute(messagesSend).around({
          name: 'held-late',
          wrap: next => input =>
            at === 'the late notice' && input.parts.some(part => part._tag === 'Text' && part.text.startsWith('Subagent ended again'))
              ? Effect.andThen(threeLooks, next(input))
              : next(input),
        }),
      ]),
    }),
  }
})

describe.concurrent('coordinator and subagents', () => {
  it.live(
    'the coordinator delegates, ends its turn, and is woken once both scripted subagents finished, seeing both results',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const turnEnded = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))

            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples and the pears, in parallel.' }] })
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            assert.strictEqual(first.state, 'completed', 'the delegating turn ends; it does not wait for the children')
            yield* Deferred.succeed(turnEnded, undefined)

            // The batched trigger fires once both children's turns completed, and its action wakes the coordinator.
            const fire = yield* Queue.take(fires).pipe(Effect.repeat({ until: each => each.outcome === 'fired' }))
            assert.match(fire.reason, /^run: all 2 runs finished \(2 completed\)/)

            const summary = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.author.kind === 'agent' && textOf(message).startsWith('Summary:')),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            )
            assert.strictEqual(textOf(summary), 'Summary: apples: 3, pears: 5')
            assert.strictEqual(summary.chain?.at(-1)?.id, 'alice', 'the wake turn still acts for the human who started the coordinator')

            const transcript = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 })).messages
            const results = transcript.find(message => textOf(message).startsWith('Subagent results'))
            assert.strictEqual(results?.author.kind, 'automation', 'the report is posted by the trigger, not by a person')
            const reported = results === undefined ? '' : textOf(results)
            assert.include(reported, '### apples — completed')
            assert.include(reported, '### pears — completed')

            const children = yield* kernel.invoke(agentChildren, { threadId: thread.id })
            assert.deepStrictEqual(
              yield* kernel.invoke(agentChildren, { threadId: thread.id, limit: 1 }),
              children.slice(-1),
              'a limit keeps the newest children: an agent reading a long-lived coordinator gets a bounded answer',
            )
            // The report is idempotent: a replayed trigger or a retry of the wake reports no child a second time.
            const firstChild = children[0]
            assert.isDefined(firstChild)
            const again = yield* kernel.invoke(delegationReport, { parentThreadId: thread.id, runIds: [firstChild.runId] })
            assert.deepStrictEqual(again.reported, [], 'a child already reported is not reported again')
            assert.strictEqual(again.runId, null, 'and the coordinator is not woken a second time')
            const reportsAfter = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 })).messages.filter(message =>
              message.parts.some(part => part._tag === 'Extension' && part.kind === 'delegation.results'),
            )
            assert.lengthOf(reportsAfter, 1, 'one report message for the batch, never a duplicate row in the timeline')
            assert.deepStrictEqual(children.map(child => [child.title, child.state, child.reported, child.result, child.depth]).toSorted(), [
              ['apples', 'completed', true, 'apples: 3', 1],
              ['pears', 'completed', true, 'pears: 5', 1],
            ])
            for (const child of children) {
              assert.strictEqual(child.runState, 'completed', 'the latest run of the child thread, not only the delegated one')
              assert.strictEqual(child.account, null, 'a scripted turn is routed to no account')
              assert.strictEqual(child.model, 'scripted/default')
              assert.isNumber(child.lastMessageAt)
            }
            // Presence reads a subagent as its coordinator's agent (M38): each child run names the turn that delegated it.
            const lineage = yield* kernel.invoke(delegationLineage, { runIds: [...children.map(child => child.runId), first.runId] })
            assert.deepStrictEqual(
              lineage.lineage.map(entry => entry.parentRunId),
              children.map(() => first.runId),
              'each child names the delegating turn; the coordinator, delegated by nobody, names none',
            )
            const ofTurn = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: first.runId })
            assert.deepStrictEqual(
              ofTurn.map(child => [child.source, child.name, child.task, child.state, child.result, child.callId]).toSorted(),
              [
                ['notrecode', 'apples', 'Task: count apples', 'finished', 'apples: 3', null],
                ['notrecode', 'pears', 'Task: count pears', 'finished', 'pears: 5', null],
              ],
              'the delegating turn lists the subagents it started, settled, with their one-line outcome',
            )
            assert.isTrue(ofTurn.every(child => child.threadId !== null && child.finishedAt !== null))
            assert.deepStrictEqual(ofTurn.map(child => child.detail).toSorted(), ['apples: 3', 'pears: 5'], 'each row opens to its closing message')
            const wake = (yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id })).find(run => run.runId !== first.runId)
            assert.deepStrictEqual(
              wake === undefined ? ['no wake turn'] : yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: wake.runId }),
              [],
              'the wake turn started none',
            )
            const page = yield* kernel.invoke(delegationPageTurnChildren, { threadId: thread.id, runIds: [first.runId, wake?.runId ?? 'no-such-run'] })
            assert.deepStrictEqual(
              page.map(child => [child.turnRunId, child.name]).toSorted(),
              ofTurn.map(child => [first.runId, child.name]).toSorted(),
              'a page of turns reads each turn as turnChildren does, in one read, each row naming its turn',
            )
            const tree = yield* kernel.invoke(threadsTree, { threadId: thread.id })
            assert.deepStrictEqual(
              tree.nodes.map(node => [node.depth, node.parent?.kind ?? null]),
              [
                [0, null],
                [1, 'delegation'],
                [1, 'delegation'],
              ],
              'the children hang under their coordinator in threads.tree',
            )
            const history = yield* kernel.invoke(triggersHistory, { id: fire.triggerId })
            assert.deepStrictEqual(
              history.map(entry => entry.outcome),
              ['fired'],
              'one wake for the batch',
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [workersAnswerAfter(turnEnded)],
          // The second worker would wait 3 s for the first one's held answer (stagger.test.ts covers that spacing).
          { stagger: { enabled: false } },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs four scripted agent turns.
    caseLimit,
  )

  // 2026-12-16: every thread row ran agent.children, which read each child's run and messages for a count alone.
  it.live(
    'a parent row counts its subagents from one grouped read, never agent.children per row',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-facts-' })
        const calls = yield* Ref.make(0)
        const counter = definePlugin({
          id: 'fixture-delegation-reads',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(agentChildren).observe({
              name: 'count-agent-children',
              tap: event => (event._tag === 'Started' ? Ref.update(calls, count => count + 1) : Effect.void),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples and the pears, in parallel.' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            yield* Queue.take(fires).pipe(Effect.repeat({ until: each => each.outcome === 'fired' }))
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.author.kind === 'agent' && textOf(message).startsWith('Summary:')),
              Stream.runHead,
            )

            yield* Ref.set(calls, 0)
            const [row] = (yield* kernel.invoke(threadsFacts, { threads: [thread.id] })).facts
            assert.strictEqual(row?.subagents, 2, 'the row counts the two children it delegated to')
            assert.strictEqual(yield* Ref.get(calls), 0, 'one grouped count answers the page, never agent.children per row')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [counter],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    caseLimit,
  )

  it.live(
    'delegation.settled names the subagents, then the turn their report wakes, and ends once the tree is quiet',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const turnEnded = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))

            const quiet = yield* kernel.invoke(threadsCreate, { title: 'nothing delegated' })
            assert.deepStrictEqual(
              yield* Stream.runCollect(kernel.stream(delegationSettled, { threadId: quiet.id, after: 'none' })),
              [],
              'a thread with no subagents ends at once',
            )

            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples and the pears, in parallel.' }] })
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            yield* Deferred.succeed(turnEnded, undefined)
            const steps = yield* Stream.runCollect(kernel.stream(delegationSettled, { threadId: thread.id, after: first.runId }))
            const wake = (yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id })).find(run => run.runId !== first.runId)
            assert.deepStrictEqual(steps, [
              { _tag: 'Delegated', children: 2 },
              { _tag: 'Woken', runId: wake?.runId ?? 'no wake turn' },
            ])
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [workersAnswerAfter(turnEnded)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs four scripted agent turns.
    caseLimit,
  )

  it.live(
    'delegation.settled keeps following while a report that marked its children has yet to wake the coordinator',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const turnEnded = yield* Deferred.make<void>()
        const held = yield* wakeHeldForThreeLooks('the spent trigger')
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* Deferred.succeed(held.coordinator, thread.id)
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples and the pears, in parallel.' }] })
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            yield* Deferred.succeed(turnEnded, undefined)
            const steps = yield* Stream.runCollect(kernel.stream(delegationSettled, { threadId: thread.id, after: first.runId }))
            yield* Deferred.succeed(held.followerEnded, undefined)
            assert.deepStrictEqual(
              steps.map(step => step._tag),
              ['Delegated', 'Woken'],
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [workersAnswerAfter(turnEnded), held.plugin],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins), runs four scripted agent turns and holds the wake for three looks.
    caseLimit,
  )

  it.live(
    'a delegated child shows its own model: one overrides the coordinator’s, the other inherits it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'models' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'warm up' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true })
            const delegated = yield* kernel
              .invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [
                  { task: 'Task: count apples', agent: 'worker', title: 'apples', model: 'scripted/fast' },
                  { task: 'Task: count pears', agent: 'worker', title: 'pears' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, agent('agent:worker', { scope: { thread: thread.id }, correlationId: 'none' })))
            // Each child's first answer carries its model change.
            const answered = (child: string) =>
              kernel.stream(messagesWatch, { thread: child }).pipe(
                Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
                Stream.filter(message => ModelChanges.changeOf(message) !== undefined),
                Stream.runHead,
              )
            const [apples, pears] = delegated.children.map(child => child.threadId)
            if (apples === undefined || pears === undefined) return yield* Effect.die('two children')
            yield* answered(apples)
            yield* answered(pears)
            const overridden = yield* kernel.invoke(threadsModel, { thread: apples })
            assert.strictEqual(overridden.current?.model, 'scripted/fast')
            assert.deepInclude(overridden.parent, { threadId: thread.id, kind: 'delegation' })
            assert.strictEqual(overridden.parent?.model?.model, 'scripted/default')
            assert.strictEqual(overridden.origin, 'overridden')
            const inherited = yield* kernel.invoke(threadsModel, { thread: pears })
            assert.strictEqual(inherited.current?.model, 'scripted/default')
            assert.strictEqual(inherited.origin, 'inherited')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs three scripted agent turns.
    caseLimit,
  )

  it.live(
    'an agent delegating to its own agent (the default one, typically) starts the child: the task is posted by the delegation',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'self' })
            // Before the fix the task was authored by agent:worker itself, so the child had `NothingToRun`.
            const delegated = yield* kernel
              .invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [
                  { task: 'Task: count apples', agent: 'worker', title: 'apples' },
                  { task: 'Task: count pears\nwith the detail', agent: 'worker' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, agent('agent:worker', { scope: { thread: thread.id }, correlationId: 'none' })))
            assert.strictEqual(
              delegated.children[1]?.title,
              ThreadTitles.fromMessage('Task: count pears\nwith the detail'),
              'an untitled task names its child thread from the task’s first line',
            )
            const child = delegated.children[0]?.threadId ?? ''
            const task = (yield* kernel.invoke(messagesList, { thread: child, limit: 5 })).messages[0]
            assert.deepInclude(task?.author, { id: `delegation:${thread.id}`, kind: 'automation' })
            assert.strictEqual(task?.onBehalfOf?.id, 'agent:worker', "on the coordinator agent's behalf")
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    caseLimit,
  )

  it.live(
    'the wake trigger exists before any child starts: a child that finishes before agent.delegate returns still wakes the coordinator',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const watched = yield* Ref.make<ReadonlyArray<boolean>>([])
        // Forces the race: each child turn runs to completion inside agent.delegate (wait: true), and records whether a
        // trigger already watched its run id when it started.
        const childFinishesFirst = definePlugin({
          id: 'fixture-child-first',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(agentRun).around({
              name: 'child-finishes-first',
              wrap: next => input =>
                input.runId === undefined
                  ? next(input)
                  : Effect.gen(function* () {
                      const kernel = yield* Kernel
                      const triggers = yield* Effect.orDie(kernel.invoke(triggersList, {}))
                      const known = triggers.some(trigger => JSON.stringify(trigger.source.config).includes(input.runId ?? ''))
                      yield* Ref.update(watched, current => [...current, known])
                      return yield* next({ ...input, wait: true })
                    }),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples and the pears, in parallel.' }] })
            // The local profile supervises triggers while someone streams triggers.run (notre serve does it for a served one).
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const summary = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.author.kind === 'agent' && textOf(message).startsWith('Summary:')),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            )
            assert.strictEqual(textOf(summary), 'Summary: apples: 3, pears: 5')
            assert.deepStrictEqual(yield* Ref.get(watched), [true, true], 'each child started with its wake trigger already in place')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [childFinishesFirst],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs four scripted agent turns.
    caseLimit,
  )

  it.live(
    'a repeated agent.delegate (a retry after the caller timed out) returns the first children instead of starting them again',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'retried' })
            const delegate = (task: string) => kernel.invoke(agentDelegate, { threadId: thread.id, tasks: [{ task, agent: 'holder', title: 'held' }] })
            const first = yield* delegate('Task: hold the line')
            const retried = yield* delegate('Task: hold the line')
            assert.deepStrictEqual(retried, first)
            assert.lengthOf(yield* kernel.invoke(agentChildren, { threadId: thread.id }), 1, 'the retry started no second child')
            const other = yield* delegate('Task: hold another line')
            assert.notStrictEqual(other.children[0]?.threadId, first.children[0]?.threadId, 'another task is another child')
          }).pipe(Effect.ensuring(Deferred.succeed(released, undefined)), Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and starts two held subagent turns.
    caseLimit,
  )

  // 2026-12-23, run 3dc8d2d27648dc09: the same agent coordinated two threads and gave both the same tasks; the second
  // thread got the first one's children and never had any of its own.
  it.live(
    'the same tasks from two coordinator threads start children for each, and a retry from one of them returns its own',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const one = yield* kernel.invoke(threadsCreate, { title: 'one' })
            const two = yield* kernel.invoke(threadsCreate, { title: 'two' })
            // As an agent's turn calls it: no threadId, the thread is the caller's.
            const delegateFrom = (thread: string) =>
              kernel
                .invoke(agentDelegate, { tasks: [{ task: 'Task: hold the line', agent: 'holder', title: 'held' }] })
                .pipe(withInvocation({ ...alice, scope: { ...alice.scope, thread } }))
            const first = yield* delegateFrom(one.id)
            const second = yield* delegateFrom(two.id)
            assert.notStrictEqual(second.children[0]?.threadId, first.children[0]?.threadId, 'each thread has its own child')
            assert.deepStrictEqual(yield* delegateFrom(one.id), first, 'the retry from the first thread')
            assert.deepStrictEqual(yield* delegateFrom(two.id), second, 'the retry from the second thread')
            const childrenOf = (threadId: string) =>
              kernel.invoke(agentChildren, { threadId }).pipe(Effect.map(children => children.map(child => child.threadId)))
            assert.deepStrictEqual(yield* childrenOf(one.id), [first.children[0]?.threadId])
            assert.deepStrictEqual(yield* childrenOf(two.id), [second.children[0]?.threadId])
          }).pipe(Effect.ensuring(Deferred.succeed(released, undefined)), Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and starts two held subagent turns.
    caseLimit,
  )

  // 2026-12-20: a delegate that failed part-way left children behind (some running, some rows with no run), so the
  // caller's retry after the error spawned the same work again.
  it.live(
    'a failed agent.delegate leaves no children behind: the ones it started are stopped and their threads archived',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'half started' })
            const failed = yield* kernel
              .invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [
                  { task: 'Task: hold the line', agent: 'holder', title: 'held' },
                  { task: 'Task: nobody runs this', agent: 'missing', title: 'missing' },
                ],
              })
              .pipe(Effect.flip)
            assert.include(failed.message, 'agent.run')
            assert.lengthOf(yield* kernel.invoke(agentChildren, { threadId: thread.id }), 0, 'no child stays recorded')
            const live = yield* kernel.invoke(runsList, { states: ['running', 'queued'] })
            assert.lengthOf(
              live.filter(run => run.threadId !== thread.id),
              0,
              'the child it started is stopped',
            )
          }).pipe(Effect.ensuring(Deferred.succeed(released, undefined)), Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and starts one held subagent turn.
    caseLimit,
  )

  it.live(
    'delegation depth and fan-out are bounded',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'too much' })
            const task = (index: number) => ({ task: `Task: nothing ${index}`, agent: 'worker' })
            // `maxChildren` is 6 here: a call of 7 is within the per-call limit but not within the open-children one.
            const tooMany = yield* Effect.flip(
              kernel.invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [task(0), ...Array.from({ length: 6 }, (_, index) => task(index + 1))],
              }),
            )
            assert.strictEqual(tooMany._tag, 'DelegationRefused')
            assert.include(tooMany._tag === 'DelegationRefused' ? tooMany.hint : '', 'maxChildren')
            // One call takes up to `maxTasksPerCall` tasks (default 8): past it the refusal names the setting to raise.
            const tooManyAtOnce = yield* Effect.flip(
              kernel.invoke(agentDelegate, { threadId: thread.id, tasks: [task(0), ...Array.from({ length: 8 }, (_, index) => task(index + 1))] }),
            )
            assert.strictEqual(tooManyAtOnce._tag, 'DelegationRefused')
            assert.include(tooManyAtOnce._tag === 'DelegationRefused' ? tooManyAtOnce.hint : '', 'maxTasksPerCall')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [],
          { maxChildren: 6 },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    caseLimit,
  )
  it.live(
    'agent.delegate refuses while the host load is at or above loadBelow, and starts children below it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-load-' })
        const reads = yield* Ref.make(0)
        const reading: HostReading = { load: 15, error: false }
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'loaded' })
            const delegate = () => kernel.invoke(agentDelegate, { threadId: thread.id, tasks: [{ task: 'Task: nothing 0', agent: 'worker' }] })
            const refused = yield* Effect.flip(delegate())
            assert.strictEqual(refused._tag, 'DelegationRefused')
            assert.include(refused._tag === 'DelegationRefused' ? refused.message : '', 'machine load 15 is at or above 14')
            assert.include(refused._tag === 'DelegationRefused' ? refused.hint : '', 'loadBelow')
            assert.lengthOf(yield* kernel.invoke(agentChildren, { threadId: thread.id }), 0, 'no subagent was started')
            reading.load = 3
            assert.lengthOf((yield* delegate()).children, 1)
            reading.load = null
            assert.lengthOf((yield* delegate()).children, 1)
            reading.error = true
            assert.lengthOf((yield* delegate()).children, 1)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [hostLoadFixture({ reads, reading })],
          { loadBelow: 14 },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite) and starts three scripted subagent turns.
    caseLimit,
  )
  it.live(
    'agent.delegate never reads host.metrics when loadBelow is unset',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-no-load-' })
        const reads = yield* Ref.make(0)
        const reading: HostReading = { load: 999, error: false }
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'unlimited' })
            const started = yield* kernel.invoke(agentDelegate, { threadId: thread.id, tasks: [{ task: 'Task: nothing 0', agent: 'worker' }] })
            assert.lengthOf(started.children, 1)
            assert.strictEqual(yield* Ref.get(reads), 0)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [hostLoadFixture({ reads, reading })],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite) and starts one scripted subagent turn.
    caseLimit,
  )
  it.live(
    'agent → subagent → tool call keeps the human at the root of the chain',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const seen = yield* Queue.unbounded<ReadonlyArray<string>>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'audit' })
            const delegated = yield* kernel
              .invoke(agentDelegate, { threadId: thread.id, tasks: [{ task: 'Task: whoami', agent: 'auditor', title: 'who' }] })
              .pipe(
                Effect.provideService(CurrentInvocation, {
                  participant: { id: 'agent:coordinator', kind: 'agent', onBehalfOf: alice.participant },
                  scope: { thread: thread.id },
                  correlationId: 'c',
                }),
              )
            // The plan expected a `delegation:<parent>` hop here; `agent.run` is invoked by the coordinator itself
            // (the delegation participant only posts the task message), so the chain is the coordinator's own.
            assert.deepStrictEqual(yield* Queue.take(seen), ['agent:auditor', 'agent:coordinator', 'alice'])
            const child = delegated.children[0]?.threadId ?? ''
            const messages = (yield* kernel.invoke(messagesList, { thread: child, limit: 20 })).messages
            const audited = messages.find(message => message.author.id === 'agent:auditor')
            assert.strictEqual(audited?.chain?.at(-1)?.id, 'alice')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [whoamiFixture(seen)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs the subagent turn that calls the fixture tool.
    caseLimit,
  )

  it.live(
    'delegation.activity says what a working child is doing: its model, start, tool calls and latest message, and drops it once it settled',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        const creates = yield* Ref.make<ReadonlyArray<readonly [string, string | null]>>([])
        const seeCreates = definePlugin({
          id: 'fixture.see-creates',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(threadsCreate).admit({
              name: 'fixture-see-creates',
              guard: input => Ref.update(creates, seen => [...seen, [input.title, input.parent ?? null] as const]).pipe(Effect.as(Verdict.defer)),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'holding' })
            const delegated = yield* kernel.invoke(agentDelegate, {
              threadId: thread.id,
              tasks: [{ task: 'Task: hold the line', agent: 'holder', title: 'Tab + button and tab menu' }],
            })
            const child = delegated.children[0]
            if (child === undefined) return yield* Effect.die('one child')
            // A person's delegation names the parent at the create, so a list never draws the child as a root first.
            assert.deepStrictEqual((yield* Ref.get(creates)).slice(1), [['Tab + button and tab menu', thread.id]])
            // The child's call is out: its message with the call is in its thread, and its run has not settled.
            yield* kernel.stream(messagesWatch, { thread: child.threadId }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall')),
              Stream.runHead,
            )
            const [working, ...more] = yield* kernel.invoke(delegationActivity, { threadId: thread.id })
            assert.lengthOf(more, 0)
            assert.deepInclude(working, {
              threadId: child.threadId,
              runId: child.runId,
              parentRunId: null,
              title: 'Tab + button and tab menu',
              task: 'Task: hold the line',
              agent: 'holder',
              model: 'scripted/default',
              toolCalls: 1,
              lastMessage: 'Now holding the line.',
            })
            assert.isAbove(working?.startedAt ?? 0, 0, 'its run start, the clock its duration is measured from')

            yield* Deferred.succeed(released, undefined)
            // The child's run journal, from its start: it ends once the run settled.
            yield* kernel.stream(runsWatch, { runId: child.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            assert.deepStrictEqual(yield* kernel.invoke(delegationActivity, { threadId: thread.id }), [], 'a settled child leaves the stack')
            assert.lengthOf(yield* kernel.invoke(agentChildren, { threadId: thread.id }), 1, 'agent.children still lists it')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released), seeCreates],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs one held subagent turn.
    caseLimit,
  )
  it.live(
    'a turn that ended while its subagent works: its row says the call it is on, and the catch-up recap that it still runs',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'holding after the turn' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Hold the line in a subagent.' }] })
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            assert.strictEqual(first.state, 'completed')
            const [child] = yield* kernel.invoke(agentChildren, { threadId: thread.id })
            if (child === undefined) return yield* Effect.die('one child')
            yield* kernel.stream(messagesWatch, { thread: child.threadId }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall')),
              Stream.runHead,
            )
            const ofTurn = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: first.runId })
            assert.deepStrictEqual(
              ofTurn.map(row => [row.name, row.state, row.current]),
              [['line', 'running', 'Fixture hold']],
              'a running row says the tool call it is on, by its label (generic: the fixture declares no tool row)',
            )
            const recap = yield* kernel.invokeEncoded('catchUp.recap', { threadId: thread.id, after: 0 }).pipe(Effect.flatMap(decodeRecap))
            assert.deepStrictEqual(recap, { status: 'done', subagentsRunning: 1 }, 'done, but not all done: its subagent still runs')

            yield* Deferred.succeed(released, undefined)
            yield* kernel.stream(runsWatch, { runId: child.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            const settled = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: first.runId })
            assert.deepStrictEqual(
              settled.map(row => [row.state, row.current]),
              [['finished', null]],
              'a settled row has no current step',
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs one delegating turn and one held subagent turn.
    caseLimit,
  )
})

/**
 * Whether a `messages.list` or `runs.get` read belongs to the row's facts call: the session's own followers read a
 * thread on their own schedule (a child's late failure, the stalled sweep, the queue answering a post), and their reads
 * are not this row's, so a count of every read in the session would move with load.
 */
const countsTheRowsReads = Context.Reference<boolean>('notrecode/test/counts-the-rows-reads', { defaultValue: () => false })

describe.concurrent('the subagents of each running turn', () => {
  // Owner 2026-12-11: the thread list showed no subagent of a running thread, and a CLI's own Agent calls nowhere.
  it.live(
    "lists a running turn's delegated child and its CLI Agent call in one read, and nothing once the turn ended",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        // The lead turn's own hold, released on its own: the child it delegated goes on holding, so the turn ends while
        // the child still runs whatever the machine's pace.
        const releasedTurn = yield* Deferred.make<void>()
        const reads = yield* Ref.make({ messages: 0, runs: 0, largest: 0 })
        const factsStarted = yield* Deferred.make<void>()
        const counter = definePlugin({
          id: 'fixture.fact-reads',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(messagesList).around({
              name: 'count-messages-list',
              wrap: next => input =>
                Effect.flatMap(countsTheRowsReads, counts =>
                  counts
                    ? Effect.andThen(
                        // A look at one message is no read of the transcript.
                        Ref.update(reads, count => ({
                          ...count,
                          messages: count.messages + (input.limit === 1 ? 0 : 1),
                          largest: Math.max(count.largest, input.limit ?? 0),
                        })),
                        next(input),
                      )
                    : next(input),
                ),
            }),
            contribute(runsGet).around({
              name: 'count-runs-get',
              wrap: next => input =>
                Effect.flatMap(countsTheRowsReads, counts =>
                  counts
                    ? Effect.andThen(
                        Ref.update(reads, count => ({ ...count, runs: count.runs + 1 })),
                        next(input),
                      )
                    : next(input),
                ),
            }),
            // A reader of the same thread on its own fiber, let loose while the row's facts call runs: its read is the
            // session's, not the row's, and must not count.
            contribute(threadsFacts).around({
              name: 'runs-another-reader',
              wrap: next => input => Effect.andThen(Deferred.succeed(factsStarted, undefined), next(input)),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'lead' })
            const quiet = yield* kernel.invoke(threadsCreate, { title: 'quiet' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Lead both kinds.' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'lead' })
            // The lead's own hold call: the turn delegated, and now stays running.
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'fixture.hold-turn')),
              Stream.runHead,
            )
            // What an external runtime posts for Claude Code's own subagent: an `Agent` call stamped with the turn, and the
            // subagent it starts.
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 99 } },
                { _tag: 'ToolCall', callId: 'cli-1', tool: 'Agent', input: { description: 'Map the plugin', model: 'haiku' } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: { parent: 'cli-1', activity: { _tag: 'Started', background: false, name: 'Map the plugin', task: null, model: 'haiku' } },
                },
              ],
            })
            const running = yield* kernel.invoke(delegationRunning, { threads: [thread.id, quiet.id] })
            assert.deepStrictEqual(
              running.map(row => [row.threadId, row.runId, row.children.map(child => [child.source, child.name, child.state, child.model])]),
              [
                [
                  thread.id,
                  turn.runId,
                  [
                    ['notrecode', 'line', 'running', 'scripted/default'],
                    ['cli', 'Map the plugin', 'running', 'haiku'],
                  ],
                ],
              ],
              'one row for the running thread, none for the quiet one',
            )
            const [delegated, cli] = running[0]?.children ?? []
            assert.isString(delegated?.threadId, 'a delegated child links to its own thread')
            assert.strictEqual(cli?.callId, 'cli-1', 'a CLI subagent links to its call in the parent thread')
            assert.isNull(cli?.threadId, 'a CLI subagent is never a thread')
            assert.strictEqual(cli?.turnRunId, turn.runId, 'each row names the turn that started it, so it can open on its own')

            // Owner 2026-12-13: the context column's card lists them, each opening its own tab.
            const spans: Array<string> = []
            const recording = Tracer.make({
              span: options => {
                spans.push(options.name)
                return new Tracer.NativeSpan(options)
              },
            })
            const column = yield* kernel.invoke(delegationThreadSubagents, { threadId: thread.id }).pipe(Effect.provideService(Tracer.Tracer, recording))
            // Owner 2026-12-17: threads.model per child read the coordinator's 10k messages each refresh and melted serve.
            assert.notInclude(spans, 'op threads.model')
            assert.deepStrictEqual(
              column.rows.map(row => [row.name, row.mark, row.openKind, row.modelName]),
              [
                ['line', 'running', 'thread', 'default'],
                ['Map the plugin', 'running', 'thread', 'haiku'],
              ],
            )
            assert.deepInclude(column, { count: 2, running: 2, finished: 0, runningText: '2 running', finishedText: '' })

            yield* Deferred.succeed(releasedTurn, undefined)
            yield* kernel.stream(runsWatch, { runId: turn.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            assert.deepStrictEqual(
              (yield* kernel.invoke(delegationRunning, { threads: [thread.id] })).map(row => row.children.map(child => [child.name, child.state])),
              [[['line', 'running']]],
              'an ended turn keeps only the subagents still running: its settled CLI call leaves the row',
            )

            // Owner 2026-12-12: a CLI's background subagent outlives the turn that started it, and the row listed none.
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 100 } },
                { _tag: 'ToolCall', callId: 'cli-2', tool: 'Agent', input: { description: 'Land the stack', run_in_background: true } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: { parent: 'cli-2', activity: { _tag: 'Started', background: true, name: 'Land the stack', task: null, model: 'opus' } },
                },
              ],
            })
            const background = yield* kernel.invoke(delegationRunning, { threads: [thread.id] })
            assert.deepStrictEqual(
              background.map(row => row.children.map(child => [child.name, child.state])),
              [
                [
                  ['line', 'running'],
                  ['Land the stack', 'running'],
                ],
              ],
              'a background subagent of an ended turn is listed while it runs, its settled siblings are not',
            )

            // Owner 2026-12-16: a warm session replays its earlier Agent call under the next run's step stamp, so the same
            // call sits in two recent turns' messages: the row listed it twice.
            const wake = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker' })
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: wake.runId, step: 1 } },
                { _tag: 'ToolCall', callId: 'cli-2', tool: 'Agent', input: { description: 'Land the stack', run_in_background: true } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: { parent: 'cli-2', activity: { _tag: 'Started', background: true, name: 'Land the stack', task: null, model: 'opus' } },
                },
              ],
            })
            const once = yield* kernel.invoke(delegationRunning, { threads: [thread.id] })
            assert.deepStrictEqual(
              once.map(row => row.children.map(child => child.name).toSorted()),
              [['Land the stack', 'line']],
              'a subagent call replayed under a later turn is listed once',
            )

            // The thread it is mirrored into has no turn of its own: it reads the subagent's state and timing, working
            // while it runs, then settled with the time it ended (owner 2026-12-14: it read idle while its rows arrived).
            const mirror = yield* kernel.invoke(threadsCreate, { title: 'Land the stack' })
            yield* kernel.invoke(threadsLink, { threadId: mirror.id, parentId: thread.id, kind: 'subagent' })
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 101 } },
                { _tag: 'Extension', kind: 'agent.subagent-thread', data: { parent: 'cli-2', threadId: mirror.id } },
              ],
            })
            /**
             * Another fiber reads the same parent transcript while the row's facts call runs (the session's followers do
             * that on a loaded host); the join after the call keeps its read inside the window.
             */
            const elsewhere = yield* Effect.forkChild(
              Effect.andThen(Deferred.await(factsStarted), kernel.invoke(messagesList, { thread: thread.id, order: 'desc', limit: 200 })),
            )
            yield* Ref.set(reads, { messages: 0, runs: 0, largest: 0 })
            const [working] = (yield* kernel.invoke(threadsFacts, { threads: [mirror.id] }).pipe(Effect.provideService(countsTheRowsReads, true))).facts
            const elsewhereRead = yield* Fiber.join(elsewhere)
            assert.isAbove(elsewhereRead.messages.length, 0, 'the other fiber read the parent transcript while the row did')
            // Owner 2026-12-18: the page's facts poll read the parent's messages and runs once per recent turn (≈90
            // messages.list of 500 rows every 15 s) and grew serve past 1.5 GB. Two recent turns here: one read serves both.
            const factReads = yield* Ref.get(reads)
            assert.deepInclude(factReads, { messages: 1, runs: 0 }, 'a mirrored row reads its parent transcript once, whatever its recent turns')
            // Owner 2026-12-18: that one read was still a full page of 500 per parent, ~0.8 MB each on a coordinator thread
            // whose recent turns span 30 messages, re-read on every poll of the browser's thread list.
            assert.isBelow(factReads.largest, 500, 'recent turns a few messages back are read in a small page, not a full one')
            assert.deepInclude(working, { parent: thread.id, state: 'working', endedAt: null })
            assert.isNumber(working?.startedAt, 'a running subagent says since when')
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 102 } },
                { _tag: 'ToolResult', callId: 'cli-2', output: { status: 'completed', summary: 'Landed' }, isError: false },
              ],
            })
            const [ended] = (yield* kernel.invoke(threadsFacts, { threads: [mirror.id] })).facts
            assert.deepInclude(ended, { state: 'idle', startedAt: working?.startedAt ?? -1 })
            assert.isNumber(ended?.endedAt, 'a settled subagent says when it ended')
          }).pipe(Effect.ensuring(Deferred.succeed(released, undefined)), Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released, releasedTurn), counter],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs one held lead turn and one held subagent turn.
    20_000,
  )

  // Owner 2026-12-16: parent thread ae2be877 had 12 running subagents (agent.children) and its row listed only old CLI rows.
  // Every delegation written under a CLI runtime turn was stored without `parent_run` (the caller check only took
  // `agent.turn`), so delegation.running never listed it. A running child must show under its running turn, running first.
  it.live(
    'lists a running delegation whose parent run was never recorded under the running turn, running before settled',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'external lead' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Hold the thread while the children start.' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'holder' })
            // The turn is running and parked on its own hold call.
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'fixture.hold')),
              Stream.runHead,
            )
            const outside = agent('agent:worker', { scope: { thread: thread.id }, correlationId: 'none' })
            const delegated = yield* kernel
              .invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [
                  { task: 'Task: hold the line', agent: 'holder', title: 'legacy running' },
                  { task: 'Task: count apples', agent: 'worker', title: 'legacy settled' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, outside))
            const settledRun = delegated.children[1]?.runId ?? ''
            yield* kernel.stream(runsWatch, { runId: settledRun }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            const rows = yield* kernel.invoke(delegationRunning, { threads: [thread.id] })
            assert.deepStrictEqual(
              rows[0]?.children.map(child => [child.name, child.state]),
              [
                ['legacy running', 'running'],
                ['legacy settled', 'finished'],
              ],
              'both children show under the running turn without parent_run, running first',
            )
            const ofTurn = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })
            assert.deepInclude(
              ofTurn.map(child => child.name),
              'legacy running',
            )
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  // A swarm's `swarm.run` sits on the coordinator thread and journals each task as a child run on its own thread; no
  // delegation row names them. The coordinator's row lists them from the run tree, as it lists agent.delegate's children.
  it.live(
    "lists a fan-out's child runs on other threads under the thread its parent run lives on",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const coordinator = yield* kernel.invoke(threadsCreate, { title: 'swarm coordinator' })
            // The fan-out's parent run: parked on its children, as `swarm.run` waits on each task's settle.
            yield* kernel.invoke(runsStart, { kind: 'fixture.background', runId: 'fan-out-parent', input: {}, threadId: coordinator.id })
            const task = yield* kernel.invoke(threadsCreate, { title: 'swarm task lang' })
            yield* kernel.invoke(messagesSend, { thread: task.id, parts: [{ _tag: 'Text', text: 'Hold until released.' }] })
            const child = yield* kernel.invoke(agentRun, { threadId: task.id, agent: 'holder', parentRunId: 'fan-out-parent' })
            yield* kernel.stream(messagesWatch, { thread: task.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'fixture.hold')),
              Stream.runHead,
            )

            const rows = yield* kernel.invoke(delegationRunning, { threads: [coordinator.id, task.id] })
            assert.deepStrictEqual(
              rows.map(row => [row.threadId, row.children.map(each => [each.id, each.name, each.state, each.threadId, each.model])]),
              [[coordinator.id, [[child.runId, 'swarm task lang', 'running', task.id, 'scripted/default']]]],
              "the task runs under the coordinator's row, named by its thread and opening it; the task's own row lists nothing",
            )
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released), backgroundFixture],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})

describe.concurrent('the Subagents card of a thread', () => {
  it.live(
    'shows a thread’s children delegated outside any turn, running first, so the card is always present while children exist',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-card-' })
        const released = yield* Deferred.make<void>()
        const runReads = yield* Ref.make<ReadonlyArray<string>>([])
        const readGate = yield* Ref.make(Option.none<{ readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }>())
        const countReads = definePlugin({
          id: 'fixture.count-run-reads',
          version: '1.0.0',
          operations: [],
          setup: Effect.succeed([
            // Counts the card's own reads only: the delegation's background fibers read a child that just settled on
            // their own clock, and a slower boot (more built-ins loaded) lands those reads inside the counted window.
            contribute(delegationThreadSubagents).around({ name: 'count', wrap: next => input => Effect.provideService(next(input), Counted, true) }),
            contribute(runsGet).around({
              name: 'count',
              wrap: next => input =>
                Effect.andThen(
                  Effect.flatMap(Effect.service(Counted), card => (card ? Ref.update(runReads, reads => [...reads, `get ${input.runId}`]) : Effect.void)),
                  next(input),
                ),
            }),
            contribute(runsList).around({
              name: 'count',
              wrap: next => input =>
                Effect.gen(function* () {
                  if (!(yield* Effect.service(Counted))) return yield* next(input)
                  yield* Ref.update(runReads, reads => [...reads, input.runIds === undefined ? 'threads' : `list ${input.runIds.join(',')}`])
                  // Holds the first read open so concurrent callers arrive while it runs, as they do over the network.
                  const held = yield* Ref.getAndSet(readGate, Option.none())
                  if (Option.isSome(held)) {
                    yield* Deferred.succeed(held.value.entered, undefined)
                    yield* Deferred.await(held.value.release)
                  }
                  return yield* next(input)
                }),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'outside turn' })
            // Delegated by the page, not by an agent turn: every row's parent_run is NULL (the case of ae2be877).
            const delegated = yield* kernel.invoke(agentDelegate, {
              threadId: thread.id,
              tasks: [
                { task: 'Task: count apples', title: 'quick', agent: 'worker' },
                { task: 'Task: hold the line', title: 'held', agent: 'holder' },
              ],
            })
            assert.lengthOf(delegated.children, 2)
            const [quick, held] = delegated.children
            assert.isDefined(quick)
            assert.isDefined(held)
            yield* kernel.stream(runsWatch, { runId: quick.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            // The held child is on its call before the first read: every later read is compared with that one.
            yield* kernel.stream(messagesWatch, { thread: held.threadId }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall')),
              Stream.runHead,
            )
            const read = yield* kernel.invoke(delegationThreadSubagents, { threadId: thread.id })
            assert.deepStrictEqual(
              read.rows.map(row => [row.name, row.mark]),
              [
                ['held', 'running'],
                ['quick', 'passed'],
              ],
              'running children first, then the settled child the thread delegated outside a turn',
            )
            assert.deepInclude(read, { count: 2, running: 1, finished: 1, runningText: '1 running', finishedText: '1 finished' })
            assert.deepInclude(read.rows[0], { id: held.runId, threadId: held.threadId, openThreadId: held.threadId })
            const answer = yield* Schema.decodeUnknownEffect(Schema.Json)(read)
            const card = ContextCards.view({ now: 0, card: subagentsCard, answer, threadId: thread.id })
            assert.isNotNull(card, 'the Subagents card is present while the thread has children')
            assert.strictEqual(card?.summary, '1 running · 1 finished')
            assert.deepStrictEqual(
              card?.rows.map(row => row.label),
              ['held', 'quick'],
            )

            // 2026-12-18: the card, its list and ui.contextCards re-read a busy coordinator every few seconds, each read
            // asking runs.get of every child it ever had: serve spent its heap re-reading children that ended long ago.
            // 2026-12-19: ae2be877's 190 children still cost a runs.get each, every activity result of each run read
            // with it (24 s of blocked serve over ten card reads): the states read in one runs.list.
            yield* Ref.set(runReads, [])
            const again = yield* kernel.invoke(delegationThreadSubagents, { threadId: thread.id })
            assert.deepStrictEqual(again.rows, read.rows)
            // The threads' current states are the facts' three bulk reads, one for the live children, one for those that
            // ended last, however many children there are; a finished child is not read again, only the running one, in one list.
            const oneRead = ['threads', 'threads', 'threads', 'threads', 'threads', `list ${held.runId}`]
            assert.deepStrictEqual(yield* Ref.get(runReads), oneRead, 'a finished child is not read again: only the running one, in one list')
            yield* Ref.set(runReads, [])
            const entered = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            yield* Ref.set(readGate, Option.some({ entered, release }))
            const callers = yield* Effect.forkChild(
              Effect.all(
                Array.from({ length: 5 }, () => kernel.invoke(delegationThreadSubagents, { threadId: thread.id })),
                { concurrency: 'unbounded' },
              ),
            )
            yield* Deferred.await(entered)
            yield* Effect.yieldNow
            yield* Deferred.succeed(release, undefined)
            const together = yield* Fiber.join(callers)
            for (const answer of together) assert.deepStrictEqual(answer.rows, read.rows)
            assert.deepStrictEqual(yield* Ref.get(runReads), oneRead, 'five concurrent callers share one read')
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released), countReads],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})

/** The page's client over a real kernel, naming every call it sends: what the browser would send over its socket. */
const countingClient = (kernel: Kernel['Service'], calls: Array<string>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) =>
    Effect.andThen(
      Effect.sync(() => calls.push(operation.id)),
      kernel.invoke(operation, input),
    ),
  invokeById: (operation, input) =>
    Effect.andThen(
      Effect.sync(() => calls.push(operation)),
      kernel.invokeEncoded(operation, input),
    ),
  stream: (operation, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        calls.push(operation.id)
        const encoded = yield* Effect.orDie(Schema.encodeEffect(operation.input)(input))

        return kernel.streamEncoded(operation.id, encoded).pipe(
          Stream.mapEffect(value => Schema.decodeUnknownEffect(operation.output)(value)),
          Stream.orDie,
        )
      }),
    ),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

// S9 (2026-12-20): a quiet page spent 356 calls in 5 min, 211 of them the thread rows' subagents: each active row read
// `delegation.running`, watched its thread's runs and messages, and polled every 30 s.
describe.concurrent('the subagents of a whole thread list', () => {
  it.live(
    'one subscription follows every row, survives a reshuffle and draws a running child once it passed',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-watch-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'lead' })
            const delegated = yield* kernel.invoke(agentDelegate, {
              threadId: lead.id,
              tasks: [{ task: 'Task: hold the line', title: 'held', agent: 'holder' }],
            })
            const [held] = delegated.children
            assert.isDefined(held)
            const quiet = yield* Effect.forEach(
              Array.from({ length: 26 }, (_, index) => `quiet ${String(index)}`),
              title => kernel.invoke(threadsCreate, { title }),
            )

            const first = yield* kernel.stream(delegationSubagentsWatch, { threads: [lead.id, quiet[0]?.id ?? ''] }).pipe(Stream.take(2), Stream.runCollect)
            assert.deepStrictEqual(
              [...first].map(event => [event.threadId, event.answer.rows.map(row => [row.name, row.mark])]),
              [
                [lead.id, [['held', 'running']]],
                [quiet[0]?.id, []],
              ],
              'the server answers each followed thread once on subscribe',
            )

            const calls: Array<string> = []
            const client = countingClient(kernel, calls)
            const follow = (threadId: string) =>
              ThreadSubagentsSource.follow(threadId).pipe(Stream.runDrain, Effect.provideService(KernelClient, client), Effect.forkScoped)
            const rows = yield* Effect.forEach([lead, ...quiet], thread => follow(thread.id))
            const running = yield* ThreadSubagentsSource.follow(lead.id).pipe(
              Stream.filter(answer => answer.running === 1),
              Stream.runHead,
              Effect.provideService(KernelClient, client),
            )
            assert.deepStrictEqual(
              Option.map(running, answer => answer.rows.map(row => row.name)),
              Option.some(['held']),
            )

            // The list re-arranges: a row unmounts and mounts again with its next params.
            const [moved] = rows.splice(4, 1)
            assert.isDefined(moved)
            yield* Fiber.interrupt(moved)
            yield* follow(quiet[3]?.id ?? '')

            const passed = yield* ThreadSubagentsSource.follow(lead.id).pipe(
              Stream.filter(answer => answer.rows[0]?.mark === 'passed'),
              Stream.runHead,
              Effect.provideService(KernelClient, client),
              Effect.forkScoped,
            )
            yield* Deferred.succeed(released, undefined)
            assert.isTrue(Option.isSome(yield* Fiber.join(passed)), 'a child that ends reaches the row through the same subscription')
            // The child's end lands seconds after the reshuffle: a subscription the reshuffle started again would show here.
            assert.deepStrictEqual(calls, ['delegation.subagentsWatch'], '27 rows, a reshuffle: one subscription, no read, run watch or message watch')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})

describe.concurrent('the CLI subagents of a stopped turn', () => {
  // 2026-12-15: a warm turn cancelled after its CLI died kept its two background subagents "Still running after the turn".
  it.live(
    "settles a background CLI subagent once its turn is cancelled: the turn's CLI stopped with it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-stopped-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'lead' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Lead both kinds.' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'lead' })
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 99 } },
                { _tag: 'ToolCall', callId: 'cli-bg', tool: 'Agent', input: { description: 'Plan the fixes', run_in_background: true } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: { parent: 'cli-bg', activity: { _tag: 'Started', background: true, name: 'Plan the fixes', task: null, model: 'opus' } },
                },
              ],
            })
            const markOf = Effect.map(kernel.invoke(delegationThreadSubagents, { threadId: thread.id }), column =>
              column.rows.filter(row => row.callId === 'cli-bg').map(row => [row.mark, row.result]),
            )
            assert.deepStrictEqual(yield* markOf, [['running', null]])
            yield* kernel.invoke(runsCancel, { runId: turn.runId, reason: 'the owner stopped it' })
            // A tool call that already runs finishes first, so the stop shows once the held one is let go.
            yield* Deferred.succeed(released, undefined)
            yield* kernel.stream(runsWatch, { runId: turn.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'cancelled'),
              Stream.runHead,
            )
            assert.deepStrictEqual(
              yield* markOf,
              [['failed', 'Cancelled']],
              'a settled subagent is listed as failed, never as running (owner 2026-12-16: the card keeps the finished count)',
            )
            const rows = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })
            assert.deepStrictEqual(
              rows.filter(row => row.callId === 'cli-bg').map(row => [row.state, row.result]),
              [['failed', 'Cancelled']],
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs one held lead turn.
    20_000,
  )
})

describe.concurrent("a subagent's own delegations", () => {
  // S7: the rows under a turn nest as deep as the delegations do, one read per row a view opened.
  it.live(
    'expands one opened row into its own delegations, one level in, and gives none for a child thread its viewer cannot read',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-nested-' })
        const denied = yield* Ref.make<ReadonlySet<string>>(new Set())
        const gate = definePlugin({
          id: 'fixture.thread-grant',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(threadsGet).admit({
              name: 'fixture-thread-grant',
              guard: input =>
                Effect.map(Ref.get(denied), ids => (ids.has(input.thread) ? Verdict.deny('a subagent thread this viewer cannot read') : Verdict.defer)),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'nested delegations' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Nest one level.' }] })
            // The supervisor only runs while its stream is read: the wake reports of both levels need it.
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), () => Effect.void))
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const [outer] = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })
            if (outer === undefined || outer.threadId === null) return yield* Effect.die('the coordinator started no child')
            const outerThread = outer.threadId
            // A's own delegation is recorded before its child starts: the report it posts to A proves the row exists.
            const report = yield* kernel.stream(messagesWatch, { thread: outerThread }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => textOf(message).startsWith('Subagent result')),
              Stream.runHead,
            )
            assert.isDefined(report)
            // One read per opened row: a row a view did not open lists no delegation of its own.
            assert.deepStrictEqual(
              (yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })).map(row => [row.name, row.depth, row.parent]),
              [['outer', 0, null]],
              "the turn's own row, not what that subagent delegated",
            )
            const expanded = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId, expand: [outer.id] })
            assert.deepStrictEqual(
              expanded.map(row => [row.name, row.depth, row.parent]),
              [
                ['outer', 0, null],
                // Under the id the row has now: a wake of A may have moved it since it was opened.
                ['inner', 1, expanded[0]?.id],
              ],
              "the opened row lists A's own delegation right under it, one level in",
            )
            // The same thread-read check runs on A's thread: a viewer who may not read it gets no nested rows, still no error.
            yield* Ref.set(denied, new Set([outerThread]))
            assert.deepStrictEqual(
              (yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId, expand: [outer.id] })).map(row => row.name),
              ['outer'],
              'a denied child thread contributes nothing to the list',
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [gate],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs the coordinator, A and B turns plus two wakes.
    25_000,
  )

  // Red on m1 (2026-12-24): the coordinator's report of A found A's wake turn at work and moved A's row to that run, so
  // the id opened before it matched no row, and B, delegated by A's first run, was listed nowhere.
  it.live(
    'an opened row keeps its own delegations when its subagent is woken and the row moves to that turn',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-moved-' })
        const lead = yield* Deferred.make<string>()
        const opened = yield* Deferred.make<void>()
        const woken = yield* Deferred.make<void>()
        const moved = yield* Deferred.make<void>()
        const read = yield* Deferred.make<void>()
        const held = definePlugin({
          id: 'fixture.report-while-woken',
          version: '1.0.0',
          setup: Effect.succeed([
            // A's wake turn stays at its model call until the rows were read.
            contribute(modelsInvoke).around({
              name: 'held-wake',
              wrap: next => request =>
                request.system?.includes('NESTED') === true && contentOf(request).includes('Subagent result')
                  ? Stream.unwrap(Deferred.succeed(woken, undefined).pipe(Effect.andThen(Deferred.await(read)), Effect.as(next(request))))
                  : next(request),
            }),
            // The lead hears of A only while that wake turn runs.
            contribute(delegationReport).around({
              name: 'held-report',
              wrap: next => input =>
                Effect.gen(function* () {
                  if (input.parentThreadId !== (yield* Deferred.await(lead))) return yield* next(input)
                  yield* Effect.andThen(Deferred.await(opened), Deferred.await(woken))
                  return yield* Effect.ensuring(next(input), Deferred.succeed(moved, undefined))
                }),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'moved row' })
            yield* Deferred.succeed(lead, thread.id)
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Nest one level.' }] })
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), () => Effect.void))
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const asked = { threadId: thread.id, runId: turn.runId }
            const [before] = yield* kernel.invoke(delegationTurnChildren, asked)
            if (before === undefined) return yield* Effect.die('the coordinator started no child')
            yield* Deferred.succeed(opened, undefined)
            yield* Deferred.await(moved)
            const rows = yield* kernel.invoke(delegationTurnChildren, { ...asked, expand: [before.id] })
            const [after] = rows
            assert.notStrictEqual(after?.id, before.id, 'the row moved to the wake turn')
            const listed = [
              ['outer', null],
              ['inner', after?.id],
            ]
            assert.deepStrictEqual(
              rows.map(row => [row.name, row.parent]),
              listed,
              'opened by the id it had',
            )
            assert.deepStrictEqual(
              (yield* kernel.invoke(delegationTurnChildren, { ...asked, expand: [after?.id ?? ''] })).map(row => [row.name, row.parent]),
              listed,
              'opened by the id it has now',
            )
          }).pipe(Effect.ensuring(Deferred.succeed(read, undefined)), Effect.provideService(CurrentInvocation, alice)),
          [held],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The same turns as the case above.
    25_000,
  )
})

/** A runtime agent another plugin serves (`claude-code`): listed, and its own `agent.run` impl records what it was asked. */
const claudeRuntime = (asked: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-runtime-claude-code',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentsList).finalize({
        name: 'claude-code',
        map: agents =>
          Effect.succeed([
            ...agents,
            {
              id: 'claude-code',
              description: 'A fixture runtime.',
              model: null,
              systemPrompt: '',
              tools: [],
              approvalMode: 'inherit' as const,
              maxSteps: 50,
              isDefault: false,
            },
          ]),
      }),
      contribute(agentRun).impl({
        name: 'claude-code',
        strength: 'normal',
        match: { keys: ['claude-code'] },
        run: input =>
          Ref.update(asked, all => [...all, `${input.agent ?? 'default'} ${input.model ?? 'none'}`]).pipe(
            Effect.as({ runId: input.runId ?? 'fixture-claude-run', started: true, state: 'queued' as const }),
          ),
      }),
    ]),
  })

describe.concurrent('a delegated model picks its runtime', () => {
  it.live(
    'a task naming a claude-code model runs its child on claude-code, and a task whose agent cannot run its model refuses the batch',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'route by model' })
            const coordinator = agent('agent:coordinator', { scope: { thread: thread.id }, correlationId: 'none' })
            const delegated = yield* kernel
              .invoke(agentDelegate, { threadId: thread.id, tasks: [{ task: 'Task: review', model: 'claude-code/claude-opus-5-5', title: 'review' }] })
              .pipe(Effect.provideService(CurrentInvocation, coordinator))
            assert.strictEqual(delegated.children[0]?.agent, 'claude-code')
            assert.deepStrictEqual(yield* Ref.get(asked), ['claude-code claude-code/claude-opus-5-5'])

            const before = (yield* kernel.invoke(agentChildren, { threadId: thread.id })).length
            const refused = yield* kernel
              .invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [
                  { task: 'Task: count apples', agent: 'worker', title: 'apples' },
                  { task: 'Task: review', agent: 'worker', model: 'claude-code/claude-opus-5-5', title: 'review' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, coordinator), Effect.flip)
            assert.strictEqual(refused._tag, 'DelegationRefused')
            assert.include(refused.message, 'claude-code agent CLI')
            assert.lengthOf(yield* kernel.invoke(agentChildren, { threadId: thread.id }), before, 'no child of the refused batch was created')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [claudeRuntime(asked)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins).
    caseLimit,
  )
})

describe.concurrent('a child that works again after its delegated turn', () => {
  // Owner 2026-12-23: "the working threads still arent all properly shown". A finished child a message, a wake or a trigger
  // started again read finished on the card, the banner and the parent's row, while the counts had it at work.
  it.live(
    'reads its thread’s current state everywhere: at work, then waiting on its wake, a grandchild too',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-again-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const reached = (runId: string, state: 'running' | 'completed') =>
              kernel.stream(runsWatch, { runId }).pipe(
                Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === state),
                Stream.runHead,
              )
            const ended = (runId: string) => reached(runId, 'completed')
            /** Delegates a quick task under `parent` and waits for its turn to end. */
            const finishedChild = (parent: string, title: string) =>
              Effect.gen(function* () {
                const made = yield* kernel.invoke(agentDelegate, { threadId: parent, tasks: [{ task: 'Task: count apples', title, agent: 'worker' }] })
                const [child] = made.children
                if (child === undefined) return yield* Effect.die('nothing was delegated')
                yield* ended(child.runId)

                return child
              })
            const startAgain = (threadId: string) =>
              Effect.gen(function* () {
                yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'Task: hold the line' }] })
                const turn = yield* kernel.invoke(agentRun, { threadId, agent: 'holder' })
                // Until it has its slot a turn is queued, which reads as waiting.
                yield* reached(turn.runId, 'running')

                return turn
              })
            const thread = yield* kernel.invoke(threadsCreate, { title: 'lead' })
            const child = yield* finishedChild(thread.id, 'child')
            const grand = yield* finishedChild(child.threadId, 'grand')
            const card = (threadId: string) =>
              Effect.map(kernel.invoke(delegationThreadSubagents, { threadId }), read => ({
                rows: read.rows.map(row => [row.name, row.mark]),
                running: read.running,
                waiting: read.waiting,
                text: read.runningText,
              }))
            assert.deepStrictEqual(yield* card(thread.id), { rows: [['child', 'passed']], running: 0, waiting: 0, text: '' })

            const childTurn = yield* startAgain(child.threadId)
            const grandTurn = yield* startAgain(grand.threadId)
            assert.deepStrictEqual(yield* card(thread.id), { rows: [['child', 'running']], running: 1, waiting: 0, text: '1 running' })
            assert.deepStrictEqual(yield* card(child.threadId), { rows: [['grand', 'running']], running: 1, waiting: 0, text: '1 running' })
            const working = yield* kernel.invoke(threadsCounts, {})
            assert.strictEqual(working.working, 2, 'the Working number is the rows the cards list')
            assert.sameDeepMembers(
              [...working.activeSubagents],
              [
                { thread: child.threadId, ancestors: [thread.id] },
                { thread: grand.threadId, ancestors: [thread.id, child.threadId] },
              ],
            )

            const lastStep = Effect.map(kernel.invoke(delegationThreadSubagents, { threadId: thread.id }), read => read.rows[0]?.lastStepAt)
            const step = yield* kernel.invoke(messagesSend, {
              thread: child.threadId,
              parts: [{ _tag: 'Extension', kind: 'agent.step', data: { runId: childTurn.runId, step: 1 } }],
            })
            assert.strictEqual(yield* lastStep, step.at, 'its own step moves the time')
            yield* kernel.invoke(messagesSend, { thread: child.threadId, parts: [{ _tag: 'Text', text: 'Any news?' }] })
            assert.strictEqual(yield* lastStep, step.at, 'a message it was sent does not')

            yield* Deferred.succeed(released, undefined)
            yield* Effect.all([ended(childTurn.runId), ended(grandTurn.runId)], { concurrency: 2 })
            assert.deepStrictEqual(yield* card(thread.id), { rows: [['child', 'passed']], running: 0, waiting: 0, text: '' })

            yield* kernel.invoke(wakeMe, { threadId: child.threadId, on: 'timer', target: '30m', message: 'Check the deploy.' })
            const parked = yield* kernel.invoke(delegationThreadSubagents, { threadId: thread.id })
            assert.deepInclude(parked, { running: 0, waiting: 1, finished: 0, runningText: '1 waiting' })
            assert.match(parked.rows[0]?.waitingOn ?? '', /^Wakes in (29|30)m/u, 'the row says what it waits for')
            const [facts] = (yield* kernel.invoke(threadsFacts, { threads: [child.threadId] })).facts
            assert.deepInclude(facts, { state: 'waiting' })
            assert.isNumber(facts?.wake?.at)
            const after = yield* kernel.invoke(threadsCounts, {})
            assert.strictEqual(after.working, 0, 'an armed wake is not work')
            assert.deepStrictEqual(after.activeSubagents, [{ thread: child.threadId, ancestors: [thread.id] }])
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs four short turns.
    20_000,
  )
})

describe.concurrent('a child whose turn ends while its work still runs', () => {
  // 2026-12-17: Claude Code executors ended their turn with "Waiting on remote run …; its completion notice wakes me" while
  // a background task ran, and the coordinator was told they completed.
  it.live(
    'reports an armed timer with the answer and records the turn',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const database = (yield* Path.Path).join(home, 'data', 'notrecode.sqlite')
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // The trigger supervisor runs only while its stream is read.
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'background child' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Run it in the background.' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const reportWith = (heading: string) =>
              kernel.stream(messagesWatch, { thread: thread.id }).pipe(
                Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
                Stream.filter(message => textOf(message).includes(heading)),
                Stream.runHead,
                Effect.map(Option.getOrThrow),
                Effect.timeout('10 seconds'),
              )
            const resultsOf = (message: Message) =>
              message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === 'delegation.results' ? [part.data] : []))

            const notice = yield* reportWith('### bg —')
            assert.include(textOf(notice), 'Waiting on the background job')
            assert.include(textOf(notice), '### bg — waiting (Wakes in')
            assert.include(JSON.stringify(resultsOf(notice)), '"state":"waiting"')
            const [child] = yield* kernel.invoke(agentChildren, { threadId: thread.id })
            const rows = yield* Effect.flatMap(
              SqlClient.SqlClient,
              sql => sql<{ wakes: string; jobs: string }>`SELECT wakes, jobs FROM delegation_turn_waits WHERE child_thread = ${child?.threadId ?? ''}`,
            ).pipe(Effect.provide(SqlitePlatform.node({ filename: database })), Effect.provide(NodeServices.layer), Effect.scoped)
            assert.lengthOf(rows, 1)
            assert.include(rows[0]?.wakes ?? '', 'timer')
            assert.strictEqual(rows[0]?.jobs, '[]')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [backgroundWork(true)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins).
    20_000,
  )
  it.live(
    'is reported once as waiting on that work, then as completed when the work ends',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // The trigger supervisor runs only while its stream is read.
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'background child' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Run it in the background.' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const reportWith = (heading: string) =>
              kernel.stream(messagesWatch, { thread: thread.id }).pipe(
                Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
                Stream.filter(message => textOf(message).includes(heading)),
                Stream.runHead,
                Effect.map(Option.getOrThrow),
                Effect.timeout('10 seconds'),
              )
            const resultsOf = (message: Message) =>
              message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === 'delegation.results' ? [part.data] : []))

            const waiting = yield* reportWith('### bg — waiting')
            assert.include(textOf(waiting), 'Waiting on the background job')
            assert.include(JSON.stringify(resultsOf(waiting)), '"state":"waiting"')
            const [child] = yield* kernel.invoke(agentChildren, { threadId: thread.id })
            assert.deepInclude(child, { runId: 'fixture-background', reported: false }, 'the child follows the work that still runs')
            // Owner 2026-12-21: a child parked on its background work read "Still running after the turn", as if stuck.
            const [row] = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })
            assert.deepInclude(row, { state: 'running', waitingOn: 'Its run gives no reason' }, 'its turn row says what it waits on')

            yield* kernel.invoke(runsSignal, { runId: 'fixture-background', event: 'done' })
            const done = yield* reportWith('### bg — completed')
            assert.include(JSON.stringify(resultsOf(done)), '"state":"completed"')
            const reports = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 })).messages.filter(message => resultsOf(message).length > 0)
            assert.lengthOf(reports, 2, 'told once that it waits, once that it finished')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [backgroundFixture],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins).
    20_000,
  )
})

/** Whom the turns of a thread act for, one name each. */
const turnPersons = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const turns = yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId })

    return yield* Effect.forEach(turns, turn =>
      Effect.map(kernel.invoke(runsGet, { runId: turn.runId }), run => Option.getOrNull(Option.map(turnUserOf(run.input), user => principalOf(user).id))),
    )
  })

describe.concurrent('a child nothing will wake', () => {
  it.live(
    'is reported once as stalled after the idle bound and wakes its coordinator; its later end still reports',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'stalled child' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Run it in the background.' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const reportWith = (heading: string) =>
              kernel.stream(messagesWatch, { thread: thread.id }).pipe(
                Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
                Stream.filter(message => textOf(message).includes(heading)),
                Stream.runHead,
                Effect.map(Option.getOrThrow),
                Effect.timeout('10 seconds'),
              )

            // The work the child left waits on an event with no deadline: nothing is due to wake it.
            const stalled = yield* reportWith('### bg — stalled (fixture.background waiting')
            assert.include(JSON.stringify(stalled.parts.flatMap(part => (part._tag === 'Extension' ? [part.data] : []))), '"state":"stalled"')
            // The woken turn answers like the first one did: its reply is the signal the wake ran.
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => textOf(message).includes('Background delegated.')),
              Stream.take(2),
              Stream.runDrain,
              Effect.timeout('10 seconds'),
            )
            assert.lengthOf(yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id }), 2, 'the stall woke the coordinator once')
            assert.deepStrictEqual(yield* turnPersons(thread.id), ['alice', 'alice'], 'the woken turn acts for the person who had it delegated')
            const stalls = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 })).messages.filter(message =>
              textOf(message).includes('— stalled'),
            )
            assert.lengthOf(stalls, 1, 'a stall is reported once, however many sweeps see it')

            yield* kernel.invoke(runsSignal, { runId: 'fixture-background', event: 'done' })
            yield* reportWith('### bg — completed')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [backgroundFixture],
          { stalledMinutes: 0.002 },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins).
    20_000,
  )
})

describe.concurrent('a child nobody waits on', () => {
  // 2026-12-19: archived children woke their coordinator as "Subagent stalled (no run, idle 31 min)". 2026-12-20: a
  // child no run ever started for is told once, as never started, not as stalled (owner: every terminal child state wakes).
  it.live(
    'is not reported when archived, and is reported once as never started when its runtime never started a run',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const stalledMillis = 600
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const stallsOn = (thread: string) =>
              Effect.map(kernel.invoke(messagesList, { thread, limit: 50 }), page => page.messages.filter(message => textOf(message).includes('— stalled')))
            const turnsOn = (thread: string) => Effect.map(kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread }), runs => runs.length)

            const archivedParent = yield* kernel.invoke(threadsCreate, { title: 'archived child' })
            yield* kernel.invoke(messagesSend, { thread: archivedParent.id, parts: [{ _tag: 'Text', text: 'Run it in the background.' }] })
            yield* kernel.invoke(agentRun, { threadId: archivedParent.id, agent: 'coordinator', wait: true })
            // The coordinator's turn ends before its child's: archived mid-turn, the child fails on the read-only thread and
            // rightly wakes its coordinator. The notice that its work still runs says its own turn is over.
            yield* kernel.stream(messagesWatch, { thread: archivedParent.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => textOf(message).includes('### bg — waiting (fixture.background waiting)')),
              Stream.take(1),
              Stream.runDrain,
              Effect.timeout('10 seconds'),
            )
            const [archived] = yield* kernel.invoke(agentChildren, { threadId: archivedParent.id })
            yield* kernel.invoke(threadsArchive, { thread: archived?.threadId ?? '' })
            const archivedTurns = yield* turnsOn(archivedParent.id)

            const runlessParent = yield* kernel.invoke(threadsCreate, { title: 'runless child' })
            const coordinator = agent('agent:coordinator', { scope: { thread: runlessParent.id }, correlationId: 'none' })
            const runless = yield* kernel
              .invoke(agentDelegate, { threadId: runlessParent.id, tasks: [{ task: 'Task: review', model: 'claude-code/claude-opus-5-5', title: 'review' }] })
              .pipe(Effect.provideService(CurrentInvocation, coordinator))
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId: runless.children[0]?.threadId ?? '' }), 0, 'the runtime started no run')

            // The notice is the signal: the sweep that reports a runless child posts it on the parent's thread, and a sweep
            // only reports once it is past the bound. Waiting for two sweep *starts* read the messages while the second
            // sweep was still delivering, which is how a green run went red on a loaded machine (main's check of e11fc310).
            yield* kernel.stream(messagesWatch, { thread: runlessParent.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => textOf(message).includes('### review — never started (no run in')),
              Stream.take(1),
              Stream.runDrain,
              Effect.timeout('10 seconds'),
            )

            assert.lengthOf(yield* stallsOn(archivedParent.id), 0, 'an archived child is not reported as stalled')
            assert.strictEqual(yield* turnsOn(archivedParent.id), archivedTurns, 'nor does it wake its coordinator')
            assert.lengthOf(yield* stallsOn(runlessParent.id), 0, 'a child that never had a run is not reported as stalled')
            const neverStarted = (yield* kernel.invoke(messagesList, { thread: runlessParent.id, limit: 50 })).messages
              .map(textOf)
              .filter(text => text.includes('### review — never started (no run in'))
            assert.lengthOf(neverStarted, 1, 'but once as never started')
            assert.include(neverStarted.join(''), runless.children[0]?.threadId ?? 'missing', 'naming the child')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [backgroundFixture, claudeRuntime(asked)],
          { stalledMinutes: stalledMillis / 60_000 },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins).
    20_000,
  )

  it.live(
    'is left to the other server on the same database that claimed it after the sweep read it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const claimed = yield* Deferred.make<string>()
        // The other server: its own connection, writing its claim between this server's read of the row and its write.
        const claimElsewhere = (thread: string) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`UPDATE delegations SET stalled_at = 1 WHERE child_thread = ${thread}`
          }).pipe(
            Effect.provide(SqlitePlatform.node({ filename: path.join(home, 'data', 'notrecode.sqlite') })),
            Effect.provide(NodeServices.layer),
            Effect.scoped,
            Effect.orDie,
          )
        const otherServer = definePlugin({
          id: 'fixture.other-server',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(threadsGet).around({
              name: 'claim the first child',
              wrap: next => input =>
                Effect.gen(function* () {
                  const invocation = yield* CurrentInvocation
                  if (invocation.correlationId === 'delegation-stalled' && (yield* Deferred.succeed(claimed, input.thread))) yield* claimElsewhere(input.thread)

                  return yield* next(input)
                }),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* kernel.invoke(threadsCreate, { title: 'two children that never started' })
            const made = yield* kernel
              .invoke(agentDelegate, {
                threadId: parent.id,
                tasks: [
                  { task: 'Task: review one', model: 'claude-code/claude-opus-5-5', title: 'one' },
                  { task: 'Task: review two', model: 'claude-code/claude-opus-5-5', title: 'two' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, agent('agent:coordinator', { scope: { thread: parent.id }, correlationId: 'none' })))
            const taken = yield* Deferred.await(claimed)
            const left = made.children.find(child => child.threadId !== taken)?.threadId ?? 'missing'
            // A sweep takes its children one after the other, so the notice of the second says it is done with the first.
            yield* kernel.stream(messagesWatch, { thread: parent.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => textOf(message).includes(`thread ${left}`)),
              Stream.take(1),
              Stream.runDrain,
              Effect.timeout('10 seconds'),
            )
            const { messages } = yield* kernel.invoke(messagesList, { thread: parent.id, limit: 50 })
            assert.lengthOf(
              messages.filter(message => textOf(message).includes(`thread ${taken}`)),
              0,
              'the claimed child is told by the server that claimed it',
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [claudeRuntime(asked), otherServer],
          { stalledMinutes: 0.01 },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins).
    20_000,
  )

  // #63, 2026-12-19: a batch of 8 whose last 2 children never started (the process exited mid-stagger) held 8 of 8 slots
  // and its batch report for good: the open count and the trigger both waited on runs nothing would start.
  it.live(
    'that never started frees its slot and lets its siblings report together',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const stalledMillis = 100
        const delegated = yield* Deferred.make<void>()
        // Only the last child may stall. A busy host can hold a sibling past the bound before its run is recorded or between
        // its end and the joint report; the sweep then reports it alone and the joint report never comes.
        const siblingsNeverIdle = definePlugin({
          id: 'fixture.siblings-never-idle',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(runsList).around({
              name: 'the stalled sweep waits for the delegation and sees fresh runs',
              wrap: next => input =>
                Effect.gen(function* () {
                  const invocation = yield* CurrentInvocation
                  if (invocation.correlationId !== 'delegation-stalled') return yield* next(input)
                  yield* Deferred.await(delegated)

                  return (yield* next(input)).map(run => ({ ...run, updatedAt: Number.MAX_SAFE_INTEGER }))
                }),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const parent = yield* kernel.invoke(threadsCreate, { title: 'batch with a child that never started' })
            const coordinator = agent('agent:coordinator', { scope: { thread: parent.id }, correlationId: 'none' })
            const batch = yield* kernel
              .invoke(agentDelegate, {
                threadId: parent.id,
                tasks: [
                  { task: 'Task: count apples', agent: 'worker', title: 'apples' },
                  { task: 'Task: count pears', agent: 'worker', title: 'pears' },
                  { task: 'Task: review', model: 'claude-code/claude-opus-5-5', title: 'review' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, coordinator))
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId: batch.children[2]?.threadId ?? '' }), 0, 'the last child never started')
            yield* Deferred.succeed(delegated, undefined)

            const together = yield* kernel.stream(messagesWatch, { thread: parent.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.map(textOf),
              Stream.filter(text => text.includes('apples: 3') && text.includes('pears: 5')),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
              Effect.timeout('10 seconds'),
            )
            assert.include(together, 'Subagent results (2 reported)', 'the started siblings report in one message')

            const again = yield* kernel
              .invoke(agentDelegate, {
                threadId: parent.id,
                tasks: [
                  { task: 'Task: nothing 1', agent: 'worker' },
                  { task: 'Task: nothing 2', agent: 'worker' },
                  { task: 'Task: nothing 3', agent: 'worker' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, coordinator))
            assert.lengthOf(again.children, 3, 'the child that never started holds no slot of maxChildren 3')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [claudeRuntime(asked), siblingsNeverIdle],
          { stalledMinutes: stalledMillis / 60_000, maxChildren: 3 },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins).
    20_000,
  )
})

describe.concurrent('a child that ends badly wakes the thread that delegated it', () => {
  // 2026-12-20, owner: "do u properly get notified when a subagent/child thread fails (for w/e reason)?"
  const watching = (title: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const thread = yield* kernel.invoke(threadsCreate, { title })
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Watch breakers.' }] })
      yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })

      return thread.id
    })
  const delegateFrom = (thread: string, tasks: (typeof agentDelegate.input.Type)['tasks']) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel
        .invoke(agentDelegate, { threadId: thread, tasks, wake: 'each' })
        .pipe(
          Effect.provideService(
            CurrentInvocation,
            agent('agent:coordinator', { onBehalfOf: alice.participant, scope: { thread }, correlationId: `delegate-${thread}` }),
          ),
        ),
    )
  const said = (thread: string, text: string, count: number) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel.stream(messagesWatch, { thread }).pipe(
        Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
        Stream.map(textOf),
        Stream.filter(said => said.includes(text)),
        Stream.take(count),
        Stream.runCollect,
        Effect.timeout('10 seconds'),
      ),
    )
  const reportOn = (thread: string, heading: string) => Effect.map(said(thread, heading, 1), texts => texts.join('\n'))
  // The coordinator answers "noted" to every turn: a second one is the turn a report woke.
  const woken = (thread: string) => said(thread, 'noted', 2)

  /** One claim and no recovery: the process that took the turn first also finished it. */
  const startedOnce = (runId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      assert.strictEqual((yield* kernel.invoke(runsLease, { runId })).epoch, 1, 'claimed once')
      assert.strictEqual((yield* kernel.invoke(runsGet, { runId })).redrives, 0, 'never recovered')
    })

  it.live(
    'a child that fails on an error or a provider quota, or is interrupted, wakes its coordinator with its state and error',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const parent = yield* watching('breakers')
            const made = yield* delegateFrom(parent, [
              { task: 'Task: crash', agent: 'breaker', title: 'crash' },
              { task: 'Task: hit the quota', agent: 'breaker', title: 'quota' },
              { task: 'Task: hold the line', agent: 'holder', title: 'held' },
            ])
            assert.include(yield* reportOn(parent, '### crash — failed'), 'scripted invalid request')
            assert.include(yield* reportOn(parent, '### quota — stopped on a limit, continues by itself'), 'continues by itself at ')
            const held = made.children.find(child => child.title === 'held')
            yield* kernel.invoke(runsCancel, { runId: held?.runId ?? '', reason: 'the owner stopped it' })
            // A tool call that already runs finishes first, so the stop shows once the held one is let go.
            yield* Deferred.succeed(released, undefined)
            assert.include(yield* reportOn(parent, '### held — cancelled'), 'the owner stopped it')
            yield* woken(parent)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins).
    20_000,
  )

  // 2026-12-20, owner: a coordinator that stopped its own subagent already knows; anyone else's stop still wakes it.
  it.live(
    'a child its coordinator stopped is reported without waking the coordinator; one stopped by anyone else wakes it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* watching('stoppers')
            const made = yield* delegateFrom(parent, [
              { task: 'Task: hold the line', agent: 'holder', title: 'mine' },
              { task: 'Task: hold the line', agent: 'holder', title: 'theirs' },
            ])
            const runOf = (title: string) => made.children.find(child => child.title === title)?.runId ?? ''
            const cancelled = (runId: string) =>
              kernel.stream(runsWatch, { runId }).pipe(
                Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'cancelled'),
                Stream.runHead,
                Effect.timeout('10 seconds'),
              )
            const coordinator = agent('agent:coordinator', { scope: { thread: parent }, correlationId: 'stop-mine' })
            yield* kernel.invoke(runsCancel, { runId: runOf('mine'), reason: 'not needed' }).pipe(Effect.provideService(CurrentInvocation, coordinator))
            yield* kernel.invoke(runsCancel, { runId: runOf('theirs'), reason: 'the owner stopped it' })
            // A tool call that already runs finishes first, so the stops show once the held ones are let go.
            yield* Deferred.succeed(released, undefined)
            yield* cancelled(runOf('mine'))
            yield* cancelled(runOf('theirs'))

            const mine = yield* kernel.invoke(delegationReport, { parentThreadId: parent, runIds: [runOf('mine')] })
            assert.lengthOf(mine.reported, 1, 'its end is still posted')
            assert.strictEqual(mine.runId, null, 'but the coordinator that stopped it is not woken')
            const theirs = yield* kernel.invoke(delegationReport, { parentThreadId: parent, runIds: [runOf('theirs')] })
            assert.isNotNull(theirs.runId, 'a stop by someone else wakes the coordinator')
          }).pipe(Effect.ensuring(Deferred.succeed(released, undefined)), Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  // 2026-12-20: S1b's child (919494fe) reported `completed` mid-work, kept working in later turns, and its last turn
  // failed: its row was reported and its trigger spent, so nothing woke the coordinator.
  it.live(
    'a later turn of a child that already reported, failing, wakes its coordinator with the failure',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const parent = yield* watching('later failure')
            const made = yield* delegateFrom(parent, [{ task: 'Task: count', agent: 'breaker', title: 'later' }])
            yield* reportOn(parent, '### later — completed')
            yield* woken(parent)
            const child = made.children[0]?.threadId ?? ''
            yield* kernel.invoke(messagesSend, { thread: child, parts: [{ _tag: 'Text', text: 'Now crash, please.' }] })
            const failed = yield* kernel.invoke(agentRun, { threadId: child, agent: 'breaker', wait: true })
            assert.strictEqual(failed.state, 'failed')
            const told = yield* reportOn(parent, '### later — failed')
            assert.include(told, 'scripted invalid request')
            assert.include(told, child)
            // The first noted is the watching turn, the second the completed report's wake, the third this failure's.
            yield* said(parent, 'noted', 3)
            assert.deepStrictEqual(yield* turnPersons(parent), ['alice', 'alice', 'alice'], 'each wake acts for the person who had it delegated')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  // 2026-12-24, 05:05: two servers on one database each posted both of these notices.
  it.live(
    'two servers on one database tell each later failure once, also when one of them is behind',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const behindReached = yield* Deferred.make<void>()
        const behindMayGo = yield* Deferred.make<void>()
        const firstStops = yield* Deferred.make<void>()
        /** Runs `before` when this server's follower of late failures looks at a failed run. */
        const following = (id: string, before: Effect.Effect<void>) =>
          definePlugin({
            id,
            version: '1.0.0',
            setup: Effect.succeed([
              contribute(runsGet).around({
                name: 'follower',
                wrap: next => input =>
                  Effect.flatMap(CurrentInvocation, invocation =>
                    invocation.correlationId === 'delegation-late' ? Effect.andThen(before, next(input)) : next(input),
                  ),
              }),
            ]),
          })
        yield* session(
          home,
          Effect.gen(function* () {
            const first = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(first.stream(triggersRun, {})))
            const parent = yield* watching('told by two servers')
            const made = yield* delegateFrom(parent, [{ task: 'Task: count', agent: 'breaker', title: 'later' }])
            yield* reportOn(parent, '### later — completed')
            const child = made.children[0]?.threadId ?? ''
            const failsAgain = Effect.gen(function* () {
              yield* first.invoke(messagesSend, { thread: child, parts: [{ _tag: 'Text', text: 'Now crash, please.' }] })

              return (yield* first.invoke(agentRun, { threadId: child, agent: 'breaker', wait: true })).runId
            })
            const toldByFirst = (runId: string) => Effect.provideService(said(parent, `run ${runId} `, 1), Kernel, first)
            // The second notice follows the save of the first one's place, which is where the other server starts from.
            const before = [yield* failsAgain, yield* failsAgain]
            yield* Effect.forEach(before, toldByFirst)
            yield* session(
              home,
              Effect.gen(function* () {
                const failed = [yield* failsAgain, yield* failsAgain]
                yield* Effect.forEach(failed, toldByFirst)
                yield* Deferred.await(behindReached)
                yield* Deferred.succeed(firstStops, undefined)
                // Only the server that was behind can tell this one, and it does so after everything it had to catch up on.
                const last = yield* failsAgain
                yield* Deferred.succeed(behindMayGo, undefined)
                yield* said(parent, `run ${last} `, 1)
                const { messages } = yield* first.invoke(messagesList, { thread: parent, limit: 200 })
                const notices = messages.map(textOf).filter(text => text.startsWith('Subagent ended again'))
                for (const runId of [...before, ...failed, last])
                  assert.lengthOf(
                    notices.filter(text => text.includes(`run ${runId} `)),
                    1,
                    'each failure is told once',
                  )
              }).pipe(Effect.provideService(CurrentInvocation, alice)),
              [following('fixture.behind', Effect.andThen(Deferred.succeed(behindReached, undefined), Deferred.await(behindMayGo)))],
              {},
              { recoverRuns: false, takesRuns: false },
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [
            following(
              'fixture.first',
              Effect.flatMap(Deferred.isDone(firstStops), stops => (stops ? Effect.never : Effect.void)),
            ),
          ],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime twice on one home (SQLite, four built-ins).
    30_000,
  )

  // 2026-12-24, 02:03 and 02:17: `notre runs cancel --force` posted this notice, started the coordinator's turn in its own
  // process, exited, and took the turn's CLI down with it.
  it.live(
    'a notice posted inside a short cancel command wakes the coordinator on the server, whose turn outlives the command',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const child = yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const parent = yield* watching('cancelled later')
            const made = yield* delegateFrom(parent, [{ task: 'Task: crash', agent: 'breaker', title: 'later' }])
            yield* reportOn(parent, '### later — failed')
            yield* woken(parent)

            return { parent, thread: made.children[0]?.threadId ?? '' }
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
        const gates = yield* Effect.all({
          childBusy: Deferred.make<void>(),
          wakeReached: Deferred.make<void>(),
          wakeOpen: Deferred.make<void>(),
        })
        // The same gates in both processes: whichever one drives a turn stops at them.
        const held = definePlugin({
          id: 'fixture.held-models',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(modelsInvoke).around({
              name: 'held',
              wrap: next => request => {
                const text = contentOf(request)
                if (text.includes('Stay busy.')) return Stream.unwrap(Effect.as(Deferred.succeed(gates.childBusy, undefined), Stream.never))
                if (text.includes('Subagent ended again'))
                  return Stream.unwrap(
                    Deferred.succeed(gates.wakeReached, undefined).pipe(Effect.andThen(Deferred.await(gates.wakeOpen)), Effect.as(next(request))),
                  )
                return next(request)
              },
            }),
          ]),
        })
        // The server follows no child's end, so the command is always the one that posts the notice.
        const leavesNoticesToOthers = definePlugin({
          id: 'fixture.no-late-notices',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(runsWatch).around({ name: 'one run only', wrap: next => input => (input.runId === undefined ? Stream.never : next(input)) }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const server = yield* Kernel
            yield* server.invoke(messagesSend, { thread: child.thread, parts: [{ _tag: 'Text', text: 'Stay busy.' }] })
            const busy = yield* server.invoke(agentRun, { threadId: child.thread, agent: 'breaker' })
            yield* Deferred.await(gates.childBusy)
            yield* session(
              home,
              Effect.gen(function* () {
                const command = yield* Kernel
                yield* command.invoke(runsCancel, { runId: busy.runId, force: true })
                yield* Deferred.await(gates.wakeReached).pipe(Effect.timeout('10 seconds'))
              }).pipe(Effect.provideService(CurrentInvocation, alice)),
              [held],
              {},
              { submitOnly: true, recoverRuns: false, takesRuns: false },
            )
            const active = yield* server.invoke(runsList, { kind: 'agent.turn', threadId: child.parent, states: ['queued', 'running'] })
            assert.lengthOf(active, 1, 'the coordinator is woken once')
            const wake = active[0]?.runId ?? ''
            assert.strictEqual(active[0]?.state, 'running', 'its turn is still running after the command ended')
            yield* Deferred.succeed(gates.wakeOpen, undefined)
            yield* server.stream(runsWatch, { runId: wake }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
              Effect.timeout('10 seconds'),
            )
            yield* startedOnce(wake)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [held, leavesNoticesToOthers],
          {},
          { takesRuns: true },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime three times on one home (SQLite, four built-ins).
    30_000,
  )

  it.live(
    'delegation.settled keeps following while a reported child that failed later has yet to wake its coordinator',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const held = yield* wakeHeldForThreeLooks('the late notice')
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const parent = yield* watching('later failure followed')
            const made = yield* delegateFrom(parent, [{ task: 'Task: count', agent: 'breaker', title: 'later' }])
            yield* said(parent, 'noted', 2)
            const before = (yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: parent })).map(run => run.runId)
            const child = made.children[0]?.threadId ?? ''
            yield* kernel.invoke(messagesSend, { thread: child, parts: [{ _tag: 'Text', text: 'Now crash, please.' }] })
            yield* kernel.invoke(agentRun, { threadId: child, agent: 'breaker', wait: true })
            yield* Deferred.succeed(held.coordinator, parent)
            const steps = yield* Stream.runCollect(kernel.stream(delegationSettled, { threadId: parent, after: before[0] ?? '' }))
            yield* Deferred.succeed(held.followerEnded, undefined)
            const later = steps.filter(step => step._tag === 'Woken' && !before.includes(step.runId))
            assert.strictEqual(later.length, 1, 'the turn that answers the late failure is followed')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [held.plugin],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a grandchild that ends under an archived parent wakes the root coordinator, naming the grandchild',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const root = yield* watching('root')
            const middle = (yield* delegateFrom(root, [{ task: 'Task: hold the line', agent: 'holder', title: 'middle' }])).children[0]?.threadId ?? ''
            const grand = (yield* delegateFrom(middle, [{ task: 'Task: hold the line', agent: 'holder', title: 'grand' }])).children[0]
            yield* kernel.invoke(threadsArchive, { thread: middle })
            // Forced, since a held tool call finishes before a plain stop shows, and letting it go would end `middle` too.
            yield* kernel.invoke(runsCancel, { runId: grand?.runId ?? '', reason: 'the keeper went away', force: true })
            const told = yield* reportOn(root, '### grand — cancelled')
            assert.include(told, grand?.threadId ?? 'missing')
            assert.include(told, 'the keeper went away')
            yield* woken(root)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})

const approvalsGetMode = defineOperation({
  id: 'approvals.getMode',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Struct({ mode: Schema.String, source: Schema.String }),
})

/** Full access, as a live install runs: an MCP client's writes (the delegation and what it creates) go through. */
const fullAccess = definePlugin({
  id: 'fixture.full-access',
  version: '1.0.0',
  operations: [approvalsGetMode],
  setup: Effect.succeed([
    contribute(approvalsGetMode).impl({ name: 'fixture', strength: 'default', run: () => Effect.succeed({ mode: 'full-access', source: 'default' }) }),
  ]),
})

describe.concurrent('a delegation over a turn’s MCP gateway', () => {
  // 2026-12-18: under warm sessions a Claude Code turn's gateway names only its thread, so agent.delegate arrived as
  // participant `mcp:claude-code` with a random correlation id, found no calling turn, and the child had no model.
  it.live(
    'is the thread’s running turn: the child inherits its agent and is listed under it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'warm lead' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Hold the thread while the child starts.' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'holder' })
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'fixture.hold')),
              Stream.runHead,
            )
            const gateway = { participant: { id: 'mcp:claude-code', kind: 'mcp' as const }, scope: { thread: thread.id }, correlationId: 'mcp:random' }
            const delegated = yield* kernel
              .invoke(agentDelegate, { tasks: [{ task: 'Task: hold the line', title: 'warm child' }] })
              .pipe(Effect.provideService(CurrentInvocation, gateway))
            assert.strictEqual(delegated.children[0]?.agent, 'holder', 'the child runs on the calling turn’s agent')
            const ofTurn = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })
            assert.deepInclude(
              ofTurn.map(child => child.name),
              'warm child',
            )
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released), fullAccess],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs the holding turn and its child.
    20_000,
  )
})

const decodeTurnModel = Schema.decodeUnknownOption(Schema.Struct({ model: Schema.optionalKey(Schema.String) }))

describe.concurrent('the model a delegation hands its child', () => {
  // 2026-12-19: since an MCP delegation inherits the thread's running turn, a Claude Code turn delegating to a codex agent
  // handed it `claude-code/…`, which the codex runtime refused (`codex-model`) before any child started.
  it.live(
    'is the calling turn’s only for a child of the same agent; another agent keeps its own',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'lead on its own model' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Hold the thread while the children start.' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'holder', model: 'scripted/lead' })
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'fixture.hold')),
              Stream.runHead,
            )
            const gateway = { participant: { id: 'mcp:claude-code', kind: 'mcp' as const }, scope: { thread: thread.id }, correlationId: 'mcp:random' }
            const delegated = yield* kernel
              .invoke(agentDelegate, {
                tasks: [
                  { task: 'Task: answer briefly', title: 'other agent', agent: 'worker' },
                  { task: 'Task: hold the line', title: 'same agent' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, gateway))
            const modelOf = (title: string) =>
              Effect.gen(function* () {
                const child = delegated.children.find(each => each.title === title)
                assert.isDefined(child)
                const run = yield* kernel.invoke(runsGet, { runId: child?.runId ?? '' })

                return Option.getOrUndefined(Option.flatMap(decodeTurnModel(run.input), input => Option.fromNullishOr(input.model)))
              })
            assert.notStrictEqual(yield* modelOf('other agent'), 'scripted/lead', 'another agent never runs the calling turn’s model')
            assert.strictEqual(yield* modelOf('same agent'), 'scripted/lead', 'a child of the calling agent inherits its model')
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released), fullAccess],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs the holding turn and its children.
    20_000,
  )
})

describe.concurrent('the Subagents card counts', () => {
  it.live(
    'every finished child, not only the recent ones it lists (owner 2026-12-20: 51 finished read "25 finished")',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-total-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'many children' })
            const child = (index: number) => ({ task: 'Task: count apples', title: `child ${String(index)}`, agent: 'worker' })
            const delegated = yield* kernel.invoke(agentDelegate, {
              threadId: thread.id,
              tasks: [child(0), ...Array.from({ length: 27 }, (_, index) => child(index + 1))],
            })
            yield* Effect.forEach(
              delegated.children,
              child =>
                kernel.stream(runsWatch, { runId: child.runId }).pipe(
                  Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
                  Stream.runHead,
                ),
              { concurrency: 'unbounded' },
            )
            const read = yield* kernel.invoke(delegationThreadSubagents, { threadId: thread.id })
            assert.lengthOf(read.rows, 25, 'the card still lists only the recent ones')
            assert.deepInclude(read, { running: 0, finished: 28, finishedText: '28 finished' })
          }),
          [],
          { maxChildren: 28, maxTasksPerCall: 28 },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, four built-ins) and runs 28 scripted turns.
    30_000,
  )
})
