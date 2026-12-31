import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { local } from '@notrecode/runtime'
import { BacklogFailure, backlogList, backlogStart, type Item, type StartResult, TrackerFailure } from '@notrecode/backlog/contracts'
import { hostMetrics, type HostMetrics } from '@notrecode/host-monitor/contracts'
import { runsList, type RunSummary } from '@notrecode/runs/contracts'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { workstreamAsksGet, WorkstreamFailure, workstreamThread } from '@notrecode/workstream/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Schema, type Scope } from 'effect'
import { delegationFill } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

/** Handed to the runtime below: the first with settings of its own, `workstream` as a stand-in some cases leave out. */
const ownPlugins = new Set(['delegation', 'workstream'])

interface FillRun {
  readonly queued?: boolean
  readonly threadId: string
  readonly parked?: 'wait' | 'approval'
}

/** One ask the workstream holds: its state, who owes it, and the threads that work on it. */
interface FillAsk {
  readonly state: 'open' | 'answered' | 'decided' | 'built' | 'landed' | 'closed-by-owner' | 'declined'
  readonly owner: 'agent' | 'person' | 'stakeholder' | null
  readonly threads: ReadonlyArray<string>
}

interface FillState {
  readonly queued?: boolean
  readonly runs: Array<FillRun>
  /**
   * What `config.resolve` answers: `runs.minRunningTurns`, `runs.maxRunningTurns`, and the `runs.pool` object a decision
   * reads its guards from. A test replaces it to move the band under a pass already running, publishing no change.
   */
  settings?: Readonly<Record<string, Schema.Json | null>>
  load: number | null
  /** Free space on the home volume, as `machine.metrics` reports it; left out, no disk is read. */
  readonly diskFreeBytes?: number
  /** An item whose start fails with a fault that hit everything, rather than the item's own error. */
  failSharedOn?: string | undefined
  ready: Array<{
    readonly id: string
    readonly tag?: string
    readonly createdBy?: { readonly id: string; readonly kind: string }
    /** A thread the item links (`links`, type `thread`): what its ask is read through. */
    readonly thread?: string
  }>
  readonly starts: Array<string>
  failOn?: string | undefined
  /** Called with an item's id as its start commits, so a test can move the band under a pass that is already running. */
  onStart?: (id: string) => void
  /** The asks the workstream holds, by id. */
  readonly asks?: Readonly<Record<string, FillAsk>>
  /** `off` leaves the workstream operations out, as an installation without that plugin; `fail` makes their reads break. */
  readonly workstream?: 'off' | 'fail'
}

const readyIds = ['aaaa', 'aaab', 'aaac', 'aaad', 'aaae', 'aaaf', 'aaag', 'aaah', 'aaaj', 'aaak'] as const

const activeRuns = (count: number): Array<FillRun> => Array.from({ length: count }, (_, index) => ({ threadId: `thread-${index}` }))

const itemOf = (id: string, tag?: string, createdBy: Item['createdBy'] = { id: 'local', kind: 'human' }, thread?: string): Item => ({
  id,
  title: `Item ${id}`,
  body: '',
  status: 'todo',
  priority: 'none',
  tags: tag === undefined ? [] : [tag],
  assignee: null,
  parent: null,
  project: null,
  attention: 'none',
  attentionNote: null,
  links: thread === undefined ? [] : [{ type: 'thread', target: thread, relation: 'attempt', at: 0 }],
  claim: null,
  external: null,
  budgetMicros: null,
  estimate: null,
  dueOn: null,
  rank: 0,
  revision: 1,
  createdBy,
  createdAt: 1,
  updatedAt: 1,
})

const runOf = (entry: FillRun, index: number): RunSummary => ({
  runId: `run-${index}`,
  kind: 'agent.turn',
  threadId: entry.threadId,
  state: entry.queued ? 'queued' : 'running',
  reason: null,
  pendingApproval: entry.parked === 'approval' ? { key: 'approval', reason: 'waits for a person' } : null,
  pendingWait: entry.parked === 'wait' ? { key: 'wait', kind: 'event', until: null, event: null } : null,
  createdAt: 0,
  updatedAt: 0,
})

