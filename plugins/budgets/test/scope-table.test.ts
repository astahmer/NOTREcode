import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { type Budget, type BudgetScope, type BudgetWindow, budgetsStatus } from '../src/index.ts'
import { budgetScopes } from '../src/contracts.ts'
import { alice, session } from './harness.ts'

const ask = (prompt: string): ModelRequest => ({ model: 'scripted/default', messages: [{ role: 'user', content: prompt }] })

const rollingMinutes = 60

/** The windows every scope counts in. Window `run` counts per run tree, so only scope `run` may use it. */
const calendarWindows = ['day', 'week', 'month', 'rolling', 'total'] as const

interface Row {
  readonly id: string
  readonly scope: BudgetScope
  readonly window: BudgetWindow
  /** What the row's subject names and the runtime must make before the row can spend: a thread, or a whole run tree. */
  readonly make: 'nothing' | 'thread' | 'run'
  /**
   * How many calls the row's budget allows, in the metric `calls`: one for the row, plus the one its own run already
   * spent before the row starts (a run tree is spent by the run that fills it).
   */
  readonly limit: number
}

const rowOf = (scope: BudgetScope, window: BudgetWindow): Row => {
  const make = scope === 'run' ? 'run' : scope === 'thread' ? 'thread' : 'nothing'
  return { id: `${scope}-${window}`, scope, window, make, limit: make === 'run' ? 2 : 1 }
}

/** One row per scope and per window kind that scope may use: 7 scopes, 36 rows. */
const rows: ReadonlyArray<Row> = budgetScopes.flatMap(scope =>
  (scope === 'run' ? (['run', ...calendarWindows] as const) : calendarWindows).map(window => rowOf(scope, window)),
)

/** The calendar span a window covers, as the status reports it. */
interface Span {
  readonly start: number
  readonly end: number | null
}

/** Who a row's call is made by, and the subject its refusal names. */
interface Attribution {
  readonly caller: Invocation
  readonly subject: string | null
}

const budgetOf = (row: Row): Budget => ({
  id: row.id,
  scope: row.scope,
  metric: 'calls',
  window: row.window,
  limit: row.limit,
  ...(row.window === 'rolling' ? { rollingMinutes } : {}),
})

/** How a budget's window is spelled in a refusal: the words a person reads, not the window id. */
const windowWords = (row: Row): string =>
  row.window === 'rolling' ? `the last ${rollingMinutes} minutes` : row.window === 'run' ? 'this run tree' : `this ${row.window}`

/**
 * The calendar span and the wording this row must produce, worked out here from the window's definition rather than
 * read back from the plugin: the test clock starts at the epoch, which is a Thursday, the 1st of January 1970.
 */
const expectedSpan = (row: Row): Span => {
  const day = 86_400_000
  switch (row.window) {
    case 'day':
      return { start: 0, end: day }
    case 'week':
      return { start: -3 * day, end: 4 * day }
    case 'month':
      return { start: 0, end: 31 * day }
    case 'rolling':
      return { start: -rollingMinutes * 60_000, end: null }
    case 'run':
    case 'total':
      return { start: 0, end: null }
  }
}

/** Who a row's call is attributed to, and the subject a refusal names for it: the caller's own key in that scope. */
const attributionOf = (row: Row, made: { readonly thread: string; readonly run: string }): Attribution => {
  switch (row.scope) {
    case 'installation':
      return { caller: human(`human-${row.id}`), subject: null }
    case 'project': {
      const project = `proj-${row.id}`
      return { caller: human(`human-${row.id}`, { scope: { project } }), subject: project }
    }
    case 'thread':
      return { caller: human(`human-${row.id}`, { scope: { thread: made.thread } }), subject: made.thread }
    case 'agent': {
      const who = `agent:${row.id}`
      return { caller: agent(who), subject: who }
    }
    case 'participant': {
      const who = `human-${row.id}`
      return { caller: human(who), subject: who }
    }
    case 'trigger': {
      // A trigger fire's calls carry `trigger:<id>:<fire>` as their correlation id.
      const trigger = `trig-${row.id}`
      return { caller: human(`human-${row.id}`, { correlationId: `trigger:${trigger}:fire` }), subject: trigger }
    }
    case 'run':
      return { caller: agent(`agent:${row.id}`, { correlationId: made.run }), subject: made.run }
  }
}

/** The words a refusal uses for the row's budget, scope and subject. */
const spendWords = (row: Row, subject: string | null): string =>
  `budget ${row.id} (${row.scope}${subject === null ? '' : ` ${subject}`}): ${row.limit} calls of ${row.limit} calls spent in ${windowWords(row)}`

const spendOnce = (kernel: KernelShape, caller: Invocation, prompt: string) =>
  kernel.stream(modelsInvoke, ask(prompt)).pipe(
    Stream.flatMap(part => (part._tag === 'TextDelta' ? Stream.make(part.delta) : Stream.empty)),
    Stream.mkString,
    withInvocation(caller),
  )

