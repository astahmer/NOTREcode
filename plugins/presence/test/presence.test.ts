import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { makeParticipantsPlugin, participantsSetFor } from '@notrecode/participants'
import {
  makePresencePlugin,
  presenceChanged,
  presenceLeave,
  presenceList,
  presenceSetVisibility,
  presenceVisibility,
  presenceWatch,
  presenceWhereabouts,
} from '@notrecode/presence'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer, Option, Path, Queue, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })
const root = as('root')
const alice = as('alice')
const bob = as('bob')
const self = as('mine')

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

const leaseRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE name = 'presence_leases'`

  if (tables.length === 0) return undefined
  return (yield* sql<{ readonly rows: number }>`SELECT COUNT(*) AS rows FROM presence_leases`)[0]?.rows
})

/** A runs.list with one active agent run, the shape the runs plugin answers, so presence lists the run as an agent. */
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
const oneActiveRun = definePlugin({
  id: 'runs-fixture',
  version: '1.0.0',
  operations: [runsList],
  setup: Effect.succeed([
    contribute(runsList).impl({
      name: 'fixture',
      strength: 'default',
      run: input =>
        Effect.succeed(
          input.threadId === 't1' && input.states?.includes('running') === true
            ? [{ runId: 'r1', kind: 'agent.turn', threadId: 't1', state: 'running', createdAt: 1_000, updatedAt: 4_000 }]
            : input.threadId === 't-parked' && input.states?.includes('waitingApproval') === true
              ? [{ runId: 'r2', kind: 'agent.turn', threadId: 't-parked', state: 'waitingApproval', createdAt: 1_000, updatedAt: 4_000 }]
              : [],
        ),
    }),
  ]),
})

/** A run's turn input names its agent (`runs.get`), and `agents.get` answers that agent's identity: what presence names it by. */
const runsGet = defineOperation({
  id: 'runs.get',
  kind: 'query',
  input: Schema.Struct({ runId: Schema.String }),
  output: Schema.Struct({ runId: Schema.String, threadId: Schema.NullOr(Schema.String), input: Schema.Json }),
})
class AgentNotFound extends Schema.TaggedError<AgentNotFound>()('AgentNotFound', { id: Schema.String }) {}
const agentsGet = defineOperation({
  id: 'agents.get',
  kind: 'query',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({
    id: Schema.String,
    name: Schema.optionalKey(Schema.String),
    glyph: Schema.optionalKey(Schema.String),
    tone: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  }),
  error: AgentNotFound,
})
const agentDirectory = definePlugin({
  id: 'agents-fixture',
  version: '1.0.0',
  operations: [runsGet, agentsGet],
  setup: Effect.succeed([
    contribute(runsGet).impl({
      name: 'fixture',
      strength: 'default',
      run: input => Effect.succeed({ runId: input.runId, threadId: 't1', input: { threadId: 't1', agent: input.runId === 'r1' ? 'didi' : 'nobody' } }),
    }),
    contribute(agentsGet).impl({
      name: 'fixture',
      strength: 'default',
      run: input =>
        input.id === 'didi' ? Effect.succeed({ id: 'didi', name: 'Didi', glyph: 'flask', tone: 2 }) : Effect.fail(new AgentNotFound({ id: input.id })),
    }),
  ]),
})

/** One active agent run, answerable with its record: the agent it runs as and the person whose turn it is. */
const oneRunWithRecord = definePlugin({
  id: 'runs-record-fixture',
  version: '1.0.0',
  operations: [runsList, runsGet],
  setup: Effect.succeed([
    contribute(runsList).impl({
      name: 'fixture',
      strength: 'default',
      run: () => Effect.succeed([{ runId: 'r1', kind: 'agent.turn', threadId: 't-origin', state: 'running', createdAt: 1_000, updatedAt: 4_000 }]),
    }),
    contribute(runsGet).impl({
      name: 'fixture',
      strength: 'default',
      run: input =>
        Effect.succeed({ runId: input.runId, threadId: 't-origin', input: { agent: 'notrecode', user: { id: 'mine', kind: 'human' }, threadId: 't-origin' } }),
    }),
  ]),
})

/** The `tools.exposed` base the mcp plugin provides, so the exposure marks load without it. */
const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('presence leases', () => {
  it.effect('a heartbeat lists its watcher, a second watcher sees two, two tabs of one person count once, leave removes it', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const first = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'tab-a', name: 'Alice' }).pipe(withInvocation(alice))
      assert.deepInclude(first, { thread: 't1', watching: 1, joined: true, heartbeatMillis: 10_000, ttlMillis: 30_000 })
      assert.deepStrictEqual(first.self, { participant: 'alice', session: 'tab-a', presenting: false })
      assert.deepInclude(first.watchers[0], {
        participant: 'alice',
        kind: 'human',
        via: 'web',
        name: 'Alice',
        source: 'lease',
        since: 10_000,
        ageMillis: 0,
        stale: false,
      })

      yield* TestClock.adjust(2_000)
      const second = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'cli' }).pipe(withInvocation(bob))
      assert.strictEqual(second.watching, 2)
      const seen = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        seen.watchers.map(watcher => [watcher.participant, watcher.via, watcher.ageMillis]),
        [
          ['bob', 'cli', 0],
          ['alice', 'web', 2_000],
        ],
      )

      const renewed = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'tab-a' }).pipe(withInvocation(alice))
      assert.isFalse(renewed.joined, 'a renewal is not a join')
      assert.strictEqual(renewed.watchers.find(watcher => watcher.participant === 'alice')?.since, 10_000, 'a renewal keeps since')
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'tab-b' }).pipe(withInvocation(alice))
      const tabs = yield* kernel.invoke(presenceList, { thread: 't1' })
      assert.deepInclude(tabs, { watching: 2 })
      assert.lengthOf(tabs.watchers, 3)
      assert.deepStrictEqual(yield* kernel.invoke(presenceList, { thread: 't2' }).pipe(Effect.map(view => view.watching)), 0, 'threads are kept apart')

      assert.deepStrictEqual(yield* kernel.invoke(presenceLeave, { thread: 't1' }).pipe(withInvocation(bob)), { thread: 't1', left: true })
      assert.isFalse((yield* kernel.invoke(presenceLeave, { thread: 't1' }).pipe(withInvocation(bob))).left)
      assert.deepStrictEqual(
        (yield* kernel.invoke(presenceList, { thread: 't1' })).watchers.map(watcher => watcher.participant),
        ['alice', 'alice'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('renews in the same millisecond and just before expiry, then joins again at expiry', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin({ ttlMillis: 3_000 })])
      const heartbeat = kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(alice))

      assert.isTrue((yield* heartbeat).joined)
      assert.isFalse((yield* heartbeat).joined, 'a same-millisecond heartbeat is a renewal')

      yield* TestClock.adjust(2_999)
      const renewed = yield* heartbeat
      assert.isFalse(renewed.joined)
      assert.deepInclude(renewed.watchers[0], { since: 10_000, seenAt: 12_999 })

      yield* TestClock.adjust(3_000)
      const rejoined = yield* heartbeat
      assert.isTrue(rejoined.joined)
      assert.deepInclude(rejoined.watchers[0], { since: 15_999, seenAt: 15_999 })
    }).pipe(Effect.provide(database)),
  )

  it.effect('a lease turns stale after a missed heartbeat, disappears on read once expired, and the read deletes it', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0)
      const kernel = yield* makeKernelWithBus([makePresencePlugin({ ttlMillis: 3_000, staleAfterMillis: 1_500, heartbeatMillis: 1_000 })])
      yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(alice))
      yield* TestClock.adjust(2_000)
      yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(bob))
      const stale = yield* kernel.invoke(presenceList, { thread: 't1' })
      assert.deepStrictEqual(
        stale.watchers.map(watcher => [watcher.participant, watcher.stale]),
        [
          ['bob', false],
          ['alice', true],
        ],
      )
      yield* TestClock.adjust(1_000)
      const expired = yield* kernel.invoke(presenceList, { thread: 't1' })
      assert.deepStrictEqual(
        expired.watchers.map(watcher => watcher.participant),
        ['bob'],
      )
      assert.strictEqual(yield* leaseRows, 1, 'the read deleted the expired row')
      const rejoined = yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(alice))
      assert.isTrue(rejoined.joined)
      assert.strictEqual(rejoined.watchers.find(watcher => watcher.participant === 'alice')?.since, 3_000, 'a new lease starts a new since')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a heartbeat sweeps other threads at most once per sweep interval', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0)
      const kernel = yield* makeKernelWithBus([makePresencePlugin({ ttlMillis: 1_000, sweepEveryMillis: 5_000 })])
      yield* kernel.invoke(presenceWatch, { thread: 'abandoned' }).pipe(withInvocation(alice))
      yield* TestClock.adjust(2_000)
      yield* kernel.invoke(presenceWatch, { thread: 'busy' }).pipe(withInvocation(bob))
      assert.strictEqual(yield* leaseRows, 2, 'the first heartbeat swept at 0; the next sweep is not due before 5 000')
      yield* TestClock.adjust(3_000)
      yield* kernel.invoke(presenceWatch, { thread: 'busy' }).pipe(withInvocation(bob))
      assert.strictEqual(yield* leaseRows, 1, 'the due sweep removed the abandoned thread’s lease')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an active agent run is listed as an agent watcher with its run id, once even when the agent also heartbeats', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(5_000)
      const kernel = yield* makeKernelWithBus([oneActiveRun, makePresencePlugin()])
      const listed = yield* kernel.invoke(presenceList, { thread: 't1' })
      assert.deepStrictEqual(listed.watchers, [
        {
          participant: 'run:r1',
          kind: 'agent',
          via: 'agent',
          session: 'r1',
          name: 'agent turn',
          agent: null,
          runId: 'r1',
          focus: null,
          source: 'run',
          since: 1_000,
          seenAt: 4_000,
          ageMillis: 1_000,
          stale: false,
          activity: 'running',
          following: null,
          origin: null,
          presenting: false,
        },
      ])
      // Owner round 40 council: an agent in presence says what it is doing, so a person sees one waiting on them.
      const parked = yield* kernel.invoke(presenceList, { thread: 't-parked' })
      assert.deepStrictEqual(
        parked.watchers.map(watcher => [watcher.participant, watcher.activity]),
        [['run:r2', 'waiting-approval']],
      )
      const agent = agentCaller('agent:coder', { scope: { thread: 't1' }, correlationId: 'run-r1' })
      const announced = yield* kernel.invoke(presenceWatch, { runId: 'r1' }).pipe(withInvocation(agent))
      assert.deepStrictEqual(
        announced.watchers.map(watcher => [watcher.participant, watcher.kind, watcher.via, watcher.runId, watcher.source, watcher.name, watcher.agent]),
        [['agent:coder', 'agent', 'agent', 'r1', 'lease', 'coder', { id: 'coder', name: 'coder', glyph: '', tone: null }]],
        'an agent with no directory entry is named by its id, never "Agent"',
      )
      assert.strictEqual(yield* leaseRows, 1, 'listing the run wrote nothing; only the agent’s own heartbeat did')
      const without = yield* makeKernelWithBus([oneActiveRun, makePresencePlugin({ includeRuns: false })])
      assert.deepStrictEqual(
        (yield* without.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(alice))).watchers.map(watcher => watcher.source),
        ['lease'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent run is named by its agent: name, glyph and tone from its turn input and the agent directory (D47)', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(5_000)
      const kernel = yield* makeKernelWithBus([oneActiveRun, agentDirectory, makePresencePlugin()])
      const [run] = (yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(alice))).watchers
      assert.deepInclude(run, { participant: 'run:r1', kind: 'agent', name: 'Didi', agent: { id: 'didi', name: 'Didi', glyph: 'flask', tone: 2 } })
      const parked = yield* kernel.invoke(presenceList, { thread: 't-parked' }).pipe(withInvocation(alice))
      assert.deepInclude(
        parked.watchers[0],
        { name: 'nobody', agent: { id: 'nobody', name: 'nobody', glyph: '', tone: null } },
        'an agent the directory cannot answer keeps its id',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('costs nothing while nobody watches: boot, thread work and agents write no presence row or table', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, oneActiveRun, makePresencePlugin()])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Quiet' })
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'hello' }] })
      const sql = yield* SqlClient.SqlClient
      assert.isUndefined(yield* leaseRows, 'no presence table until someone heartbeats or reads')
      assert.lengthOf(yield* sql`SELECT id FROM _migrations WHERE plugin = 'presence'`, 0)
      yield* kernel.invoke(presenceList, { thread: thread.id })
      assert.strictEqual(yield* leaseRows, 0, 'a read creates the table but writes no row')
    }).pipe(Effect.provide(database)),
  )

  it.effect('rejects a call without a thread outside a thread, with a recovery hint', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const error = yield* Effect.flip(kernel.invoke(presenceList, {}))
      assert.strictEqual(error._tag, 'PresenceInputInvalid')
      assert.include(error._tag === 'PresenceInputInvalid' ? error.hint : '', 'notre presence list')
    }).pipe(Effect.provide(database)),
  )
})

/** Opens a `messages.watch` as `who` until the scope closes; resolves once the snapshot arrived, so it is registered. */
const watchThread = (kernel: KernelShape, thread: string, who: Invocation) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<unknown>()
    yield* kernel.stream(messagesWatch, { thread }).pipe(
      Stream.provideService(CurrentInvocation, who),
      Stream.runForEach(event => Queue.offer(events, event)),
      Effect.forkScoped,
    )
    yield* Queue.take(events)
  })

describe('presence.list folds the threads plugin’s live views', () => {
  it.live('merges open messages.watch subscribers by source, lists a subscriber that heartbeats once, and says attended or unattended', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, makePresencePlugin()])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Live' })
      const agent = agentCaller('claude', { correlationId: 'agent' })
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* watchThread(kernel, thread.id, agent)
          const agentsOnly = yield* kernel.invoke(presenceList, { thread: thread.id })
          assert.deepInclude(agentsOnly, { state: 'unattended', watching: 1 })
          assert.deepInclude(agentsOnly.watchers[0], { participant: 'claude', kind: 'agent', source: 'subscription' })

          yield* watchThread(kernel, thread.id, bob)
          yield* watchThread(kernel, thread.id, alice)
          yield* kernel.invoke(presenceWatch, { thread: thread.id, via: 'web' }).pipe(withInvocation(alice))
          const merged = yield* kernel.invoke(presenceList, { thread: thread.id })
          assert.strictEqual(merged.state, 'attended')
          assert.deepStrictEqual(
            merged.watchers.map(watcher => [watcher.participant, watcher.source]),
            [
              ['alice', 'lease'],
              ['claude', 'subscription'],
              ['bob', 'subscription'],
            ],
          )
          assert.strictEqual(merged.watching, 3)
        }),
      )
      const closed = yield* kernel.invoke(presenceList, { thread: thread.id })
      assert.deepStrictEqual(
        closed.watchers.map(watcher => watcher.source),
        ['lease'],
        'closed views leave; the heartbeat lease stays until it expires',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('asks for subscribers only when the threads plugin is loaded', () =>
    Effect.gen(function* () {
      let asked = 0
      const presenceGet = defineOperation({
        id: 'presence.get',
        kind: 'query',
        input: Schema.Struct({ thread: Schema.String }),
        output: Schema.Struct({ thread: Schema.String, state: Schema.String, watchers: Schema.Array(Schema.Json) }),
      })
      const counting = definePlugin({
        id: 'presence-get-counter',
        version: '1.0.0',
        operations: [presenceGet],
        setup: Effect.succeed([
          contribute(presenceGet).impl({
            name: 'counter',
            strength: 'default',
            run: input =>
              Effect.sync(() => {
                asked += 1
                return { thread: input.thread, state: 'unattended', watchers: [] }
              }),
          }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([counting, makePresencePlugin()])
      const view = yield* kernel.invoke(presenceList, { thread: 't1' })
      assert.strictEqual(view.state, 'unattended')
      assert.strictEqual(asked, 0, 'no threads.get registered: no subscriber query')
    }).pipe(Effect.provide(database)),
  )
})

describe('presence on private threads (members loaded)', () => {
  it.effect('someone who cannot read a private thread neither sees nor joins its presence; a reader does', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makePresencePlugin()])
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'member' }).pipe(withInvocation(root))
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: thread.id, focus: { panel: 'thread', anchor: 'msg-1' } }).pipe(withInvocation(alice))
      assert.strictEqual((yield* kernel.invoke(presenceList, { thread: thread.id }).pipe(withInvocation(bob))).watching, 1, 'shared: bob sees alice')

      yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(alice))
      const denied = yield* Effect.flip(kernel.invoke(presenceList, { thread: thread.id }).pipe(withInvocation(bob)))
      assert.strictEqual(denied._tag, 'PresenceDenied')
      assert.include(denied._tag === 'PresenceDenied' ? denied.hint : '', 'threads share')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(presenceWatch, { thread: thread.id }).pipe(withInvocation(bob))))._tag, 'PresenceDenied')
      assert.strictEqual(
        (yield* Effect.flip(Stream.runHead(kernel.stream(presenceChanged, { thread: thread.id }).pipe(Stream.provideService(CurrentInvocation, bob)))))._tag,
        'PresenceDenied',
      )
      const readers = yield* kernel.invoke(presenceList, { thread: thread.id }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        readers.watchers.map(watcher => watcher.participant),
        ['alice'],
        'bob’s refused heartbeat left no lease',
      )
    }).pipe(Effect.provide(database)),
  )
})

describe('a guest’s live watching chip (owner round 40)', () => {
  it.effect('a guest follows who watches its invited thread live, and is refused every other thread’s', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makePresencePlugin()])
      const guest = as('guest:inv_a:1')
      const invited = yield* kernel.invoke(threadsCreate, { title: 'Invited' }).pipe(withInvocation(root))
      const other = yield* kernel.invoke(threadsCreate, { title: 'Elsewhere' }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsShare, { thread: invited.id, with: 'guest:inv_a:*', rights: ['read'] }).pipe(withInvocation(root))
      yield* kernel.invoke(presenceWatch, { thread: invited.id }).pipe(withInvocation(root))
      const first = yield* Stream.runHead(kernel.stream(presenceChanged, { thread: invited.id }).pipe(Stream.provideService(CurrentInvocation, guest)))
      assert.deepStrictEqual(
        Option.map(first, view => view.watchers.map(watcher => watcher.participant)),
        Option.some(['root']),
      )
      assert.strictEqual(
        (yield* Effect.flip(Stream.runHead(kernel.stream(presenceChanged, { thread: other.id }).pipe(Stream.provideService(CurrentInvocation, guest)))))._tag,
        'PresenceDenied',
      )
    }).pipe(Effect.provide(database)),
  )
})

describe('presence.changed', () => {
  it.effect('sends the view first, then a new view on join and leave, and nothing on a renewal', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const views = yield* Queue.unbounded<number>()
      yield* kernel.stream(presenceChanged, { thread: 't1' }).pipe(
        Stream.runForEach(view => Queue.offer(views, view.watching)),
        Effect.forkScoped,
      )
      assert.strictEqual(yield* Queue.take(views), 0)
      yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(alice))
      assert.strictEqual(yield* Queue.take(views), 1)
      const renewal = yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(alice))
      assert.isFalse(renewal.joined)
      yield* kernel.invoke(presenceWatch, { thread: 't2' }).pipe(withInvocation(bob))
      yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(bob))
      assert.strictEqual(yield* Queue.take(views), 2, 'the renewal and the other thread sent nothing before bob joined')
      yield* kernel.invoke(presenceLeave, { thread: 't1' }).pipe(withInvocation(alice))
      assert.strictEqual(yield* Queue.take(views), 1)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('sends a new view when a run in the thread starts or ends, and nothing for a run elsewhere', () =>
    Effect.gen(function* () {
      // A runs plugin whose runs start and end as the test says: `runs.list` reads the live set, `runs.watch` journals each
      // lifecycle step and `runs.get` names a run's thread, the three reads presence makes of the real one.
      const live = new Map<string, string>()
      const steps = yield* Queue.unbounded<{ readonly runId: string; readonly state: string }>()
      const runsWatch = defineOperation({
        id: 'runs.watch',
        kind: 'subscription',
        input: Schema.Struct({ fromNow: Schema.optionalKey(Schema.Boolean) }),
        output: Schema.Struct({
          cursor: Schema.Number,
          runId: Schema.String,
          at: Schema.Number,
          event: Schema.Struct({ _tag: Schema.Literal('Lifecycle'), state: Schema.String }),
        }),
      })
      const runsGet = defineOperation({
        id: 'runs.get',
        kind: 'query',
        input: Schema.Struct({ runId: Schema.String }),
        output: Schema.Struct({ runId: Schema.String, threadId: Schema.NullOr(Schema.String) }),
      })
      const runs = definePlugin({
        id: 'runs-fixture',
        version: '1.0.0',
        operations: [runsList, runsWatch, runsGet],
        setup: Effect.succeed([
          contribute(runsList).impl({
            name: 'fixture',
            strength: 'default',
            run: input =>
              Effect.sync(() =>
                [...live].flatMap(([runId, threadId]) =>
                  threadId === input.threadId ? [{ runId, kind: 'agent.turn', threadId, state: 'running', createdAt: 1_000, updatedAt: 4_000 }] : [],
                ),
              ),
          }),
          contribute(runsGet).impl({
            name: 'fixture',
            strength: 'default',
            run: input => Effect.succeed({ runId: input.runId, threadId: input.runId.startsWith('elsewhere') ? 't2' : 't1' }),
          }),
          contribute(runsWatch).impl({
            name: 'fixture',
            strength: 'default',
            run: () =>
              Stream.fromQueue(steps).pipe(
                Stream.map((step, cursor) => ({ cursor, runId: step.runId, at: 0, event: { _tag: 'Lifecycle' as const, state: step.state } })),
              ),
          }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([runs, makePresencePlugin()])
      const views = yield* Queue.unbounded<ReadonlyArray<string>>()
      yield* kernel.stream(presenceChanged, { thread: 't1' }).pipe(
        Stream.runForEach(view =>
          Queue.offer(
            views,
            view.watchers.map(watcher => watcher.participant),
          ),
        ),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(views), [])

      const step = (runId: string, state: string, threadId: string) =>
        Effect.andThen(
          Effect.sync(() => (state === 'running' ? live.set(runId, threadId) : live.delete(runId))),
          Queue.offer(steps, { runId, state }),
        )
      yield* step('r1', 'running', 't1')
      assert.deepStrictEqual(yield* Queue.take(views), ['run:r1'], 'the turn starting is a watcher arriving')
      yield* step('elsewhere-1', 'running', 't2')
      yield* step('r1', 'completed', 't1')
      assert.deepStrictEqual(yield* Queue.take(views), [], 'the turn ending leaves at once, and a run in another thread sent nothing')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('watching chip (Effect UI island in the thread header, drawn in watching.effect.test.ts)', () => {
  it.live('is contributed to thread.header.actions as an Effect UI island', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([exposureBase, uiHostPlugin(), makePresencePlugin()])
      const entries = yield* kernel.invoke(uiContributions, {})
      assert.deepNestedInclude(
        entries.find(entry => entry.id === 'presence.watching'),
        { plugin: 'presence', slot: 'thread.header.actions', 'source._tag': 'Island', 'source.module': '@notrecode/presence/ui/watching' },
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it('keeps every input JSON-Schema encodable, so agents and MCP get the operations as tools', () => {
    for (const operation of [presenceWatch, presenceList, presenceLeave]) {
      const document = Schema.toJsonSchemaDocument(operation.input)
      assert.isTrue(Schema.is(Schema.Record(Schema.String, Schema.Json))(document.schema), operation.id)
    }
  })
})

describe('presence names', () => {
  const guest: Invocation = { participant: { id: 'guest:inv_abc:1', kind: 'human' }, scope: {}, correlationId: 'corr-guest' }

  it.effect('names a nameless watcher from its profile, and keeps the raw id without the participants plugin', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makeParticipantsPlugin(), makePresencePlugin()])
      // An invitation names its guest: the row the Invite sheet wrote, which is not a name the transport carries.
      yield* kernel.invoke(participantsSetFor, { participant: 'guest:inv_abc:1', name: 'Bea' }).pipe(withInvocation(root))
      const beat = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web' }).pipe(withInvocation(guest))
      assert.strictEqual(beat.watchers[0]?.name, 'Bea', 'the chip and every caret label read the invited name')

      // A lease that carries its own name keeps it, and a server without participants still lists the raw id.
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'cli', name: 'Alice' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        (yield* kernel.invoke(presenceList, { thread: 't1' })).watchers.map(watcher => [watcher.participant, watcher.name]),
        [
          ['alice', 'Alice'],
          ['guest:inv_abc:1', 'Bea'],
        ],
      )
      const bare = yield* makeKernelWithBus([makePresencePlugin()])
      const alone = yield* bare.invoke(presenceWatch, { thread: 't2', via: 'cli' }).pipe(withInvocation(bob))
      assert.isNull(alone.watchers[0]?.name ?? null, 'a server without participants keeps the raw id')
    }).pipe(Effect.provide(database)),
  )
})

describe('presence focus: where each watcher is (M1)', () => {
  it.effect('a heartbeat publishes the panel and anchor, and a focus change alone is announced', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const views = yield* Queue.unbounded<{ readonly watching: number; readonly focus: unknown }>()
      yield* kernel.stream(presenceChanged, { thread: 't1' }).pipe(
        Stream.runForEach(view =>
          Queue.offer(views, { watching: view.watching, focus: view.watchers.find(watcher => watcher.participant === 'alice')?.focus ?? null }),
        ),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(views), { watching: 0, focus: null })
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', focus: { panel: 'thread', anchor: 'msg-12' } }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* Queue.take(views), { watching: 1, focus: { panel: 'thread', anchor: 'msg-12' } })
      const seen = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(bob))
      assert.deepStrictEqual(seen.watchers[0]?.focus, { panel: 'thread', anchor: 'msg-12' }, 'a reader sees where the watcher is')

      // A renewal that moves the focus is a change; the same focus again is not.
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', focus: { panel: 'thread', anchor: 'msg-40' } }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* Queue.take(views), { watching: 1, focus: { panel: 'thread', anchor: 'msg-40' } })
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', focus: { panel: 'thread', anchor: 'msg-40' } }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(bob))
      assert.deepStrictEqual(yield* Queue.take(views), { watching: 2, focus: { panel: 'thread', anchor: 'msg-40' } }, 'the identical focus sent nothing')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('hiding where you are keeps you listed and drops the focus of every session; visibility reads it back', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const focus = { panel: 'thread', anchor: 'msg-7' }
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'tab-a', focus }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'tab-b', focus }).pipe(withInvocation(alice))
      assert.isTrue((yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(bob))).where, 'sharing is the default')

      const hidden = yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(alice))
      assert.deepStrictEqual(hidden, { where: false, agents: 'grouped', status: 'hide-where', showIdle: true })
      assert.deepStrictEqual(yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(alice)), {
        where: false,
        agents: 'grouped',
        status: 'hide-where',
        showIdle: true,
      })
      const seen = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(bob))
      assert.deepStrictEqual(
        seen.watchers.filter(watcher => watcher.participant === 'alice').map(watcher => watcher.focus),
        [null, null],
        'every session of alice hides where, and no other participant is affected',
      )
      assert.strictEqual(seen.watching, 1, 'alice is still listed: hiding is about where, not who')
      assert.strictEqual(seen.state, 'attended', 'the inbox’s attended logic keeps working')

      yield* kernel.invoke(presenceSetVisibility, { where: true }).pipe(withInvocation(alice))
      const shown = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(bob))
      assert.deepStrictEqual(
        shown.watchers.filter(watcher => watcher.participant === 'alice').map(watcher => watcher.focus),
        [focus, focus],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('a database whose leases table predates focus gains it, and its live leases survive', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const sql = yield* SqlClient.SqlClient
      // The table as the first presence release created it, with a lease in it.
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
        ],
      })
      yield* sql`INSERT INTO presence_leases VALUES ('t1', 'bob', 'default', 'human', 'cli', NULL, NULL, 9000, 9000, 99000)`
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const seen = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', focus: { panel: 'thread', anchor: 'msg-3' } }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        seen.watchers.map(watcher => [watcher.participant, watcher.focus]),
        [
          ['alice', { panel: 'thread', anchor: 'msg-3' }],
          ['bob', null],
        ],
      )
      yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(alice))
    }).pipe(Effect.provide(database)),
  )
})

describe('who follows whom (owner round 40 council: "tell people Bea is following you")', () => {
  it.effect('a heartbeat says who its tab follows; every watcher of the thread sees it, and a change announces itself', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'a' }).pipe(withInvocation(alice))
      const views = yield* Queue.unbounded<ReadonlyArray<readonly [string, string | null]>>()
      yield* kernel.stream(presenceChanged, { thread: 't1' }).pipe(
        Stream.provideService(CurrentInvocation, alice),
        Stream.runForEach(view =>
          Queue.offer(
            views,
            view.watchers.map(watcher => [watcher.participant, watcher.following] as const),
          ),
        ),
        Effect.forkScoped,
      )
      yield* Queue.take(views)
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'b', following: null }).pipe(withInvocation(bob))
      yield* Queue.take(views)
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'b', following: 'alice' }).pipe(withInvocation(bob))
      const followed = yield* Queue.take(views)
      assert.deepInclude(followed, ['bob', 'alice'], 'bob follows alice, and alice hears it without waiting for a beat')
      // An omitted `following` keeps it; null clears it.
      const kept = yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'b' }).pipe(withInvocation(bob))
      assert.strictEqual(kept.watchers.find(watcher => watcher.participant === 'bob')?.following, 'alice')
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'b', following: null }).pipe(withInvocation(bob))
      assert.deepInclude(yield* Queue.take(views), ['bob', null])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('an agent says which machine and whose installation it runs on (owner round 41)', () => {
  it.effect('a run’s agent carries the machine that runs it and the person whose installation it works for', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(5_000)
      const kernel = yield* makeKernelWithBus([oneRunWithRecord, makeParticipantsPlugin(), makePresencePlugin()])
      const machine = (yield* (yield* Host).hostname) ?? null
      // The person is named by their profile, never printed as the id the run recorded.
      yield* kernel.invoke(participantsSetFor, { participant: 'mine', name: 'Mine' }).pipe(withInvocation(root))
      const seen = yield* kernel.invoke(presenceList, { thread: 't-origin' }).pipe(withInvocation(bob))
      assert.deepStrictEqual(
        seen.watchers.map(watcher => [watcher.participant, watcher.origin]),
        [['run:r1', { machine, owner: 'Mine' }]],
        'an agent names its machine and the person it works for',
      )
      // The person whose own installation and machine run it reads “you”, not their own name.
      const own = yield* kernel.invoke(presenceList, { thread: 't-origin' }).pipe(withInvocation(self))
      assert.deepStrictEqual(own.watchers[0]?.origin, { machine, owner: 'you' })
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent’s own heartbeat records the machine it beats on and the person it acts for; a person’s lease carries none', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makeParticipantsPlugin(), makePresencePlugin()])
      const machine = (yield* (yield* Host).hostname) ?? null
      yield* kernel.invoke(participantsSetFor, { participant: 'mine', name: 'Mine' }).pipe(withInvocation(root))
      const coder = agentCaller('agent:notrecode', { scope: { thread: 't-origin' }, onBehalfOf: { id: 'mine', kind: 'human' } })
      yield* kernel.invoke(presenceWatch, { thread: 't-origin', via: 'agent', session: 's', runId: 'r9' }).pipe(withInvocation(coder))
      const seen = yield* kernel.invoke(presenceList, { thread: 't-origin' }).pipe(withInvocation(bob))
      assert.deepStrictEqual(
        seen.watchers.map(watcher => [watcher.participant, watcher.origin]),
        [['agent:notrecode', { machine, owner: 'Mine' }]],
      )
      const own = yield* kernel.invoke(presenceList, { thread: 't-origin' }).pipe(withInvocation(self))
      assert.deepStrictEqual(own.watchers[0]?.origin, { machine, owner: 'you' })
      // An origin is what an agent says about where it runs: a person watching is named by their own lease.
      yield* kernel.invoke(presenceWatch, { thread: 't-origin', via: 'web' }).pipe(withInvocation(bob))
      const both = yield* kernel.invoke(presenceList, { thread: 't-origin' }).pipe(withInvocation(alice))
      assert.isNull(both.watchers.find(watcher => watcher.participant === 'bob')?.origin ?? null)
    }).pipe(Effect.provide(database)),
  )
})

describe('presence.whereabouts: where a followed participant is (M2)', () => {
  it.effect('yields the thread and focus each move lands on, the latest move winning across threads', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const seen = yield* Queue.unbounded<{ readonly thread: string | null; readonly anchor: string | null }>()
      yield* kernel.stream(presenceWhereabouts, { participant: 'alice' }).pipe(
        Stream.provideService(CurrentInvocation, bob),
        Stream.runForEach(where => Queue.offer(seen, { thread: where.thread, anchor: where.focus?.anchor ?? null })),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(seen), { thread: null, anchor: null }, 'nowhere before alice opens a thread')
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'tab-a', focus: { panel: 'thread', anchor: 'msg-1' } }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* Queue.take(seen), { thread: 't1', anchor: 'msg-1' })
      yield* TestClock.adjust(1_000)
      yield* kernel.invoke(presenceWatch, { thread: 't2', session: 'tab-b', focus: { panel: 'thread', anchor: 'msg-5' } }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* Queue.take(seen), { thread: 't2', anchor: 'msg-5' })
      yield* TestClock.adjust(1_000)
      // A plain renewal of t1 moves nothing; moving inside t1 does.
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'tab-a' }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'tab-a', focus: { panel: 'thread', anchor: 'msg-2' } }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* Queue.take(seen), { thread: 't1', anchor: 'msg-2' })

      yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'tab-a', focus: { panel: 'thread', anchor: 'msg-3' } }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* Queue.take(seen), { thread: null, anchor: null }, 'hiding where makes alice unfollowable, not just anchorless')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('skips a thread the follower cannot read: it is never named', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makePresencePlugin()])
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'member' }).pipe(withInvocation(root))
      const open = yield* kernel.invoke(threadsCreate, { title: 'Open' }).pipe(withInvocation(alice))
      const secret = yield* kernel.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: open.id, session: 'a', focus: { panel: 'thread', anchor: 'msg-1' } }).pipe(withInvocation(alice))
      yield* TestClock.adjust(1_000)
      yield* kernel.invoke(presenceWatch, { thread: secret.id, session: 'b', focus: { panel: 'thread', anchor: 'msg-9' } }).pipe(withInvocation(alice))
      const where = yield* Stream.runHead(kernel.stream(presenceWhereabouts, { participant: 'alice' }).pipe(Stream.provideService(CurrentInvocation, bob)))
      assert.deepInclude(Option.getOrThrow(where), { thread: open.id, focus: { panel: 'thread', anchor: 'msg-1' } }, 'the secret move is skipped')
      const own = yield* Stream.runHead(kernel.stream(presenceWhereabouts, { participant: 'alice' }).pipe(Stream.provideService(CurrentInvocation, alice)))
      assert.deepInclude(Option.getOrThrow(own), { thread: secret.id }, 'a reader of the secret thread sees the latest move')
    }).pipe(Effect.provide(database)),
  )

  // Owner round 40 council: "follow an agent — watch its live work" (Zed). Its tool calls are where it is.
  it.effect('following an agent run yields each tool call it makes, as a tool focus in its thread', () =>
    Effect.gen(function* () {
      const calls = yield* Queue.unbounded<string>()
      const agentEvents = defineOperation({
        id: 'agent.events',
        kind: 'subscription',
        input: Schema.Struct({ runId: Schema.optionalKey(Schema.String), threadId: Schema.optionalKey(Schema.String) }),
        output: Schema.Json,
      })
      const agentFixture = definePlugin({
        id: 'agent-events-fixture',
        version: '1.0.0',
        operations: [agentEvents],
        setup: Effect.succeed([
          contribute(agentEvents).impl({
            name: 'fixture',
            strength: 'default',
            run: input =>
              Stream.fromQueue(calls).pipe(
                Stream.filter(() => input.runId === 'r1'),
                Stream.map(callId => ({
                  _tag: 'Delivery',
                  cursor: 1,
                  event: { _tag: 'ToolCalled', runId: 'r1', threadId: 't1', step: 1, callId, operationId: 'fs.write', input: {} },
                })),
              ),
          }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([oneActiveRun, agentFixture, makePresencePlugin()])
      const seen = yield* Queue.unbounded<{ readonly thread: string | null; readonly panel: string | null; readonly anchor: string | null }>()
      yield* kernel.stream(presenceWhereabouts, { participant: 'run:r1' }).pipe(
        Stream.provideService(CurrentInvocation, bob),
        Stream.runForEach(where => Queue.offer(seen, { thread: where.thread, panel: where.focus?.panel ?? null, anchor: where.focus?.anchor ?? null })),
        Effect.forkScoped,
      )
      yield* Queue.take(seen)
      yield* Queue.offer(calls, 'call-1')
      assert.deepStrictEqual(yield* Queue.take(seen), { thread: 't1', panel: 'tool', anchor: 'call-1' })
      yield* Queue.offer(calls, 'call-2')
      assert.deepStrictEqual(yield* Queue.take(seen), { thread: 't1', panel: 'tool', anchor: 'call-2' }, 'the next call moves the follower on')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
