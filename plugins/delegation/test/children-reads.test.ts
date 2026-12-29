import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { runKind, runsGet, runsList, runsPlugin, RunStates } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { threadsPlacementFacts } from '@notrecode/threads/facts'
import { Clock, Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { CallSubagents } from '../src/call-subagents.ts'
import {
  agentChildren,
  delegationActivity,
  delegationCallSubagents,
  delegationChildThreads,
  DelegationFailure,
  delegationResolve,
  delegationRunning,
  delegationSubagentsWatch,
  delegationThreadSubagents,
  delegationUnresolved,
} from '../src/contracts.ts'
import { TurnRuns } from '../src/open-failures.ts'
import { delegationPlugin } from '../src/plugin.ts'

/**
 * A coordinator keeps every child it ever had, so whatever reads its children pays for its whole history: the "Still open"
 * footer of one report asked `runs.list` once per child, 922,000 calls in one day (2026-12-23). These reads answer the
 * same as one read per child does, and their number does not follow the children's.
 */

const parent = 'coordinator'
const turnKinds: ReadonlySet<string> = new Set(['fixture.turn'])

/** Counts what each operation was asked, and registers the one run kind that is a turn. */
const fixture = (calls: Array<string>) =>
  definePlugin({
    id: 'fixture-runs',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: 'fixture.turn',
        description: 'A turn.',
        input: Schema.Json,
        output: Schema.Json,
        startOperation: 'agent.run',
        run: input => Effect.succeed(input),
      }),
      contribute(runsList).finalize({ name: 'count-lists', band: 'outermost', map: output => Effect.sync(() => (calls.push('runs.list'), output)) }),
      contribute(runsGet).finalize({ name: 'count-gets', band: 'outermost', map: output => Effect.sync(() => (calls.push('runs.get'), output)) }),
      contribute(messagesList).finalize({
        name: 'count-messages',
        band: 'outermost',
        map: output => Effect.sync(() => (calls.push(...output.messages.map(() => 'message')), output)),
      }),
    ]),
  })

/** The same sequence on every run: a red names a case that stays red. */
const sequence = (seed: number) => {
  let state = seed
  const next = (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return Math.floor((state / 2_147_483_648) * below)
  }
  return { next, pick: <A>(values: readonly [A, ...ReadonlyArray<A>]): A => values[next(values.length)] ?? values[0] }
}

const stoppers = [undefined, undefined, { id: 'someone', as: 'person' }, { id: 'agent', as: 'agent', thread: parent }] as const

/** Children with up to 70 runs each: turns and background work, every end state, equal update times, neighbours created out of order. */
const seed = (input: { readonly children: number; readonly states: readonly [string, ...ReadonlyArray<string>]; readonly runs: number }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const random = sequence(input.children)
    const threads = Array.from({ length: input.children }, (_, index) => `child-${String(index).padStart(4, '0')}`)
    const runs = threads.flatMap(thread =>
      Array.from({ length: random.next(input.runs + 1) }, (_, index) => {
        const value = random.pick(input.states)
        const stoppedBy = value === 'cancelled' ? random.pick(stoppers) : undefined
        const run_id = `${thread}-run-${random.next(1_000_000)}-${index}`
        const context = {
          runId: run_id,
          pendingApproval: null,
          approvalRequests: 0,
          reason: value === 'failed' ? `reason ${index}` : null,
          ...(stoppedBy === undefined ? {} : { stoppedBy }),
        }
        return {
          run_id,
          kind: random.pick(['fixture.turn', 'fixture.turn', 'fixture.background']),
          thread_id: thread,
          input: JSON.stringify(random.next(2) === 0 ? {} : { agent: 'worker', model: `model-${index}` }),
          snapshot: JSON.stringify({ value, context }),
          state: value,
          pin_identity: 'pin',
          pin_plugins: '[]',
          created_at: index * 10 + random.next(30),
          updated_at: (index + random.next(3)) * 10,
          last_activity_at: 0,
        }
      }),
    )
    yield* sql.withTransaction(Effect.forEach(runs, run => sql`INSERT INTO runs ${sql.insert(run)}`))
    const own = new Map(runs.map(run => [run.thread_id, run.run_id]))
    yield* sql.withTransaction(
      Effect.forEach(
        threads.map((thread, index) => ({
          child_thread: thread,
          parent_thread: parent,
          run_id: own.get(thread) ?? 'no-such-run',
          agent: 'worker',
          title: `title ${index}`,
          task: 'a task',
          depth: 1,
          created_at: random.next(20),
          reported_at: 1,
        })),
        row => sql`INSERT INTO delegations ${sql.insert(row)}`,
      ),
    )

    return threads
  })

/** The sweeps read the same operations on their own clock, so they are off: only what a test asks for is counted. */
const withKernel = <A, E>(use: (kernel: KernelShape, calls: Array<string>) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const calls: Array<string> = []
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      runsPlugin(),
      fixture(calls),
      delegationPlugin({ stalledMinutes: 0, limitResume: { enabled: false } }),
    ])

    return yield* use(kernel, calls)
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))

const anyEnd = ['completed', 'completed', 'failed', 'cancelled', 'running'] as const

/** The open failures, each child's newest turn found among all its runs: one read per child. */
const openOnItsOwn = (kernel: KernelShape, threads: ReadonlyArray<string>) =>
  Effect.map(
    Effect.forEach(threads, thread =>
      Effect.map(kernel.invoke(runsList, { threadId: thread, limit: 1000 }), runs => {
        const turn = TurnRuns.latest(runs, turnKinds)
        return turn !== undefined && (turn.state === 'failed' || turn.state === 'cancelled') && turn.stoppedBy?.thread !== parent
          ? [`${thread} ${turn.runId}`]
          : []
      }),
    ),
    found => found.flat().toSorted(),
  )

