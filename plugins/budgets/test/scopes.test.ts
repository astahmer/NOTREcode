import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { type Budget, budgetsStatus } from '../src/index.ts'
import { alice, session } from './harness.ts'

const ask = (prompt: string): ModelRequest => ({ model: 'scripted/default', messages: [{ role: 'user', content: prompt }] })

/** Each call is one recorded model call: the metric every row counts, so a scope is what the row proves. */
const oneCall = { metric: 'calls' as const, limit: 1 }

interface Row {
  /** The budget id, so a failing row names itself. */
  readonly name: string
  readonly budget: Budget
  readonly caller: Invocation
  /** The subject a refusal names: the participant, the agent or the project the budget counted. */
  readonly subject: string
}

/** Window `run` is not here: it counts per run tree, so it belongs to the `run` scope (the wallMillis row below). */
const windows = ['day', 'week', 'month', 'total', 'rolling'] as const
const rollingMinutes = 60

/** `scope × window`, each row on its own subject so one budget, and only it, covers the row's call. */
const rowFor = (scope: 'agent' | 'project' | 'participant', window: (typeof windows)[number]): Row => {
  const id = `${scope}-${window}`
  const windowed = window === 'rolling' ? { window, rollingMinutes } : { window }
  if (scope === 'project') {
    const project = `proj-${id}`
    return {
      name: id,
      budget: { id, scope, subject: project, ...oneCall, ...windowed },
      caller: agent(`agent:${id}`, { scope: { project } }),
      subject: project,
    }
  }
  const who = scope === 'agent' ? `agent:${id}` : `human-${id}`
  return { name: id, budget: { id, scope, subject: who, ...oneCall, ...windowed }, caller: scope === 'agent' ? agent(who) : human(who), subject: who }
}

const rows: ReadonlyArray<Row> = (['agent', 'project', 'participant'] as const).flatMap(scope => windows.map(window => rowFor(scope, window)))

/** The run tree's own clock: `wallMillis` only means something with scope `run` and window `run`. */
const wallBudget: Budget = { id: 'run-wallMillis', scope: 'run', metric: 'wallMillis', window: 'run', limit: 60_000 }

/** Its subject is the root run, which only exists once a run started, so the caller is built with the run's id. */
const wallRun = (runId: string): Row => ({
  name: wallBudget.id,
  budget: wallBudget,
  caller: agent('agent:run-wallMillis', { correlationId: runId, scope: {} }),
  subject: runId,
})

describe('budget scopes and windows', () => {
  it.effect(
    'every scope and window counts a call, then refuses the next one, naming its own subject',
    () =>
      session(
        {
          // One turn per allowed call: a call per row, plus the run's own and the run row's first call.
          turns: Array.from({ length: 24 }, () => ({ text: ['ok'], usage: { inputTokens: 5, outputTokens: 5 } })),
          budgets: {
            maxOutputTokens: 16,
            budgets: [...rows.map(row => row.budget), wallBudget],
          },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const call = (caller: Invocation, prompt: string) =>
            kernel.stream(modelsInvoke, ask(prompt)).pipe(
              Stream.flatMap(part => (part._tag === 'TextDelta' ? Stream.make(part.delta) : Stream.empty)),
              Stream.mkString,
              withInvocation(caller),
            )
          const refusalOf = (caller: Invocation, prompt: string) =>
            Effect.gen(function* () {
              const attempt = yield* Effect.result(call(caller, prompt))

              assert.strictEqual(attempt._tag, 'Failure', `${prompt}: the call is refused, not allowed`)
              const failure = attempt._tag === 'Failure' ? attempt.failure : undefined
              assert.strictEqual(failure?._tag, 'OperationDenied', `${prompt}: a budget denies it`)
              return failure?._tag === 'OperationDenied' ? failure.reason : ''
            })
          assert.strictEqual(rows.length, 15, 'every scope the table names gets a row per window')

          for (const row of rows) {
            assert.strictEqual(yield* call(row.caller, `${row.name}: first`), 'ok', `${row.name}: the first call is under its limit and runs`)
            const reason = yield* refusalOf(row.caller, `${row.name}: second`)
            assert.include(
              reason,
              `budget ${row.name} (${row.budget.scope} ${row.subject}): 1 calls of 1 calls spent in`,
              `${row.name}: the refusal names its own scope and subject`,
            )
            const [status] = yield* kernel.invoke(budgetsStatus, { id: row.name })
            assert.deepInclude(status, { subject: row.subject, spent: 1, limit: 1, remaining: 0, percent: 100, state: 'exhausted' }, row.name)
          }

          // A run tree counts the time it has been alive: under the limit it runs, over it refuses.
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wallMillis' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true })
          assert.strictEqual(run.state, 'completed', 'the run starts under the wall clock limit')
          const wall = wallRun(run.runId)

          yield* TestClock.adjust('30 seconds')
          assert.strictEqual(yield* call(wall.caller, 'run-wallMillis: first'), 'ok', 'run-wallMillis: 30 s of 60 s spent still runs')
          yield* TestClock.adjust('31 seconds')
          const reason = yield* refusalOf(wall.caller, 'run-wallMillis: second')
          assert.include(reason, `budget run-wallMillis (run ${run.runId}): 61000 ms of 60000 ms spent in this run tree`)
          const [status] = yield* kernel.invoke(budgetsStatus, { id: 'run-wallMillis' })
          assert.deepInclude(status, { subject: run.runId, spent: 61_000, limit: 60_000, remaining: 0, percent: 101, state: 'exhausted' })
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      ),
    // Boots the local runtime (SQLite) and drives sixteen budgets.
    30_000,
  )
})