describe('budget scope × window table', () => {
  for (const row of rows) {
    it.effect(
      `${row.scope} × ${row.window}: counts one call and refuses the next, naming its subject and its window`,
      () =>
        session(
          {
            turns: Array.from({ length: 6 }, () => ({ text: ['ok'], usage: { inputTokens: 5, outputTokens: 5 } })),
            budgets: { maxOutputTokens: 16, budgets: [budgetOf(row)] },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const made = { thread: '', run: '' }
            if (row.make === 'thread') {
              const thread = yield* kernel.invoke(threadsCreate, { title: `${row.id} thread` })
              made.thread = thread.id
            }
            if (row.make === 'run') {
              const thread = yield* kernel.invoke(threadsCreate, { title: `${row.id} run` })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
              const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true })
              assert.strictEqual(run.state, 'completed', 'the run tree the row spends in completes')
              made.run = run.runId
            }
            const { caller, subject } = attributionOf(row, made)

            assert.strictEqual(yield* spendOnce(kernel, caller, `${row.id}: first`), 'ok', `${row.id}: the call under the limit runs`)

            const attempt = yield* Effect.result(spendOnce(kernel, caller, `${row.id}: second`))
            assert.strictEqual(attempt._tag, 'Failure', `${row.id}: the call past the limit is refused, not allowed`)
            const failure = attempt._tag === 'Failure' ? attempt.failure : undefined
            assert.strictEqual(failure?._tag, 'OperationDenied', `${row.id}: a budget denies it`)
            const reason = failure?._tag === 'OperationDenied' ? failure.reason : ''
            assert.include(reason, spendWords(row, subject), `${row.id}: the refusal names this row's scope, subject, unit and window`)

            const [status] = yield* kernel.invoke(budgetsStatus, { id: row.id })
            assert.deepInclude(
              status,
              {
                id: row.id,
                scope: row.scope,
                window: row.window,
                subject,
                spent: row.limit,
                limit: row.limit,
                remaining: 0,
                percent: 100,
                state: 'exhausted',
              },
              `${row.id}: the spend the runtime recorded is this row's, in this window`,
            )
            // The calendar span is the window's own arithmetic: an off-by-one in it moves these numbers.
            const span = expectedSpan(row)
            assert.strictEqual(status?.windowStart, span.start, `${row.id}: the window starts where the ${row.window} window starts`)
            assert.strictEqual(status?.windowEnd, span.end, `${row.id}: the window ends where the ${row.window} window ends`)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        ),
      // Boots the local runtime (SQLite) per row; the rows with a run tree drive one.
      20_000,
    )
  }

  /**
   * `wallMillis` counts a run tree's own clock, so it only means something with scope `run` and window `run`. It is the
   * one metric no call spends: the run's elapsed time is the spend.
   */
  it.effect(
    'run × wallMillis: a run tree counts the time it has been alive, and refuses at its limit exactly',
    () =>
      session(
        {
          // One turn for the run's own model call, one for the call the row lets through.
          turns: Array.from({ length: 3 }, () => ({ text: ['ok'], usage: { inputTokens: 5, outputTokens: 5 } })),
          budgets: { maxOutputTokens: 16, budgets: [{ id: 'run-wallMillis', scope: 'run', metric: 'wallMillis', window: 'run', limit: 30_000 }] },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'run-wallMillis' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true })
          const caller = agent('agent:run-wallMillis', { correlationId: run.runId })

          assert.strictEqual(yield* spendOnce(kernel, caller, 'wallMillis: at 0 ms'), 'ok', 'a run tree that just started has spent no time')

          yield* TestClock.adjust('30 seconds')
          const attempt = yield* Effect.result(spendOnce(kernel, caller, 'wallMillis: at 30 s'))
          assert.strictEqual(attempt._tag, 'Failure', '30000 ms of its 30000 ms limit refuses the next call')
          const failure = attempt._tag === 'Failure' ? attempt.failure : undefined
          assert.strictEqual(failure?._tag, 'OperationDenied')
          assert.include(
            failure?._tag === 'OperationDenied' ? failure.reason : '',
            `budget run-wallMillis (run ${run.runId}): 30000 ms of 30000 ms spent in this run tree`,
          )

          const [status] = yield* kernel.invoke(budgetsStatus, { id: 'run-wallMillis' })
          assert.deepInclude(status, { subject: run.runId, spent: 30_000, limit: 30_000, percent: 100, state: 'exhausted' })
          assert.strictEqual(status?.windowStart, 0, 'a run tree counts from the tree, not from a calendar')
          assert.strictEqual(status?.windowEnd, null)
        }).pipe(Effect.provideService(CurrentInvocation, alice)),
      ),
    20_000,
  )
})