const openInBatches = (kernel: KernelShape) =>
  Effect.map(kernel.invoke(delegationUnresolved, { threadId: parent }), open => open.map(child => `${child.threadId} ${child.runId}`).toSorted())

/** One finished `fixture.turn` run of a child, written as `seed` writes one: its end time is the run's `updated_at`. */
const finishedTurn = (sql: SqlClient.SqlClient, turn: { readonly runId: string; readonly thread: string; readonly endedAt: number }) =>
  sql`INSERT INTO runs ${sql.insert({
    run_id: turn.runId,
    kind: 'fixture.turn',
    thread_id: turn.thread,
    input: '{}',
    snapshot: JSON.stringify({ value: 'completed', context: { runId: turn.runId, pendingApproval: null, approvalRequests: 0, reason: null } }),
    state: 'completed',
    pin_identity: 'pin',
    pin_plugins: '[]',
    created_at: turn.endedAt,
    updated_at: turn.endedAt,
    last_activity_at: 0,
  })}`

/**
 * Replaces the seed's random runs with the given finished turns, and points every child's delegation at its own turn, so
 * each child has a run of its own and the card draws one row per child. `created_at` of the children is set by the test.
 */
const finishedTurns = (sql: SqlClient.SqlClient, turns: ReadonlyArray<{ readonly runId: string; readonly thread: string; readonly endedAt: number }>) =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM runs WHERE thread_id LIKE 'child-%'`
    yield* Effect.forEach(turns, turn => finishedTurn(sql, turn))
    yield* sql`UPDATE delegations SET run_id = child_thread || '-turn' WHERE parent_thread = ${parent}`
  })

describe("reading a coordinator's children in batches", () => {
  it.live('finds the same open failures as reading the newest turn of each child on its own', () =>
    withKernel(kernel =>
      Effect.gen(function* () {
        const threads = yield* seed({ children: 60, states: anyEnd, runs: 70 })
        const expected = yield* openOnItsOwn(kernel, threads)
        assert.deepStrictEqual(yield* openInBatches(kernel), expected)
        assert.isAbove(expected.length, 5, 'the case holds open failures')
        assert.isBelow(expected.length, threads.length, 'and children without one')
      }),
    ),
  )

  it.live('finds the same open failures after children were retried, went on, failed again and were resolved', () =>
    withKernel(kernel =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const threads = yield* seed({ children: 60, states: anyEnd, runs: 70 })
        const before = yield* openInBatches(kernel)
        const [retried = '', goneOn = '', failedAgain = '', resolved = ''] = before.map(child => child.split(' ')[0] ?? '')
        const fine = threads.find(thread => !before.some(child => child.startsWith(thread))) ?? ''
        const turn = (thread: string, state: string) =>
          Effect.flatMap(Clock.currentTimeMillis, now => {
            const run_id = `${thread}-later`
            const context = { runId: run_id, pendingApproval: null, approvalRequests: 0, reason: null }
            return sql`INSERT INTO runs ${sql.insert({
              run_id,
              kind: 'fixture.turn',
              thread_id: thread,
              input: '{}',
              snapshot: JSON.stringify({ value: state, context }),
              state,
              pin_identity: 'pin',
              pin_plugins: '[]',
              created_at: now,
              updated_at: now,
              last_activity_at: 0,
            })}`
          })
        yield* turn(retried, 'completed')
        yield* turn(goneOn, 'running')
        yield* turn(failedAgain, 'failed')
        yield* turn(fine, 'failed')
        yield* kernel.invoke(delegationResolve, { childThreadId: resolved, note: 'dropped by the owner' })

        const after = yield* openInBatches(kernel)
        const own = yield* openOnItsOwn(kernel, threads)
        assert.deepStrictEqual(
          after,
          own.filter(child => !child.startsWith(resolved)),
        )
        const closed = [retried, goneOn, failedAgain, resolved]
        const untouched = before.filter(child => !closed.some(thread => child.startsWith(thread)))
        assert.deepStrictEqual(after, [...untouched, `${failedAgain} ${failedAgain}-later`, `${fine} ${fine}-later`].toSorted())
      }),
    ),
  )

  it.live('finds a failed turn behind the background runs that followed it, in three reads for a hundred such children', () =>
    withKernel((kernel, calls) =>
      Effect.gen(function* () {
        const threads = yield* seed({ children: 100, states: ['completed'], runs: 0 })
        const sql = yield* SqlClient.SqlClient
        const runs = threads.flatMap(thread =>
          Array.from({ length: 61 }, (_, index) => {
            const run_id = `${thread}-run-${index}`
            const state = index === 0 ? 'failed' : 'completed'
            return {
              run_id,
              kind: index === 0 ? 'fixture.turn' : 'fixture.background',
              thread_id: thread,
              input: '{}',
              snapshot: JSON.stringify({ value: state, context: { runId: run_id, pendingApproval: null, approvalRequests: 0, reason: null } }),
              state,
              pin_identity: 'pin',
              pin_plugins: '[]',
              created_at: index,
              updated_at: index,
              last_activity_at: 0,
            }
          }),
        )
        yield* sql.withTransaction(Effect.forEach(runs, run => sql`INSERT INTO runs ${sql.insert(run)}`))
        calls.length = 0
        const open = yield* kernel.invoke(delegationUnresolved, { threadId: parent })
        assert.sameMembers(
          open.map(child => child.runId),
          threads.map(thread => `${thread}-run-0`),
        )
        assert.strictEqual(calls.length, 3, 'one read for who failed, one for their last turns, one to search the turns of those still open')
      }),
    ),
  )

  it.live('describes each child as reading its run and its newest runs on their own does', () =>
    withKernel(kernel =>
      Effect.gen(function* () {
        const threads = yield* seed({ children: 60, states: anyEnd, runs: 12 })
        const children = yield* kernel.invoke(agentChildren, { threadId: parent, limit: 60 })
        assert.strictEqual(children.length, threads.length)
        yield* Effect.forEach(children, child =>
          Effect.gen(function* () {
            const run = yield* Effect.option(kernel.invoke(runsGet, { runId: child.runId }))
            const recent = yield* kernel.invoke(runsList, { threadId: child.threadId, limit: 5 })
            assert.deepInclude(child, {
              state: Option.match(run, { onNone: () => 'unknown', onSome: detail => detail.state }),
              runState: recent[0]?.state ?? null,
              model: recent.find(summary => summary.agent !== undefined)?.agent?.model ?? null,
            })
          }),
        )
      }),
    ),
  )

  it.live('finds the live children among all of them, the longest without a step first', () =>
    withKernel((kernel, calls) =>
      Effect.gen(function* () {
        const threads = yield* seed({ children: 40, states: ['completed'], runs: 1 })
        const sql = yield* SqlClient.SqlClient
        const goes = (thread: string, at: number) =>
          Effect.gen(function* () {
            const runId = `${thread}-live`
            const row = {
              run_id: runId,
              kind: 'fixture.turn',
              thread_id: thread,
              input: '{}',
              snapshot: JSON.stringify({ value: 'running', context: { runId, pendingApproval: null, approvalRequests: 0, reason: null } }),
              state: 'running',
              pin_identity: 'pin',
              pin_plugins: '[]',
              created_at: 6_000,
              updated_at: 6_000,
              last_activity_at: at,
            }
            yield* sql`INSERT INTO runs ${sql.insert(row)}`
            yield* sql`UPDATE delegations SET run_id = ${runId} WHERE child_thread = ${thread}`
          })
        const [first, second] = threads
        assert.isDefined(first)
        assert.isDefined(second)
        yield* goes(first, 9_000)
        yield* goes(second, 7_000)
        calls.length = 0
        const live = yield* kernel.invoke(agentChildren, { threadId: parent, live: true })
        assert.deepStrictEqual(
          live.map(child => [child.threadId, child.current, child.waitingOn, child.lastStepAt]),
          [
            [second, 'working', null, 7_000],
            [first, 'working', null, 9_000],
          ],
        )
        assert.strictEqual(calls.length, 2, 'the finished children cost no read of their own')
        const newest = yield* kernel.invoke(agentChildren, { threadId: parent, limit: 40 })
        assert.lengthOf(
          newest.filter(child => child.current === 'working'),
          2,
        )
      }),
    ),
  )

  it.live('names the same child threads in the same order as describing them does', () =>
    withKernel(kernel =>
      Effect.gen(function* () {
        yield* seed({ children: 60, states: ['completed'], runs: 1 })
        const sql = yield* SqlClient.SqlClient
        const every = yield* sql<{ readonly child: string }>`SELECT child_thread AS child FROM delegations ORDER BY created_at, rowid`
        yield* Effect.forEach([1, 7, 59, 60, 500], limit =>
          Effect.gen(function* () {
            const described = yield* kernel.invoke(agentChildren, { threadId: parent, limit })
            assert.deepStrictEqual(
              described.map(child => child.threadId),
              every.slice(-limit).map(row => row.child),
            )
            const named = yield* kernel.invoke(delegationChildThreads, { threadId: parent, limit })
            assert.deepStrictEqual(
              named.threads,
              described.map(child => child.threadId),
            )
          }),
        )
        assert.deepStrictEqual(yield* kernel.invoke(delegationChildThreads, { threadId: 'nobody', limit: 5 }), { threads: [] })
      }),
    ),
  )

  it.live('shows the same working children as opening the run of each one does, and opens only those', () =>
    withKernel((kernel, calls) =>
      Effect.gen(function* () {
        yield* seed({ children: 60, states: anyEnd, runs: 6 })
        const children = yield* kernel.invoke(agentChildren, { threadId: parent, limit: 60 })
        const opened = yield* Effect.forEach(children, child =>
          Effect.map(Effect.option(kernel.invoke(runsGet, { runId: child.runId })), run => ({ child, run: Option.getOrUndefined(run) })),
        )
        const expected = opened.flatMap(({ child, run }) =>
          run === undefined || RunStates.isTerminal(run.state)
            ? []
            : [{ threadId: child.threadId, runId: child.runId, title: child.title, state: run.state, startedAt: run.createdAt }],
        )
        calls.length = 0
        const working = yield* kernel.invoke(delegationActivity, { threadId: parent })
        assert.deepStrictEqual(
          working.map(({ threadId, runId, title, state, startedAt }) => ({ threadId, runId, title, state, startedAt })),
          expected,
        )
        assert.isAbove(expected.length, 3, 'the case holds children at work')
        assert.isBelow(expected.length, 30, 'and more that ended')
        assert.strictEqual(calls.filter(call => call === 'runs.get').length, expected.length)
      }),
    ),
  )

  it.live('says where each subagent call stands as opening the run of each one does, in one read', () =>
    withKernel((kernel, calls) =>
      Effect.gen(function* () {
        yield* seed({ children: 40, states: anyEnd, runs: 2 })
        const sql = yield* SqlClient.SqlClient
        const runs = yield* sql<{ readonly run_id: string }>`SELECT run_id FROM runs ORDER BY run_id LIMIT 30`
        const lead = yield* kernel.invoke(threadsCreate, { title: 'lead' })
        yield* Effect.forEach([...runs.map(run => run.run_id), 'no-such-run'], (runId, index) =>
          kernel
            .invoke(messagesSend, {
              thread: lead.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId, step: index, model: { provider: 'p', model: 'm' } } },
                { _tag: 'ToolCall', callId: `call-${index}`, tool: 'Agent', input: { description: `Task ${index}`, run_in_background: index % 2 === 0 } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: { parent: `call-${index}`, activity: { _tag: 'Started', name: null, task: null, model: null, background: index % 2 === 0 } },
                },
              ],
            })
            .pipe(Effect.provideService(CurrentInvocation, agent('worker', { correlationId: 'lead' }))),
        )
        const messages = (yield* kernel.invoke(messagesList, { thread: lead.id, order: 'desc', limit: 500 })).messages
        const states = new Map(
          yield* Effect.forEach(CallSubagents.launchingRuns(messages), runId =>
            Effect.map(Effect.option(kernel.invoke(runsGet, { runId })), run => [runId, Option.getOrUndefined(run)?.state] as const),
          ),
        )
        const expected = CallSubagents.of({
          messages,
          settled: runId => {
            const state = states.get(runId)
            return state === undefined || RunStates.isTerminal(state)
          },
          stopped: runId => ['cancelled', 'failed'].includes(states.get(runId) ?? ''),
          now: yield* Clock.currentTimeMillis,
        })
        calls.length = 0
        const answer = yield* kernel.invoke(delegationCallSubagents, { threadId: lead.id })
        // A call at work counts its time up to now: the two reads are a moment apart.
        const settledFacts = (each: ReadonlyArray<(typeof expected)[number]>) => each.map(call => ({ ...call, durationMs: null, finishedAt: null }))
        assert.deepStrictEqual(settledFacts(answer.calls), settledFacts(expected))
        assert.strictEqual(expected.length, runs.length + 1)
        assert.deepStrictEqual(
          calls.filter(call => call !== 'message'),
          ['runs.list'],
        )
      }),
    ),
  )

  it.live('asks as often for 400 children that completed as for 4', () =>
    Effect.gen(function* () {
      const asked = (children: number) =>
        withKernel((kernel, calls) =>
          Effect.gen(function* () {
            yield* seed({ children, states: ['completed'], runs: 3 })
            calls.length = 0
            yield* kernel.invoke(delegationUnresolved, { threadId: parent })
            const unresolved = calls.length
            yield* kernel.invoke(agentChildren, { threadId: parent, limit: 200 })

            return { unresolved, children: calls.length - unresolved }
          }),
        )
      const few = yield* asked(4)
      assert.deepStrictEqual(few, { unresolved: 1, children: 2 })
      assert.deepStrictEqual(yield* asked(400), few)
    }),
  )

  // 2026-12-26: the branch map asks this for every workspace at rest, every 30 s, and got some 160 `runs.get` in one go.
  it.live('finds the subagents at work of 60 resting threads in as many reads as of 6, and follows a run that starts, ends or is stopped', () =>
    Effect.gen(function* () {
      const reads = (count: number) =>
        withKernel((kernel, calls) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            const threads = Array.from({ length: count }, (_, index) => `lead-${String(index).padStart(2, '0')}`)
            const row = (runId: string, thread: string, state: string, at: number) => ({
              run_id: runId,
              kind: 'fixture.turn',
              thread_id: thread,
              input: '{}',
              snapshot: JSON.stringify({ value: state, context: { runId, pendingApproval: null, approvalRequests: 0, reason: null } }),
              state,
              pin_identity: 'pin',
              pin_plugins: '[]',
              created_at: at,
              updated_at: at,
              last_activity_at: at,
            })
            // Two or three ended turns per thread: 160 runs on 60 threads, as the live page had.
            const turns = threads.flatMap((thread, index) =>
              Array.from({ length: index % 3 === 2 ? 2 : 3 }, (_, turn) => row(`${thread}-turn-${turn}`, thread, 'completed', 1_000 + turn * 1_000)),
            )
            const [lead, other] = threads
            assert.isDefined(lead)
            assert.isDefined(other)
            const delegated = [
              { child: 'worker-a', of: lead },
              { child: 'worker-b', of: lead },
              { child: 'worker-c', of: other },
            ]
            const children = delegated.map(({ child }) => row(`${child}-run`, child, 'completed', 3_100))
            yield* sql.withTransaction(Effect.forEach([...turns, ...children], run => sql`INSERT INTO runs ${sql.insert(run)}`))
            yield* Effect.forEach(
              delegated.map(({ child, of }) => ({
                child_thread: child,
                parent_thread: of,
                parent_run: `${of}-turn-1`,
                run_id: `${child}-run`,
                agent: 'worker',
                title: child,
                task: 'a task',
                depth: 1,
                created_at: 2_100,
                reported_at: 1,
              })),
              each => sql`INSERT INTO delegations ${sql.insert(each)}`,
            )
            const moves = (runId: string, state: string) => {
              const snapshot = JSON.stringify({ value: state, context: { runId, pendingApproval: null, approvalRequests: 0, reason: null } })
              return sql`UPDATE runs SET state = ${state}, snapshot = ${snapshot}, updated_at = updated_at + 1 WHERE run_id = ${runId}`
            }
            const working = Effect.map(kernel.invoke(delegationRunning, { threads }), rows =>
              rows.flatMap(each => each.children.map(child => `${each.threadId} ${child.threadId} ${child.state}`)),
            )

            calls.length = 0
            assert.deepStrictEqual(yield* working, [], 'every subagent ended')
            const atRest = {
              runs: turns.length,
              gets: calls.filter(call => call === 'runs.get').length,
              lists: calls.filter(call => call === 'runs.list').length,
            }
            yield* moves('worker-a-run', 'running')
            yield* moves('worker-c-run', 'running')
            assert.deepStrictEqual(yield* working, [`${lead} worker-a running`, `${other} worker-c running`], 'two started')
            yield* moves('worker-a-run', 'completed')
            assert.deepStrictEqual(yield* working, [`${other} worker-c running`], 'one ended')
            yield* moves('worker-c-run', 'cancelled')
            assert.deepStrictEqual(yield* working, [], 'the other was stopped')

            return atRest
          }),
        )
      const few = yield* reads(6)
      assert.deepStrictEqual(few, { runs: 16, gets: 0, lists: 4 }, 'one list of the turns, one of the open runs, one for each thread that delegated')
      assert.deepStrictEqual(yield* reads(60), { runs: 160, gets: 0, lists: 4 })
    }),
  )

  // 2026-12-24: one card of a lead read the newest 20 and again the newest 100 messages of each of its 50 live children.
  it.live('reads one short page of each child for its step, its model and its answer', () =>
    withKernel((kernel, calls) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const child = (state: 'running' | 'failed', stamped: (index: number) => boolean) =>
          Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: state })
            const runId = `${thread.id}-run`
            yield* Effect.forEach(
              Array.from({ length: 120 }, (_, index) => index),
              index =>
                kernel
                  .invokeEncoded(messagesSend.id, {
                    thread: thread.id,
                    parts: [
                      ...(stamped(index)
                        ? [
                            {
                              _tag: 'Extension',
                              kind: 'agent.step',
                              data: { runId, step: index, model: { provider: 'fixture', model: `m-${index}`, effort: null } },
                            },
                          ]
                        : []),
                      { _tag: 'Text', text: `said ${index}` },
                      { _tag: 'ToolCall', callId: `call-${index}`, tool: 'Look', input: { path: `file-${index}` } },
                    ],
                  })
                  .pipe(Effect.provideService(CurrentInvocation, agent('worker', { correlationId: `${thread.id}-${index}` }))),
              { discard: true },
            )
            const snapshot = { value: state, context: { runId, pendingApproval: null, approvalRequests: 0, reason: null } }
            const run = { run_id: runId, kind: 'fixture.turn', thread_id: thread.id, input: '{}', snapshot: JSON.stringify(snapshot), state }
            yield* sql`INSERT INTO runs ${sql.insert({ ...run, pin_identity: 'pin', pin_plugins: '[]', created_at: 1, updated_at: 2, last_activity_at: 2 })}`
            const row = { child_thread: thread.id, parent_thread: parent, run_id: runId, agent: 'worker', title: state, task: 'a task' }
            yield* sql`INSERT INTO delegations ${sql.insert({ ...row, depth: 1, created_at: 1, reported_at: 1 })}`

            return thread.id
          })
        const listed = Effect.gen(function* () {
          calls.length = 0
          const { rows } = yield* kernel.invoke(delegationThreadSubagents, { threadId: parent })

          return { rows, read: calls.filter(call => call === 'message').length }
        })
        const near = yield* child('running', () => true)
        const one = yield* listed
        assert.deepStrictEqual(
          one.rows.map(row => [row.threadId, row.model, row.current?.includes('file-119')]),
          [[near, 'm-119', true]],
        )
        assert.isAtMost(one.read, 20)

        // A model named further back is still found, within the newest 100 messages.
        const far = yield* child('running', index => index === 40)
        const two = yield* listed
        assert.strictEqual(two.rows.find(row => row.threadId === far)?.model, 'm-40')
        assert.isAtMost(two.read, 20 + 100)

        const ended = yield* child('failed', () => true)
        const three = yield* listed
        const row = three.rows.find(each => each.threadId === ended)
        assert.deepStrictEqual([row?.state, row?.model, row?.detail], ['failed', 'm-119', 'said 119'])
        assert.isAtMost(three.read, 20 + 100 + 20)

        // A page asks for the whole list again each time one child moves: only the child that spoke is read, ended ones too.
        const again = yield* listed
        assert.deepStrictEqual([again.rows, again.read], [three.rows, 0])
        const says = (parts: ReadonlyArray<unknown>) =>
          kernel
            .invokeEncoded(messagesSend.id, { thread: near, parts })
            .pipe(Effect.provideService(CurrentInvocation, agent('worker', { correlationId: 'more' })))
        const nearNow = Effect.map(listed, ({ rows, read }) => {
          const found = rows.find(each => each.threadId === near)
          return { model: found?.model, file: /file-\w+/u.exec(found?.current ?? '')?.[0], read }
        })
        yield* says([
          { _tag: 'Text', text: 'said more' },
          { _tag: 'ToolCall', callId: 'call-more', tool: 'Look', input: { path: 'file-more' } },
        ])
        assert.deepStrictEqual(yield* nearNow, { model: 'm-119', file: 'file-more', read: 1 }, 'only what it said since is read')
        yield* says([{ _tag: 'Text', text: 'thinking' }])
        assert.deepStrictEqual(yield* nearNow, { model: 'm-119', file: 'file-more', read: 1 }, 'words alone change neither its step nor its model')

        // More than a short page since the last look: the newest page is read as on a first look.
        yield* Effect.forEach(
          Array.from({ length: 25 }, (_, index) => index),
          index =>
            says([
              {
                _tag: 'Extension',
                kind: 'agent.step',
                data: { runId: 'later', step: index, model: { provider: 'fixture', model: `n-${index}`, effort: null } },
              },
              { _tag: 'ToolCall', callId: `later-${index}`, tool: 'Look', input: { path: `file-later${index}` } },
            ]),
          { discard: true },
        )
        const caughtUp = yield* nearNow
        assert.deepStrictEqual([caughtUp.model, caughtUp.file], ['n-24', 'file-later24'])
        assert.isAtMost(caughtUp.read, 40)

        // What one person was shown is never another's answer: each reader reads for themselves.
        const other = yield* listed.pipe(Effect.provideService(CurrentInvocation, human('bob', { correlationId: 'bob' })))
        assert.isAbove(other.read, 0)
      }),
    ),
  )

  // 2026-12-25: a page that opens asks through its cards and its watch at once, and each read the last words of every child.
  it.live('reads what a child last said once for the watch and the card of one person, and again for another person', () =>
    Effect.gen(function* () {
      const reads: Array<string> = []
      const looks: Array<string> = []
      const firstRead = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const held = definePlugin({
        id: 'fixture-held',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(threadsPlacementFacts).finalize({
            name: 'note-looks',
            band: 'outermost',
            map: output => Effect.map(CurrentInvocation, ({ participant }) => (looks.push(participant.id), output)),
          }),
          contribute(messagesList).around({
            name: 'hold-children',
            band: 'outermost',
            wrap: next => input =>
              Effect.gen(function* () {
                if (input.thread === parent) return yield* next(input)
                reads.push((yield* CurrentInvocation).participant.id)
                yield* Deferred.succeed(firstRead, undefined)
                yield* Deferred.await(go)

                return yield* next(input)
              }),
          }),
        ]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          fixture([]),
          held,
          delegationPlugin({ stalledMinutes: 0, limitResume: { enabled: false } }),
        ])
        const sql = yield* SqlClient.SqlClient
        const child = yield* kernel.invoke(threadsCreate, { title: 'child' })
        yield* kernel
          .invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'all counted' }] })
          .pipe(Effect.provideService(CurrentInvocation, agent('worker', { correlationId: 'said' })))
        const runId = `${child.id}-run`
        const snapshot = { value: 'completed', context: { runId, pendingApproval: null, approvalRequests: 0, reason: null } }
        const run = { run_id: runId, kind: 'fixture.turn', thread_id: child.id, input: '{}', snapshot: JSON.stringify(snapshot), state: 'completed' }
        yield* sql`INSERT INTO runs ${sql.insert({ ...run, pin_identity: 'pin', pin_plugins: '[]', created_at: 1, updated_at: 2, last_activity_at: 2 })}`
        const row = { child_thread: child.id, parent_thread: parent, run_id: runId, agent: 'worker', title: 'child', task: 'count' }
        yield* sql`INSERT INTO delegations ${sql.insert({ ...row, depth: 1, created_at: 1, reported_at: 1 })}`

        const as = (person: string) => Effect.provideService(CurrentInvocation, human(person, { correlationId: person }))
        const card = kernel.invoke(delegationThreadSubagents, { threadId: parent })
        reads.length = 0
        looks.length = 0
        const watch = yield* kernel
          .stream(delegationSubagentsWatch, { threads: [parent] })
          .pipe(Stream.runHead, as('alice'), Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(firstRead)
        const own = yield* card.pipe(as('alice'), Effect.forkChild({ startImmediately: true }))
        const others = yield* card.pipe(as('bob'), Effect.forkChild({ startImmediately: true }))
        // Each of the three has looked the child up, and has had its turns to ask for its messages, before one is answered.
        yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => looks.length >= 3 }))
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 200 }))
        yield* Deferred.succeed(go, undefined)

        const said = [
          Option.getOrThrow(yield* Fiber.join(watch)).answer.rows[0]?.detail,
          (yield* Fiber.join(own)).rows[0]?.detail,
          (yield* Fiber.join(others)).rows[0]?.detail,
        ]
        assert.deepStrictEqual(said, ['all counted', 'all counted', 'all counted'])
        assert.deepStrictEqual(reads.toSorted(), ['alice', 'bob'], 'one read for each person, however many of their views ask')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))
    }),
  )

  // What is kept of a child is kept for who asks: one agent works for several people, and they are not shown the same.
  it.live('shows an agent what the person it works for may see of a child, whoever that agent worked for before', () =>
    Effect.gen(function* () {
      const forBob = definePlugin({
        id: 'fixture-for-bob',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(messagesList).finalize({
            name: 'less-for-bob',
            band: 'policy',
            map: page =>
              Effect.map(CurrentInvocation, ({ participant }) =>
                participant.onBehalfOf?.id === 'bob'
                  ? { ...page, messages: page.messages.map(message => ({ ...message, parts: [{ _tag: 'Text' as const, text: 'hidden' }] })) }
                  : page,
              ),
          }),
        ]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          fixture([]),
          forBob,
          delegationPlugin({ stalledMinutes: 0, limitResume: { enabled: false } }),
        ])
        const sql = yield* SqlClient.SqlClient
        const ended = (state: 'completed' | 'failed') =>
          Effect.gen(function* () {
            const child = yield* kernel.invoke(threadsCreate, { title: state })
            yield* kernel
              .invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'all counted' }] })
              .pipe(Effect.provideService(CurrentInvocation, agent('worker', { correlationId: 'said' })))
            const runId = `${child.id}-run`
            const snapshot = { value: state, context: { runId, pendingApproval: null, approvalRequests: 0, reason: null } }
            const run = { run_id: runId, kind: 'fixture.turn', thread_id: child.id, input: '{}', snapshot: JSON.stringify(snapshot), state }
            yield* sql`INSERT INTO runs ${sql.insert({ ...run, pin_identity: 'pin', pin_plugins: '[]', created_at: 1, updated_at: 2, last_activity_at: 2 })}`
            const row = { child_thread: child.id, parent_thread: parent, run_id: runId, agent: 'worker', title: state, task: 'count' }
            yield* sql`INSERT INTO delegations ${sql.insert({ ...row, depth: 1, created_at: 1, reported_at: 1 })}`
          })
        // One whose whole row is kept, and one read again each time from the words kept of it.
        yield* ended('completed')
        yield* ended('failed')
        const seenFor = (person: string) =>
          kernel.invoke(delegationThreadSubagents, { threadId: parent }).pipe(
            Effect.map(({ rows }) => rows.map(row => row.detail)),
            Effect.provideService(CurrentInvocation, agent('worker', { correlationId: person, onBehalfOf: human(person).participant })),
          )
        assert.deepStrictEqual(yield* seenFor('alice'), ['all counted', 'all counted'])
        assert.deepStrictEqual(yield* seenFor('bob'), ['hidden', 'hidden'])
        assert.deepStrictEqual(yield* seenFor('alice'), ['all counted', 'all counted'])
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))
    }),
  )

  // 2026-12-24: every minute the check read ten whole turns of each child that ever failed, 1,450 rows a pass, to find a limit among them.
  it.live('looks for turns stopped on a limit without reading the turns of children that failed on something else', () =>
    Effect.gen(function* () {
      const read = { lists: 0, runs: 0, single: 0, accounts: 0 }
      const accountsList = defineOperation({ id: 'accounts.list', kind: 'query', description: 'The accounts.', input: Schema.Struct({}), output: Schema.Json })
      const passed = yield* Deferred.make<void>()
      let passes = 0
      const counted = definePlugin({
        id: 'fixture-counted',
        version: '1.0.0',
        operations: [accountsList],
        setup: Effect.succeed([
          // A pass starts by asking who failed, so the second time that is asked the first pass is over.
          contribute(runsList).around({
            name: 'count-runs',
            band: 'outermost',
            wrap: next => input =>
              Effect.gen(function* () {
                if (input.states !== undefined) passes += 1
                if (passes === 2) {
                  yield* Deferred.succeed(passed, undefined)
                  return yield* Effect.never
                }
                const output = yield* next(input)
                read.lists += 1
                read.runs += output.length

                return output
              }),
          }),
          contribute(accountsList).impl({ name: 'count-accounts', run: () => Effect.sync(() => ((read.accounts += 1), [])) }),
          contribute(runsGet).finalize({ name: 'count-single', band: 'outermost', map: output => Effect.sync(() => ((read.single += 1), output)) }),
        ]),
      })
      yield* Effect.gen(function* () {
        yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          fixture([]),
          counted,
          delegationPlugin({ stalledMinutes: 0, limitResume: { checkEveryMillis: 20 } }),
        ])
        const threads = yield* seed({ children: 40, states: ['failed'], runs: 20 })
        yield* Deferred.await(passed)
        assert.strictEqual(read.lists, 1, 'one read for who failed')
        assert.isAbove(read.runs, 0, 'the case holds failed children')
        assert.isAtMost(read.runs, threads.length, 'one run of each child')
        assert.strictEqual(read.single, 0, 'no failure is opened to learn that it is not a limit')
        assert.strictEqual(read.accounts, 0, 'the accounts are read for a child that waits for a limit alone')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))
    }),
  )

  // Owner 2026-12-28: opening a row with hundreds of subagents read every child's placements and runs before drawing any row. The
  // read now asks for the live ones and the recent settled page only, and counts the rest without reading their rows.
  it.live('reads only the live children and the recent settled page of a 600-child coordinator', () =>
    Effect.gen(function* () {
      const read = { placements: 0, runs: 0 }
      const counting = definePlugin({
        id: 'fixture-subagent-reads',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(threadsPlacementFacts).around({
            name: 'count-placements',
            band: 'outermost',
            wrap: next => input =>
              Effect.map(next(input), output => {
                read.placements += input.threads?.length ?? 0
                return output
              }),
          }),
          contribute(runsList).finalize({
            name: 'count-runs',
            band: 'outermost',
            map: output =>
              Effect.sync(() => {
                read.runs += output.length
                return output
              }),
          }),
        ]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          fixture([]),
          counting,
          delegationPlugin({ stalledMinutes: 0, limitResume: { enabled: false } }),
        ])
        const sql = yield* SqlClient.SqlClient
        yield* seed({ children: 600, states: ['completed'], runs: 3 })
        // Every child names a run of its own: the seed leaves some with none, which would share one id in the card's rows.
        yield* sql`UPDATE delegations SET run_id = child_thread || '-none' WHERE parent_thread = ${parent} AND run_id = 'no-such-run'`
        const live = yield* sql<{ readonly child_thread: string; readonly run_id: string }>`
          SELECT child_thread, run_id FROM delegations WHERE parent_thread = ${parent} AND run_id NOT LIKE '%-none' LIMIT 2`
        assert.lengthOf(live, 2)
        yield* Effect.forEach(live, row => {
          const snapshot = JSON.stringify({ value: 'running', context: { runId: row.run_id, pendingApproval: null, approvalRequests: 0, reason: null } })
          return sql`UPDATE runs SET state = 'running', snapshot = ${snapshot} WHERE run_id = ${row.run_id}`
        })
        read.placements = 0
        read.runs = 0
        const listed = yield* kernel.invoke(delegationThreadSubagents, { threadId: parent })
        assert.lengthOf(listed.rows, 27, 'two live children and the newest settled page of twenty-five')
        assert.strictEqual(listed.running, 2)
        assert.strictEqual(listed.finished, 598, 'the count comes from the coordinator’s total, not from reading the rows')
        assert.deepStrictEqual(
          listed.rows
            .slice(0, 2)
            .map(row => row.threadId)
            .toSorted(),
          live.map(row => row.child_thread).toSorted(),
        )
        assert.isAtMost(read.placements, 27, 'placements read for the rows shown only')
        assert.isAtMost(read.runs, 100, 'runs read for the rows shown only, not all 600')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))
    }),
  )

  it.live('shows the settled children that ended last, though they were created long before the newest ones', () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          fixture([]),
          delegationPlugin({ stalledMinutes: 0, limitResume: { enabled: false } }),
        ])
        const sql = yield* SqlClient.SqlClient
        yield* seed({ children: 40, states: ['completed'], runs: 1 })
        // Child 0000 was created first and its one turn ended last; the other 39 were created later and ended earlier.
        yield* finishedTurns(
          sql,
          Array.from({ length: 40 }, (_, index) => {
            const thread = `child-${String(index).padStart(4, '0')}`
            return { runId: `${thread}-turn`, thread, endedAt: index === 0 ? 999_999 : 10 + index }
          }),
        )
        yield* sql`UPDATE delegations SET created_at = 1000 + CAST(SUBSTR(child_thread, 7) AS INTEGER) WHERE parent_thread = ${parent}`
        yield* sql`UPDATE delegations SET created_at = 1 WHERE child_thread = 'child-0000'`
        const listed = yield* kernel.invoke(delegationThreadSubagents, { threadId: parent })
        const settled = listed.rows.filter(row => row.mark !== 'running').map(row => row.threadId)
        assert.lengthOf(listed.rows, 25, 'the newest settled page of twenty-five by end')
        assert.strictEqual(settled[0], 'child-0000', 'the child that ended last is the first settled row, though it was created first')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))
    }),
  )

  it.live('keeps a child whose delegated run ended long ago when its later turn ended last, among thirty newer ones', () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          fixture([]),
          delegationPlugin({ stalledMinutes: 0, limitResume: { enabled: false } }),
        ])
        const sql = yield* SqlClient.SqlClient
        yield* seed({ children: 40, states: ['completed'], runs: 1 })
        // Child 0000's delegated run ended at 10, long ago; its later turn ended last of all. Children 0001 to 0030 ended
        // in between, so a card that read the delegated run's end would drop it.
        const turns = [
          { runId: 'child-0000-turn', thread: 'child-0000', endedAt: 10 },
          { runId: 'child-0000-later', thread: 'child-0000', endedAt: 999_999 },
          ...Array.from({ length: 30 }, (_, index) => {
            const thread = `child-${String(index + 1).padStart(4, '0')}`
            return { runId: `${thread}-turn`, thread, endedAt: 500 + index }
          }),
          ...Array.from({ length: 9 }, (_, index) => {
            const thread = `child-${String(index + 31).padStart(4, '0')}`
            return { runId: `${thread}-turn`, thread, endedAt: 20 + index }
          }),
        ]
        yield* finishedTurns(sql, turns)
        yield* sql`UPDATE delegations SET created_at = 1 WHERE child_thread = 'child-0000'`
        yield* sql`UPDATE delegations SET created_at = 1000 + CAST(SUBSTR(child_thread, 7) AS INTEGER) WHERE parent_thread = ${parent} AND child_thread <> 'child-0000'`
        const listed = yield* kernel.invoke(delegationThreadSubagents, { threadId: parent })
        const shown = listed.rows.map(row => row.threadId)
        assert.lengthOf(listed.rows, 25, 'the newest settled page of twenty-five by end')
        assert.include(shown, 'child-0000', 'the child whose later turn ended last is shown, not dropped for its old delegated run')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))
    }),
  )

  it.live('fails the subagents read when the runs cannot be listed, instead of answering no subagents', () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const broken = definePlugin({
          id: 'fixture-runs-down',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(runsList).around({
              name: 'runs-down',
              band: 'outermost',
              wrap: () => () => Effect.fail({ _tag: 'RunsDown', message: 'the runs store is down' } as never),
            }),
          ]),
        })
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          fixture([]),
          broken,
          delegationPlugin({ stalledMinutes: 0, limitResume: { enabled: false } }),
        ])
        yield* seed({ children: 3, states: ['running'], runs: 1 })
        const failure = yield* Effect.flip(kernel.invoke(delegationThreadSubagents, { threadId: parent }))
        assert.instanceOf(failure, DelegationFailure, 'a failed runs read fails the card with the delegation failure, not an empty list')
        assert.include(failure.message, 'RunsDown', 'the failure names the runs read that failed')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))
    }),
  )
})
