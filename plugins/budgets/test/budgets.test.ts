import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { inboxList } from '@notrecode/inbox/contracts'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { runsGet, runsWatch } from '@notrecode/runs'
import { messagesList, messagesSend, messagesWatch, type Message, threadsCreate } from '@notrecode/threads/contracts'
import { type Fire, triggersFire, triggersHistory, triggersRun, wakeMe } from '@notrecode/triggers/contracts'
import { Effect, Option, Queue, Stream } from 'effect'
import { budgetsGet, budgetsOverride, budgetsSet, budgetsStatus } from '../src/index.ts'
import { alice, session } from './harness.ts'

const ask = (prompt: string, maxOutputTokens?: number): ModelRequest => ({
  model: 'scripted/default',
  messages: [{ role: 'user', content: prompt }],
  ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
})

const usage = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens })

const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

const notificationTitles = Effect.gen(function* () {
  const kernel = yield* Kernel
  const page = yield* kernel.invoke(inboxList, { status: 'all' })

  return page.items
    .filter(item => item.notification?.producer === 'budgets')
    .map(item => item.title)
    .toReversed()
})

describe('budgets', () => {
  it.live(
    'refuses the call whose estimate would exceed before it spends; alerts once at 80 %; an override lets one call through',
    () =>
      session(
        {
          // Spends 500, 800 (81 %), 100 (87 %), then 300 once overridden.
          turns: [
            { text: ['one'], usage: usage(300, 200) },
            { text: ['two'], usage: usage(700, 100) },
            { text: ['three'], usage: usage(50, 50) },
            { text: ['four'], usage: usage(200, 100) },
          ],
          budgets: {
            maxOutputTokens: 16,
            budgets: [{ id: 'thread-cost', scope: 'thread', metric: 'costMicros', window: 'day', limit: 1_600 }],
          },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Budget alerts' })
          const onThread = withInvocation({ ...alice, scope: { thread: thread.id } })
          const call = (request: ModelRequest) =>
            kernel.stream(modelsInvoke, request).pipe(
              Stream.flatMap(part => (part._tag === 'TextDelta' ? Stream.make(part.delta) : Stream.empty)),
              Stream.mkString,
              onThread,
            )
          assert.strictEqual(yield* call(ask('first')), 'one')
          assert.strictEqual(yield* call(ask('second')), 'two')
          assert.strictEqual(yield* call(ask('third')), 'three')

          // 1400 spent; a call expected to write 200 output tokens, like the largest earlier one, is estimated over 1600 and
          // refused before the provider runs.
          const refused = yield* Effect.flip(call(ask('fourth', 500)))
          assert.strictEqual(refused._tag, 'OperationDenied')
          const reason = refused._tag === 'OperationDenied' ? refused.reason : ''
          assert.include(reason, `budget thread-cost (thread ${thread.id}): 1400µ$ of 1600µ$ spent in this day; this call needs about 2`)
          assert.include(reason, 'notre budgets override thread-cost')
          const recorded = yield* kernel.invoke(usageReport, { groupBy: 'thread', thread: thread.id })
          assert.strictEqual(recorded.groups[0]?.calls, 3, 'the refused call recorded no usage')

          const [status] = yield* kernel.invoke(budgetsStatus, { id: 'thread-cost' })
          assert.deepInclude(status, { subject: thread.id, spent: 1_400, remaining: 200, percent: 87, state: 'alert' })

          // An override is a one-shot approval: the next call runs and gets the script's fourth answer, nothing was skipped.
          const granted = yield* kernel.invoke(budgetsOverride, { id: 'thread-cost', subject: thread.id }).pipe(withInvocation(alice))
          assert.strictEqual(granted.granted, 1)
          assert.strictEqual(yield* call(ask('fourth', 500)), 'four')
          assert.isTrue((yield* Effect.flip(call(ask('fifth'))))._tag === 'OperationDenied', 'the override was used up')

          assert.deepStrictEqual(
            yield* notificationTitles,
            ['Budget thread-cost at 81%', 'Budget thread-cost refused a call', 'Budget thread-cost reached 106%'],
            'one alert per window, even though spend stayed above 80 % for another call',
          )
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      ),
    // Boots the local runtime (SQLite).
    15_000,
  )

  it.live(
    'a call is reserved at the output earlier calls produced, not at the output ceiling, and the overshoot is recorded',
    () =>
      session(
        {
          // Each call spends 1 050 of 5 000. Reserving the 4 096-token ceiling would refuse the fourth call with 1 850 left.
          turns: [
            { text: ['one'], usage: usage(1_000, 50) },
            { text: ['two'], usage: usage(1_000, 50) },
            { text: ['three'], usage: usage(1_000, 50) },
            { text: ['four'], usage: usage(1_000, 50) },
            { text: ['five'], usage: usage(100, 1_000) },
          ],
          budgets: { budgets: [{ id: 'run-cap', scope: 'installation', metric: 'costMicros', window: 'day', limit: 5_000 }] },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const call = (request: ModelRequest) =>
            kernel.stream(modelsInvoke, request).pipe(
              Stream.flatMap(part => (part._tag === 'TextDelta' ? Stream.make(part.delta) : Stream.empty)),
              Stream.mkString,
            )
          assert.strictEqual(yield* call(ask('first')), 'one')
          assert.strictEqual(yield* call(ask('second')), 'two')
          assert.strictEqual(yield* call(ask('third')), 'three')
          assert.strictEqual(yield* call(ask('fourth')), 'four', 'reserved at the 50 output tokens earlier calls wrote')
          // 4 200 spent: the fifth call fits its expectation, then writes 20× more and ends 300 over the cap.
          assert.strictEqual(yield* call(ask('fifth')), 'five')
          const [status] = yield* kernel.invoke(budgetsStatus, { id: 'run-cap' })
          assert.deepInclude(status, { spent: 5_300, remaining: 0, state: 'exhausted' })
          const notifications = (yield* kernel.invoke(inboxList, { status: 'all' })).items.filter(item => item.notification?.producer === 'budgets')
          assert.include(notifications[0]?.body ?? '', '300µ$ over its limit')
          const refused = yield* Effect.flip(call(ask('sixth')))
          assert.strictEqual(refused._tag, 'OperationDenied')
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      ),
    15_000,
  )

  it.live(
    'a run pauses at its next step once its thread budget is spent, and resumes when a person raises the limit',
    () =>
      session(
        {
          turns: [
            { toolCalls: [{ name: 'budgets_list', params: {} }], usage: usage(1_500, 500) },
            { text: ['done'], usage: usage(10, 10) },
          ],
          budgets: { maxOutputTokens: 16, budgets: [{ id: 'thread-cap', scope: 'thread', metric: 'costMicros', window: 'day', limit: 2_000 }] },
          agents: [{ id: 'worker', systemPrompt: 'WORKER', tools: ['budgets.list'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'capped' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'list the budgets' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true })
          assert.strictEqual(run.state, 'paused', 'the model step that reached 100 % committed; the tool step did not start')
          // The budget guard is who stopped the turn, not the agent whose model call crossed the limit.
          assert.deepStrictEqual((yield* kernel.invoke(runsGet, { runId: run.runId })).stoppedBy, { id: 'budgets/thread-cap', as: 'service' })

          const [held] = yield* kernel.invoke(budgetsStatus, { thread: thread.id })
          assert.deepInclude(held, { id: 'thread-cap', spent: 2_000, percent: 100, state: 'exhausted' })
          assert.deepStrictEqual(
            held?.held.map(entry => [entry.runId, entry.mode]),
            [[run.runId, 'paused']],
          )
          const notifications = (yield* kernel.invoke(inboxList, { status: 'all' })).items.filter(item => item.notification?.producer === 'budgets')
          assert.strictEqual(notifications[0]?.title, 'Budget thread-cap reached 100%')
          assert.include(notifications[0]?.body ?? '', `Paused 1 run at the next step: ${run.runId}`)
          assert.include(notifications[0]?.body ?? '', 'notre budgets set thread-cap')

          const raised = yield* kernel.invoke(budgetsSet, {
            budget: { id: 'thread-cap', scope: 'thread', metric: 'costMicros', window: 'day', limit: 5_000 },
          })
          assert.deepStrictEqual(raised.resumed, [run.runId])
          assert.strictEqual(raised.previous?.source, 'config')

          yield* kernel.stream(runsWatch, { runId: run.runId }).pipe(
            Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
            Stream.runHead,
          )
          const last = (yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', limit: 1 })).messages[0]
          assert.strictEqual(last === undefined ? '' : textOf(last), 'done')
          const view = yield* kernel.invoke(budgetsGet, { id: 'thread-cap' })
          assert.deepStrictEqual(
            view.statuses.map(entry => [entry.subject, entry.spent, entry.held.length]),
            [[thread.id, 2_020, 0]],
          )
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      ),
    15_000,
  )

  it.live(
    'a refused model call fails its run with the reason; an override retries it and the turn completes',
    () =>
      session(
        {
          turns: [
            // 985 spent: the next call's estimate (prompt + 16 output tokens) does not fit; the allowed retry spends 10 and stays under.
            { text: ['first'], usage: usage(980, 5) },
            { text: ['second'], usage: usage(5, 5) },
          ],
          budgets: { maxOutputTokens: 16, budgets: [{ id: 'tight', scope: 'installation', metric: 'tokens', window: 'day', limit: 1_000 }] },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'tight' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'one' }] })
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true })).state, 'completed')
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'two' }] })
          const refused = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true })
          assert.strictEqual(refused.state, 'failed')
          const detail = yield* kernel.invoke(runsGet, { runId: refused.runId })
          assert.include(detail.reason ?? '', 'OperationDenied: budget tight (installation): 985 tokens of 1000 tokens spent in this day')

          const override = yield* kernel.invoke(budgetsOverride, { id: 'tight' })
          assert.deepStrictEqual(override.resumed, [refused.runId])
          yield* kernel.stream(runsWatch, { runId: refused.runId }).pipe(
            Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
            Stream.runHead,
          )
          const last = (yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', limit: 1 })).messages[0]
          assert.strictEqual(last === undefined ? '' : textOf(last), 'second')
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      ),
    15_000,
  )

  it.live(
    "a run-scoped override lets every call of the held run through, and only that run's",
    () =>
      session(
        {
          turns: [
            { text: ['first'], usage: usage(980, 5) },
            // The retried run makes two model calls: a one-call override would refuse the second.
            { toolCalls: [{ name: 'budgets_list', params: {} }], usage: usage(5, 5) },
            { text: ['second'], usage: usage(5, 5) },
          ],
          budgets: { maxOutputTokens: 16, budgets: [{ id: 'tight', scope: 'installation', metric: 'tokens', window: 'day', limit: 1_000 }] },
          agents: [{ id: 'worker', systemPrompt: 'WORKER', tools: ['budgets.list'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'tight' })
          const turn = (text: string) =>
            Effect.andThen(
              kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }),
              kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true }),
            )
          assert.strictEqual((yield* turn('one')).state, 'completed')
          const refused = yield* turn('two')
          assert.strictEqual(refused.state, 'failed')

          const override = yield* kernel.invoke(budgetsOverride, { id: 'tight', scope: 'run' })
          assert.deepInclude(override, { scope: 'run', granted: 1, runs: [refused.runId], resumed: [refused.runId] })
          yield* kernel.stream(runsWatch, { runId: refused.runId }).pipe(
            Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
            Stream.runHead,
          )
          const last = (yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', limit: 1 })).messages[0]
          assert.strictEqual(last === undefined ? '' : textOf(last), 'second')

          const next = yield* Effect.flip(turn('three'))
          assert.strictEqual(next._tag, 'OperationDenied', 'another run is still refused')
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      ),
    15_000,
  )

  it.live(
    "a delegated child's calls count against the coordinator's run tree; the trigger-started wake counts against its trigger",
    () => {
      const calls: Array<'coordinator' | 'child' | 'judge' | 'wake'> = []
      const router = (request: ModelRequest) => {
        const text = request.messages.map(message => (message.role === 'user' ? message.content : JSON.stringify(message))).join('\n')
        if (request.system?.includes('WORKER') === true) {
          calls.push('child')
          return { text: ['apples: 3'], usage: usage(10, 5) }
        }
        if (request.system?.startsWith('You are a judge.') === true) {
          calls.push('judge')
          return { text: ['{"verdict":"pass"}'], usage: usage(10, 5) }
        }
        if (request.system?.includes('COORDINATOR') === true) {
          const wake = text.includes('Subagent result')
          calls.push(wake ? 'wake' : 'coordinator')
          if (wake) return { text: ['Summary: apples: 3'], usage: usage(10, 5) }
          if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated.'], usage: usage(10, 5) }
          return {
            toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'count apples', agent: 'worker', title: 'apples' }] } }],
            usage: usage(10, 5),
          }
        }
        throw new Error(`unexpected model call: ${request.system ?? ''}`)
      }
      return session(
        {
          turns: Array.from({ length: 10 }, () => router),
          budgets: {
            maxOutputTokens: 16,
            budgets: [
              { id: 'tree', scope: 'run', metric: 'calls', window: 'run', limit: 100 },
              { id: 'per-trigger', scope: 'trigger', metric: 'calls', window: 'day', limit: 100 },
            ],
          },
          agents: [
            { id: 'coordinator', systemPrompt: 'COORDINATOR', tools: ['agent.delegate'] },
            { id: 'worker', systemPrompt: 'WORKER', tools: [] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fires = yield* Queue.unbounded<Fire>()
          yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
          const thread = yield* kernel.invoke(threadsCreate, { title: 'apples' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'count the apples' }] })
          const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
          assert.strictEqual(first.state, 'completed')
          const fire = yield* Queue.take(fires).pipe(Effect.repeat({ until: each => each.outcome === 'fired' }))
          yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
            Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
            Stream.filter(message => textOf(message).startsWith('Summary:')),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          )

          const tree = yield* kernel.invoke(budgetsGet, { id: 'tree' })
          const root = tree.statuses.find(status => status.subject === first.runId)
          assert.strictEqual(root?.spent, 3, "the coordinator's two model calls and the child's one")
          const perTrigger = yield* kernel.invoke(budgetsGet, { id: 'per-trigger' })
          assert.deepStrictEqual(
            perTrigger.statuses.map(status => [status.subject, status.spent]),
            [[fire.triggerId, 2]],
            "the report trigger's judge call and the coordinator wake it started both count against it",
          )
          // The child runs beside the coordinator, so its call lands before or after the coordinator's second one.
          assert.strictEqual(calls[0], 'coordinator')
          assert.deepStrictEqual(calls.slice(1, 3).toSorted(), ['child', 'coordinator'], 'the child and the answer after the tool result')
          assert.deepStrictEqual(calls.slice(3), ['judge', 'wake'], 'then the report trigger judges, and wakes the coordinator')
          const totalUsage = yield* kernel.invoke(usageReport, { groupBy: 'model' })
          assert.deepStrictEqual(
            totalUsage.groups.map(group => [group.key, group.calls]),
            [['default', 5]],
          )
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      )
    },
    15_000,
  )

  it.live(
    'a trigger over its budget is skipped with the reason recorded, and its action never runs',
    () =>
      session(
        {
          turns: [{ text: ['should not run'] }],
          budgets: { budgets: [{ id: 'no-triggers', scope: 'trigger', metric: 'calls', window: 'day', limit: 0 }] },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'quiet' })
          const wake = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'event', target: 'deploy', agent: 'worker' })
          const fire = yield* kernel.invoke(triggersFire, { id: wake.trigger.id, summary: 'deploy finished' })
          assert.strictEqual(fire.outcome, 'skipped')
          assert.include(fire.reason, `skipped: budget no-triggers (trigger ${wake.trigger.id}): 0 calls of 0 calls spent in this day`)
          const history = yield* kernel.invoke(triggersHistory, { id: wake.trigger.id })
          assert.deepStrictEqual(
            history.map(entry => entry.outcome),
            ['skipped'],
          )
          const messages = yield* kernel.invoke(messagesList, { thread: thread.id })
          assert.deepStrictEqual(messages.messages, [], 'the wake message was never posted')
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      ),
    15_000,
  )
})