/** One ask as `workstream.asks.get` answers it: the fields the pool reads, and the empties the file's line leaves. */
const askView = (id: string, ask: FillAsk): Schema.Schema.Type<typeof workstreamAsksGet.output> => ({
  kind: 'ask',
  id,
  text: `the person asked for ${id}`,
  title: `ask ${id}`,
  subject: null,
  state: ask.state,
  seen: '#1',
  answer: null,
  revs: [],
  owner: ask.owner,
  dupe: null,
  reason: null,
  questions: [],
  claimed: false,
  path: 'plans/work/asks.md',
  line: 1,
  canonical: null,
  answerMessage: null,
  commits: [],
  threads: [...ask.threads],
})

const fixture = (state: FillState) =>
  definePlugin({
    id: 'fixture-fill',
    version: '1.0.0',
    operations: [backlogList, backlogStart, ...(state.workstream === 'off' ? [] : [workstreamThread, workstreamAsksGet])],
    setup: Effect.succeed([
      contribute(runsList).impl({
        name: 'fixture-fill',
        strength: 'force',
        run: () => Effect.sync(() => state.runs.map(runOf)).pipe(Effect.flatMap(rows => Effect.yieldNow.pipe(Effect.as(rows)))),
      }),
      contribute(configResolve).impl({
        name: 'fixture-fill',
        strength: 'force',
        run: input => {
          // The loop that decides on its own has its own file (pool-events.test.ts): here every pass is one this test asked
          // for, so `runs.pool.every` stays 0 unless a test sets it.
          const value = state.settings?.[input.key] ?? (input.key === 'runs.pool' ? { every: 0 } : null)

          return Effect.succeed({
            key: input.key,
            value,
            source: value === null ? ('default' as const) : ('installation' as const),
            apply: 'live' as const,
            threadScoped: false,
          })
        },
      }),
      contribute(hostMetrics).impl({
        name: 'fixture-fill',
        strength: 'force',
        run: () =>
          Effect.succeed<HostMetrics>({
            host: { name: 'test-host', platform: 'test', cores: 8 },
            at: 0,
            cpuPercent: 0,
            load: state.load === null ? null : { one: state.load, five: state.load, fifteen: state.load },
            memory: null,
            disk: state.diskFreeBytes === undefined ? null : { path: '/home', totalBytes: 500_000_000_000, availableBytes: state.diskFreeBytes },
            network: null,
            history: [],
            notrecode: [],
            threads: [],
            unavailable: [],
          }),
      }),
      contribute(backlogList).impl({
        name: 'fixture-fill',
        strength: 'force',
        run: input =>
          Effect.succeed({
            columns: [],
            // A started item is claimed, so it is no longer ready: the next fill offers the one after it.
            items: state.ready
              .filter(entry => (input.tag === undefined || entry.tag === input.tag) && !state.starts.includes(entry.id))
              .map(entry => itemOf(entry.id, entry.tag, entry.createdBy, entry.thread)),
          }),
      }),
      contribute(backlogStart).impl({
        name: 'fixture-fill',
        strength: 'force',
        run: input => {
          // A fault that hit everything: the tracker behind the board does not answer, which is no item's own refusal.
          if (state.failSharedOn === input.id)
            return Effect.fail(new TrackerFailure({ source: 'github', message: 'the tracker could not be reached', hint: 'Retry once the tracker answers.' }))
          if (state.failOn === input.id) return Effect.fail(new BacklogFailure({ message: 'the item cannot start', hint: 'Fix the item, then retry.' }))
          state.onStart?.(input.id)
          state.starts.push(input.id)
          state.runs.push({ queued: state.queued ?? false, threadId: `thread-${input.id}` })
          return Effect.succeed({
            item: itemOf(input.id),
            threadId: `thread-${input.id}`,
            runId: `run-${input.id}`,
            workspace: null,
            reviewMode: 'off',
          } satisfies StartResult)
        },
      }),
      // The workstream's two reads: the ask nodes a thread works on, and each ask's own state and owner.
      ...(state.workstream === 'off' ? [] : workstreamStub(state)),
    ]),
  })

