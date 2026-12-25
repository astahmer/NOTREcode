import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { runKind, runsGet, runsList, runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Deferred, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentChildren, delegationChildThreads, delegationResolve, delegationThreadSubagents, delegationUnresolved } from '../src/contracts.ts'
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
        yield* Effect.forEach([1, 7, 59, 60, 500], limit =>
          Effect.gen(function* () {
            const described = yield* kernel.invoke(agentChildren, { threadId: parent, limit })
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
})
