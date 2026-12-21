import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import {
  makePresencePlugin,
  presenceChanged,
  presenceHere,
  presenceList,
  presenceOverview,
  presenceSetVisibility,
  presenceVisibility,
  presenceWatch,
} from '@notrecode/presence'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Option, Path, Queue, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { Agents } from '../src/agents.ts'

/**
 * The "Agents" setting (plan §9 M21): each person picks how agents show to them, grouped (the default), all, or hidden.
 * Hidden leaves agents out of every presence answer that person reads, except an agent waiting for approval; it is
 * stored per participant, so Bea hiding agents changes nothing for Sam.
 */

const as = (id: string, kind: 'human' | 'agent' = 'human'): Invocation => ({ participant: { id, kind }, scope: {}, correlationId: `corr-${id}` })
const ann = as('ann')
const bea = as('bea')
const sam = as('sam')
const coder = as('agent:coder', 'agent')
const reviewer = as('agent:reviewer', 'agent')

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

/** Two active runs on t1: the coder's runs a tool, the reviewer's waits for approval. */
const runsList = defineOperation({
  id: 'runs.list',
  kind: 'query',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    states: Schema.optionalKey(Schema.Array(Schema.String)),
    limit: Schema.optionalKey(Schema.Number),
  }),
  output: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      kind: Schema.String,
      threadId: Schema.NullOr(Schema.String),
      state: Schema.String,
      createdAt: Schema.Number,
      updatedAt: Schema.Number,
    }),
  ),
})
const twoRuns = definePlugin({
  id: 'runs-fixture',
  version: '1.0.0',
  operations: [runsList],
  setup: Effect.succeed([
    contribute(runsList).impl({
      name: 'fixture',
      strength: 'default',
      run: input =>
        Effect.succeed(
          [
            { runId: 'r-busy', kind: 'agent.turn', threadId: 't1', state: 'running', createdAt: 1_000, updatedAt: 4_000 },
            { runId: 'r-wait', kind: 'agent.turn', threadId: 't1', state: 'waitingApproval', createdAt: 1_000, updatedAt: 4_000 },
          ].filter(run => input.threadId === undefined || run.threadId === input.threadId),
        ),
    }),
  ]),
})

/** Ann, Bea and Sam on t1 with two agents: one running a tool, one waiting for approval. */
const seated = Effect.gen(function* () {
  yield* TestClock.setTime(10_000)
  const kernel = yield* makeKernelWithBus([makePresencePlugin(), twoRuns])
  yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(ann))
  yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(bea))
  yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(sam))
  yield* TestClock.adjust(10)
  yield* kernel.invoke(presenceWatch, { thread: 't1', runId: 'r-busy', focus: { panel: 'tool', anchor: 'call-1' } }).pipe(withInvocation(coder))
  yield* kernel.invoke(presenceWatch, { thread: 't1', runId: 'r-wait' }).pipe(withInvocation(reviewer))

  return kernel
})

const sorted = (ids: ReadonlyArray<string>) => [...ids].sort()