/** The workstream's two reads as a plugin contributes them; `fail` answers their failures instead. */
const workstreamStub = (state: FillState) => [
  contribute(workstreamThread).impl({
    name: 'fixture-fill',
    strength: 'force',
    run: ({ threadId }) =>
      state.workstream === 'fail'
        ? Effect.fail(new WorkstreamFailure({ message: 'the work files could not be read', hint: 'Retry once the files are back.' }))
        : Effect.succeed({
            threadId: threadId ?? '',
            nodes: Object.entries(state.asks ?? {})
              .filter(([, ask]) => ask.threads.includes(threadId ?? ''))
              .map(([id]) => ({ id, kind: 'ask' as const, title: `ask ${id}`, path: 'plans/work/asks.md', linkedAt: 0 })),
          }),
  }),
  contribute(workstreamAsksGet).impl({
    name: 'fixture-fill',
    strength: 'force',
    run: ({ id }) => {
      const ask = state.asks?.[id]
      return state.workstream === 'fail' || ask === undefined
        ? Effect.fail(new WorkstreamFailure({ message: `the ask ^${id} could not be read`, hint: 'Retry once the files are back.' }))
        : Effect.succeed(askView(id, ask))
    },
  }),
]

const fillInput = (overrides: Partial<typeof delegationFill.input.Type> = {}): typeof delegationFill.input.Type => ({
  target: 12,
  loadBelow: 14,
  max: 6,
  agent: 'executor',
  ...overrides,
})

const session = (state: FillState, use: Effect.Effect<void, unknown, Kernel | Scope.Scope>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fill-' })
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: distribution => distribution.filter(entry => !ownPlugins.has(entry.id)),
      plugins: [delegationPlugin(), fixture(state)],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
    return yield* use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 30_000)