describe('presence agents setting: grouped, all or hidden, per person (M21)', () => {
  it.effect('grouped is the default, and the choice round-trips without touching "hide where I am"', () =>
    Effect.gen(function* () {
      const kernel = yield* seated
      assert.deepStrictEqual(yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(bea)), {
        where: true,
        agents: 'grouped',
        status: 'visible',
        showIdle: true,
      })

      assert.deepStrictEqual(yield* kernel.invoke(presenceSetVisibility, { agents: 'all' }).pipe(withInvocation(bea)), {
        where: true,
        agents: 'all',
        status: 'visible',
        showIdle: true,
      })
      assert.deepStrictEqual(yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(bea)), {
        where: true,
        agents: 'all',
        status: 'visible',
        showIdle: true,
      })

      // An older caller sends `where` alone: the agents choice it does not know about stays.
      assert.deepStrictEqual(yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(bea)), {
        where: false,
        agents: 'all',
        status: 'hide-where',
        showIdle: true,
      })
      assert.deepStrictEqual(yield* kernel.invoke(presenceSetVisibility, { agents: 'hidden' }).pipe(withInvocation(bea)), {
        where: false,
        agents: 'hidden',
        status: 'hide-where',
        showIdle: true,
      })
      assert.deepStrictEqual(
        yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(sam)),
        { where: true, agents: 'grouped', status: 'visible', showIdle: true },
        'sam keeps his own',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('hidden drops agents from the header, rows and Here now, except the one waiting for approval; Sam still sees both', () =>
    Effect.gen(function* () {
      const kernel = yield* seated
      yield* kernel.invoke(presenceSetVisibility, { agents: 'hidden' }).pipe(withInvocation(bea))

      const header = (who: Invocation) => kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(who))
      const beaHeader = yield* header(bea)
      assert.deepStrictEqual(sorted(beaHeader.watchers.map(watcher => watcher.participant)), ['agent:reviewer', 'ann', 'bea', 'sam'])
      assert.strictEqual(beaHeader.watching, 4, 'the popover counts what it lists')
      assert.strictEqual(beaHeader.state, 'attended')
      const samHeader = yield* header(sam)
      assert.deepStrictEqual(sorted(samHeader.watchers.map(watcher => watcher.participant)), ['agent:coder', 'agent:reviewer', 'ann', 'bea', 'sam'])

      const overview = (who: Invocation) =>
        Effect.map(Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, who))), Option.getOrThrow)
      const beaRows = yield* overview(bea)
      assert.strictEqual(beaRows.agents, 'hidden')
      assert.deepStrictEqual(
        beaRows.threads.map(row => [row.thread, row.watching, sorted(row.watchers.map(watcher => `${watcher.participant} ${watcher.activity ?? '-'}`))]),
        [['t1', 3, ['agent:reviewer waiting-approval', 'ann -', 'sam -']]],
        'the waiting agent keeps its face on the row; the one running a tool is gone',
      )
      const samRows = yield* overview(sam)
      assert.strictEqual(samRows.agents, 'grouped')
      assert.strictEqual(samRows.threads[0]?.watching, 4, 'sam counts both agents')

      const here = (who: Invocation) =>
        Effect.map(kernel.invoke(presenceHere, {}).pipe(withInvocation(who)), answer => answer.here.map(entry => entry.participant))
      assert.deepStrictEqual(sorted(yield* here(bea)), ['agent:reviewer', 'ann', 'sam'])
      assert.deepStrictEqual(sorted(yield* here(sam)), ['agent:coder', 'agent:reviewer', 'ann', 'bea'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a change re-reads the header Bea follows at once, and showing agents again brings them back', () =>
    Effect.gen(function* () {
      const kernel = yield* seated
      const views = yield* Queue.unbounded<ReadonlyArray<string>>()
      yield* kernel.stream(presenceChanged, { thread: 't1' }).pipe(
        Stream.provideService(CurrentInvocation, bea),
        Stream.runForEach(view => Queue.offer(views, sorted(view.watchers.map(watcher => watcher.participant)))),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(views), ['agent:coder', 'agent:reviewer', 'ann', 'bea', 'sam'])
      yield* kernel.invoke(presenceSetVisibility, { agents: 'hidden' }).pipe(withInvocation(bea))
      assert.deepStrictEqual(yield* Queue.take(views), ['agent:reviewer', 'ann', 'bea', 'sam'])
      yield* kernel.invoke(presenceSetVisibility, { agents: 'all' }).pipe(withInvocation(bea))
      assert.deepStrictEqual(yield* Queue.take(views), ['agent:coder', 'agent:reviewer', 'ann', 'bea', 'sam'])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a database from before the setting gains it: a stored "hide where I am" stays, and the agents read grouped', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const sql = yield* SqlClient.SqlClient
      // The preferences table as 002 created it, with a person who already hides where they are.
      yield* migrate({
        plugin: 'presence',
        migrations: [
          {
            id: '001-presence-leases',
            run: Effect.gen(function* () {
              yield* sql`CREATE TABLE presence_leases (thread TEXT NOT NULL, participant TEXT NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL,
                via TEXT NOT NULL, name TEXT, run_id TEXT, since INTEGER NOT NULL, seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
                PRIMARY KEY (thread, participant, session))`
              yield* sql`CREATE INDEX presence_leases_expiry ON presence_leases (expires_at)`
            }),
          },
          {
            id: '002-presence-focus',
            run: Effect.gen(function* () {
              yield* sql`ALTER TABLE presence_leases ADD COLUMN focus_panel TEXT`
              yield* sql`ALTER TABLE presence_leases ADD COLUMN focus_anchor TEXT`
              yield* sql`CREATE TABLE presence_prefs (participant TEXT PRIMARY KEY, share_where INTEGER NOT NULL)`
            }),
          },
        ],
      })
      yield* sql`INSERT INTO presence_prefs VALUES ('ann', 0)`
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      assert.deepStrictEqual(yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(ann)), {
        where: false,
        agents: 'grouped',
        status: 'hide-where',
        showIdle: true,
      })
      assert.deepStrictEqual(yield* kernel.invoke(presenceSetVisibility, { agents: 'hidden' }).pipe(withInvocation(ann)), {
        where: false,
        agents: 'hidden',
        status: 'hide-where',
        showIdle: true,
      })
    }).pipe(Effect.provide(database)),
  )

  it('keeps people, the reader itself and an agent waiting for approval', () => {
    const watcher = (participant: string, kind: 'human' | 'agent', activity: 'running' | 'waiting-approval' | null) => ({ participant, kind, activity })
    const all = [watcher('ann', 'human', null), watcher('agent:coder', 'agent', 'running'), watcher('agent:reviewer', 'agent', 'waiting-approval')]
    assert.deepStrictEqual(Agents.shown('grouped', all, 'bea'), all)
    assert.deepStrictEqual(Agents.shown('all', all, 'bea'), all)
    assert.deepStrictEqual(
      Agents.shown('hidden', all, 'bea').map(entry => entry.participant),
      ['ann', 'agent:reviewer'],
    )
    assert.deepStrictEqual(
      Agents.shown('hidden', all, 'agent:coder').map(entry => entry.participant),
      ['ann', 'agent:coder', 'agent:reviewer'],
      'an agent reading its own thread still sees itself',
    )
    const activities = new Map([
      ['r-busy', 'running' as const],
      ['r-wait', 'waiting-approval' as const],
    ])
    assert.isTrue(Agents.keepsRow({ kind: 'human', run_id: null }, activities))
    assert.isFalse(Agents.keepsRow({ kind: 'agent', run_id: 'r-busy' }, activities))
    assert.isTrue(Agents.keepsRow({ kind: 'agent', run_id: 'r-wait' }, activities))
    assert.isFalse(Agents.keepsRow({ kind: 'agent', run_id: null }, activities), 'an agent with no run cannot be waiting')
  })
})