describe('delegation.fill', () => {
  live('starts the gap to the target, counting only running turns that are not parked or excluded', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: [
          ...activeRuns(8),
          { threadId: 'orchestrator' },
          { threadId: 'waiting-on-event', parked: 'wait' },
          { threadId: 'waiting-on-approval', parked: 'approval' },
        ],
        load: 1.5,
        ready: readyIds.map(id => ({ id })),
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, fillInput({ exclude: ['orchestrator'] }))
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill' })))

          assert.deepStrictEqual(answer, {
            active: 8,
            load: 1.5,
            ready: 10,
            started: readyIds.slice(0, 4).map(id => ({ itemId: id, threadId: `thread-${id}` })),
            refused: 'none',
            words: 'Starting 4 of 10 ready tasks (8 working, minimum 12).',
            failed: [],
          })
        }),
      )
    }),
  )

  live('two concurrent fills start four items in total, never eight', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const call = () => kernel.invoke(delegationFill, fillInput()).pipe(withInvocation(agent('executor', { correlationId: 'test-fill-concurrent' })))
          const answers = yield* Effect.all([call(), call()], { concurrency: 2 })
          const started = answers.flatMap(answer => answer.started)

          assert.strictEqual(started.length, 4)
          assert.strictEqual(new Set(started.map(entry => entry.itemId)).size, 4)
          assert.deepStrictEqual(state.starts, readyIds.slice(0, 4))
          assert.deepStrictEqual(answers.map(answer => answer.refused).toSorted(), ['atMinimum', 'none'])
        }),
      )
    }),
  )

  live('starts only items made on this board, never an imported or tracker-synced one', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        ready: [
          { id: 'aaaa', createdBy: { id: 'agent-1', kind: 'agent' } },
          { id: 'aaab', tag: 'dshfiles', createdBy: { id: 'dshfiles', kind: 'service' } },
        ],
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel.invoke(delegationFill, fillInput()).pipe(withInvocation(agent('executor', { correlationId: 'test-fill-own' })))

          assert.deepStrictEqual(answer.started, [{ itemId: 'aaaa', threadId: 'thread-aaaa' }])
          assert.strictEqual(answer.ready, 1)
          assert.deepStrictEqual(state.starts, ['aaaa'])
        }),
      )
    }),
  )

  live('with no target and no minimum, nothing starts and the answer says off', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-off' })))

          assert.deepStrictEqual(answer.started, [])
          assert.strictEqual(answer.refused, 'off', 'the minimum is 0: nothing starts on its own')
          assert.deepStrictEqual(state.starts, [])
        }),
      )
    }),
  )

  live('the minimum starts the gap, only what a person asked for, and says so', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        settings: { 'runs.minRunningTurns': 10 },
        ready: [
          ...readyIds.slice(0, 1).map(id => ({ id })),
          { id: 'aaab', createdBy: { id: 'agent-1', kind: 'agent' } },
          { id: 'aaac', tag: 'dshfiles', createdBy: { id: 'dshfiles', kind: 'service' } },
        ],
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-minimum' })))

          // Two of the ten places are free, and only the person's item may start on its own: the agent's own item and the
          // tracker-synced one wait for a start by hand.
          assert.deepStrictEqual(answer.started, [{ itemId: 'aaaa', threadId: 'thread-aaaa' }])
          assert.deepStrictEqual(state.starts, ['aaaa'])
          assert.strictEqual(answer.refused, 'none')
          assert.strictEqual(answer.active, 8)
        }),
      )
    }),
  )

  live('a restart starts only the deficit, and a stopped start hands its place back', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        settings: { 'runs.minRunningTurns': 10 },
        ready: readyIds.map(id => ({ id })),
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const call = (correlationId: string) =>
            kernel.invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' }).pipe(withInvocation(agent('executor', { correlationId })))
          const first = yield* call('test-fill-before-restart')
          assert.deepStrictEqual(
            first.started,
            readyIds.slice(0, 2).map(id => ({ itemId: id, threadId: `thread-${id}` })),
          )

          // A restart reads the journal again: the two turns it started are working, so the band has no gap left.
          const again = yield* call('test-fill-after-restart')
          assert.deepStrictEqual(again.started, [])
          assert.strictEqual(again.refused, 'atMinimum')
          assert.strictEqual(again.active, 10)
          assert.strictEqual(state.starts.length, 2, 'no item starts twice, whatever the process did in between')

          // A start that is stopped gives its place back, and the next fill takes it: an ordinary turn, so `runs.stop` is
          // the whole of what a stop is.
          state.runs.splice(
            state.runs.findIndex(entry => entry.threadId === 'thread-aaaa'),
            1,
          )
          const after = yield* call('test-fill-after-stop')
          assert.deepStrictEqual(
            after.started,
            readyIds.slice(2, 3).map(id => ({ itemId: id, threadId: `thread-${id}` })),
          )
        }),
      )
    }),
  )

  live('a failed backlog.start is reported in failed and the rest still start', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        failOn: 'aaaa',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, fillInput({ max: 2 }))
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-failed' })))

          assert.deepStrictEqual(answer.started, [{ itemId: 'aaab', threadId: 'thread-aaab' }])
          assert.deepStrictEqual(
            answer.failed.map(entry => entry.itemId),
            ['aaaa'],
          )
          assert.include(answer.failed[0]?.message, 'the item cannot start')
          assert.deepStrictEqual(state.starts, ['aaab'])
        }),
      )
    }),
  )

  live('the minimum starts an agent’s item behind an open ask, and leaves one whose ask has closed', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(1),
        load: 1,
        settings: { 'runs.minRunningTurns': 3 },
        asks: {
          napenr21: { state: 'open', owner: 'person', threads: ['thread-open'] },
          nkxsd221: { state: 'decided', owner: 'person', threads: ['thread-closed'] },
        },
        ready: [
          { id: 'aaaa', createdBy: { id: 'agent-1', kind: 'agent' }, thread: 'thread-open' },
          { id: 'aaab', createdBy: { id: 'agent-1', kind: 'agent' }, thread: 'thread-closed' },
          { id: 'aaac', createdBy: { id: 'agent-1', kind: 'agent' }, thread: 'thread-unlinked' },
          { id: 'aaad' },
        ],
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-ask' })))

          // Two places are free: a person's own item and the one an open ask stands behind start; the item whose ask
          // decided to be built, and the one no ask stands behind, wait for a start by hand.
          assert.deepStrictEqual(answer.started, [
            { itemId: 'aaaa', threadId: 'thread-aaaa' },
            { itemId: 'aaad', threadId: 'thread-aaad' },
          ])
          assert.strictEqual(answer.refused, 'none')
          assert.include(answer.words, 'requested task')
        }),
      )
    }),
  )

  live('an ask an agent’s own text brought makes no item a person’s, and the answer names what waits', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(1),
        load: 1,
        settings: { 'runs.minRunningTurns': 3 },
        asks: { nagnt321: { state: 'open', owner: 'agent', threads: ['thread-agents'] } },
        ready: [{ id: 'aaab', createdBy: { id: 'agent-1', kind: 'agent' }, thread: 'thread-agents' }],
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-agent-ask' })))

          assert.deepStrictEqual(answer.started, [])
          assert.strictEqual(answer.refused, 'blocked')
          assert.include(answer.words, 'manual start')
          assert.deepStrictEqual(state.starts, [])
        }),
      )
    }),
  )

  live('with the workstream plugin off, only a person’s own item starts, and the answer says why', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(1),
        load: 1,
        settings: { 'runs.minRunningTurns': 3 },
        workstream: 'off',
        ready: [{ id: 'aaaa', createdBy: { id: 'agent-1', kind: 'agent' }, thread: 'thread-open' }, { id: 'aaab' }],
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-no-workstream' })))

          // The person's item starts, and the plugin being off is said in the line rather than read as "nobody asked".
          assert.deepStrictEqual(answer.started, [{ itemId: 'aaab', threadId: 'thread-aaab' }])
          assert.strictEqual(answer.refused, 'none')
          assert.include(answer.words, 'workstream plugin is off')
        }),
      )
    }),
  )

  live('an open ask that could not be read starts nothing on its own, and the answer says why', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(1),
        load: 1,
        settings: { 'runs.minRunningTurns': 3 },
        workstream: 'fail',
        asks: { napenr21: { state: 'open', owner: 'person', threads: ['thread-open'] } },
        ready: [{ id: 'aaaa', createdBy: { id: 'agent-1', kind: 'agent' }, thread: 'thread-open' }],
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-ask-unreadable' })))

          assert.deepStrictEqual(answer.started, [])
          assert.strictEqual(answer.refused, 'blocked')
          assert.include(answer.words, 'open asks could not be read')
          assert.deepStrictEqual(state.starts, [])
        }),
      )
    }),
  )

  live('an item whose own start failed twice is left alone, and its count is forgotten once it leaves the queue', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        // The wait between tries is 0 here, so the two failures fit in one test.
        settings: { 'runs.minRunningTurns': 12, 'runs.pool': { every: 0, retryAfterMinutes: 0, maxFailures: 2 } },
        ready: [{ id: 'aaaa' }, { id: 'aaab' }],
        starts: [],
        failOn: 'aaaa',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const call = (correlationId: string, overrides: Partial<typeof delegationFill.input.Type> = {}) =>
            kernel.invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor', ...overrides }).pipe(withInvocation(agent('executor', { correlationId })))
          const first = yield* call('test-fill-item-fault-1')
          // The item that cannot start is charged and reported; the item beside it starts.
          assert.deepStrictEqual(first.started, [{ itemId: 'aaab', threadId: 'thread-aaab' }])
          assert.deepStrictEqual(
            first.failed.map(entry => entry.itemId),
            ['aaaa'],
          )

          const second = yield* call('test-fill-item-fault-2')
          assert.deepStrictEqual(second.started, [])
          assert.deepStrictEqual(
            second.failed.map(entry => entry.itemId),
            ['aaaa'],
          )

          // Two failures are the bound: the pool leaves the item alone and says what waits.
          const third = yield* call('test-fill-item-fault-3')
          assert.strictEqual(third.refused, 'blocked')
          assert.include(third.words, 'failed to start')
          assert.deepStrictEqual(state.starts, ['aaab'])

          // A person starts it by hand: it leaves the ready queue, and the failed starts after it are forgotten.
          state.ready.splice(
            state.ready.findIndex(entry => entry.id === 'aaaa'),
            1,
          )
          yield* call('test-fill-item-fault-left')
          assert.deepStrictEqual(state.starts, ['aaab'], 'the pool starts nothing while the queue holds only the failed item')

          state.failOn = undefined
          state.ready.push({ id: 'aaaa' })
          const after = yield* call('test-fill-item-fault-cleared')
          assert.deepStrictEqual(after.started, [{ itemId: 'aaaa', threadId: 'thread-aaaa' }])
        }),
      )
    }),
  )

  live('three queued starts cover the minimum across repeated passes even with no maximum', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: [{ threadId: 'parked', parked: 'approval' }],
        queued: true,
        load: 1,
        settings: { 'runs.minRunningTurns': 3 },
        ready: readyIds.map(id => ({ id })),
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          for (const id of ['first', 'claim', 'tick']) {
            const pass = yield* kernel.invoke(delegationFill, { loadBelow: 14, max: 6 }).pipe(withInvocation(agent('executor', { correlationId: id })))
            assert.deepStrictEqual(state.starts, ['aaaa', 'aaab', 'aaac'])
            if (id !== 'first') assert.include(pass.words, '3 in line')
          }
        }),
      )
    }),
  )

  live('a shared fault waits, retries one item, waits again on failure and recovers after success', () =>
    Effect.gen(function* () {
      const pool = { every: 0, retryAfterMinutes: 10, paused: false }
      const settings = { 'runs.minRunningTurns': 4, 'runs.pool': pool }
      const state: FillState = { runs: [], load: 1, settings, ready: readyIds.map(id => ({ id })), starts: [], failSharedOn: 'aaaa' }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const pass = (correlationId: string) =>
            kernel.invoke(delegationFill, { loadBelow: 14, max: 6 }).pipe(withInvocation(agent('executor', { correlationId })))
          const first = yield* pass('fault')
          assert.lengthOf(first.failed, 1)
          const held = yield* pass('held')
          assert.include(held.words, 'tracker could not be reached')
          assert.match(held.words, /retry one task at \d{4}-\d{2}-\d{2}T/)
          pool.retryAfterMinutes = 0
          assert.lengthOf((yield* pass('still-down')).failed, 1)
          pool.retryAfterMinutes = 10
          state.failSharedOn = undefined
          assert.strictEqual((yield* pass('held-again')).refused, 'paused')
          pool.retryAfterMinutes = 0
          assert.lengthOf((yield* pass('probe')).started, 1)
          assert.lengthOf((yield* pass('recovered')).started, 3)
        }),
      )
    }),
  )

  live('changing the minimum forgets a fault but respects a manual pause', () =>
    Effect.gen(function* () {
      const pool = { every: 0, paused: false }
      const settings = { 'runs.minRunningTurns': 2, 'runs.pool': pool }
      const state: FillState = { runs: [], load: 1, settings, ready: readyIds.map(id => ({ id })), starts: [], failSharedOn: 'aaaa' }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const pass = (correlationId: string) =>
            kernel.invoke(delegationFill, { loadBelow: 14, max: 6 }).pipe(withInvocation(agent('executor', { correlationId })))
          assert.lengthOf((yield* pass('fault')).failed, 1)
          state.failSharedOn = undefined
          settings['runs.minRunningTurns'] = 3
          pool.paused = true
          assert.strictEqual((yield* pass('manual')).refused, 'paused')
          pool.paused = false
          assert.lengthOf((yield* pass('resumed')).started, 3)
        }),
      )
    }),
  )

  live('a fault that hit every start pauses the pool without charging an item, and a call somebody made lifts it', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        settings: { 'runs.minRunningTurns': 12, 'runs.pool': { every: 0, retryAfterMinutes: 10 } },
        ready: [{ id: 'aaaa' }],
        starts: [],
        failSharedOn: 'aaaa',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const call = (correlationId: string, overrides: Partial<typeof delegationFill.input.Type> = {}) =>
            kernel.invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor', ...overrides }).pipe(withInvocation(agent('executor', { correlationId })))
          const first = yield* call('test-fill-shared-1')
          assert.deepStrictEqual(first.started, [])
          assert.include(first.words, 'retry one task at')

          // The fault passed, but the pause it left holds: the item was not charged, so nothing about it changed.
          state.failSharedOn = undefined
          const held = yield* call('test-fill-shared-2')
          assert.deepStrictEqual(held.started, [])
          assert.strictEqual(held.refused, 'paused')

          // A call somebody made is the way back.
          const asked = yield* call('test-fill-shared-3', { target: 12 })
          assert.deepStrictEqual(asked.started, [{ itemId: 'aaaa', threadId: 'thread-aaaa' }])
        }),
      )
    }),
  )

  live('a pause a person set refuses and says it is the pause', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        settings: { 'runs.minRunningTurns': 12, 'runs.pool': { paused: true } },
        ready: [{ id: 'aaaa' }],
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-paused' })))

          assert.deepStrictEqual(answer.started, [])
          assert.strictEqual(answer.refused, 'paused')
          assert.strictEqual(answer.words, 'Automatic starts are paused.')
        }),
      )
    }),
  )

  live('a disk under the floor the pool keeps refuses, in the gigabytes a person reads', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: activeRuns(8),
        load: 1,
        settings: { 'runs.minRunningTurns': 12 },
        diskFreeBytes: 3_000_000_000,
        ready: [{ id: 'aaaa' }],
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-disk' })))

          assert.deepStrictEqual(answer.started, [])
          assert.strictEqual(answer.refused, 'disk')
          assert.strictEqual(answer.words, '3 GB free of the 5 GB required. Free up disk space to start work.')
        }),
      )
    }),
  )

  live('turning the pool off during a pass stops the starts left', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: [],
        load: 1,
        // The loop forked at boot reads 0 and waits for a settings change, so only the pass this test calls decides.
        settings: { 'runs.minRunningTurns': 0, 'runs.pool': { every: 3600 } },
        ready: readyIds.map(id => ({ id })),
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // The pass sees a minimum of three and a timer of 3600: nobody published a change, so the loop stays off.
          state.settings = { 'runs.minRunningTurns': 3, 'runs.pool': { every: 3600 } }
          // A person turns the timer off while the first item is being started: the two behind it must not begin.
          state.onStart = id => {
            if (id === 'aaaa') state.settings = { 'runs.minRunningTurns': 3, 'runs.pool': { every: 0 } }
          }
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-turned-off' })))

          assert.deepStrictEqual(state.starts, ['aaaa'], 'the start under way finished, the two behind it did not begin')
          assert.deepStrictEqual(answer.started, [{ itemId: 'aaaa', threadId: 'thread-aaaa' }])
          assert.include(answer.words, 'turned off')
        }),
      )
    }),
  )

  live('a lower minimum during a pass starts no more than it needs', () =>
    Effect.gen(function* () {
      /** One pass that began at a minimum of three and sees `lower` from its first start on. */
      const pass = (lower: number, correlationId: string) =>
        Effect.gen(function* () {
          const state: FillState = {
            runs: [],
            load: 1,
            // The loop forked at boot reads 0 and waits for a settings change, so only the pass this test calls decides.
            settings: { 'runs.minRunningTurns': 0, 'runs.pool': { every: 3600 } },
            ready: readyIds.map(id => ({ id })),
            starts: [],
          }
          yield* session(
            state,
            Effect.gen(function* () {
              const kernel = yield* Kernel
              state.settings = { 'runs.minRunningTurns': 3, 'runs.pool': { every: 3600 } }
              state.onStart = id => {
                if (id === 'aaaa') state.settings = { 'runs.minRunningTurns': lower, 'runs.pool': { every: 3600 } }
              }
              yield* kernel.invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' }).pipe(withInvocation(agent('executor', { correlationId })))
            }),
          )

          return state.starts
        })

      // One: the start under way already covers a minimum of one, so the pass stops rather than filling the three it began with.
      assert.deepStrictEqual(yield* pass(1, 'test-fill-lower-minimum-one'), ['aaaa'])
      // Two: the pass starts the one more it needs, and stops there.
      assert.deepStrictEqual(yield* pass(2, 'test-fill-lower-minimum-two'), ['aaaa', 'aaab'])
    }),
  )

  live('a pass somebody asked for while the timer is off keeps its course', () =>
    Effect.gen(function* () {
      const state: FillState = {
        runs: [],
        load: 1,
        // The timer is off from the start; the minimum is on, and this pass was asked for, so it starts what it needs.
        settings: { 'runs.minRunningTurns': 0, 'runs.pool': { every: 0 } },
        ready: readyIds.map(id => ({ id })),
        starts: [],
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          state.settings = { 'runs.minRunningTurns': 3, 'runs.pool': { every: 0 } }
          const answer = yield* kernel
            .invoke(delegationFill, { loadBelow: 14, max: 6, agent: 'executor' })
            .pipe(withInvocation(agent('executor', { correlationId: 'test-fill-timer-off' })))

          assert.deepStrictEqual(state.starts, ['aaaa', 'aaab', 'aaac'], 'a timer that was already off is no reason to stop a pass asked for')
          assert.lengthOf(answer.started, 3)
        }),
      )
    }),
  )
})
