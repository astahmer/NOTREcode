import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { local } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { ConfigProvider, Effect, FileSystem, Layer, type Scope } from 'effect'
import { backlogList, backlogStart, BacklogFailure, type Item, type StartResult } from '../../backlog/src/contracts.ts'
import { hostMetrics, type HostMetrics } from '../../host-monitor/src/contracts.ts'
import { runsList, type RunSummary } from '../../runs/src/contracts.ts'
import { delegationFill } from '../src/contracts.ts'
import { planFill } from '../src/fill.ts'
import { delegationPlugin } from '../src/plugin.ts'

const plan = (input: Partial<Parameters<typeof planFill>[0]>) => planFill({ active: 0, target: 12, load: 1, loadBelow: 14, ready: 10, max: 6, ...input })

describe('how many ready items a fill starts', () => {
  it('starts the gap to the target, capped by the ready queue and max', () => {
    assert.deepStrictEqual(plan({ active: 8 }), { start: 4, refused: 'none' })
    assert.deepStrictEqual(plan({ active: 8, ready: 3 }), { start: 3, refused: 'none' })
    assert.deepStrictEqual(plan({ active: 8, max: 2 }), { start: 2, refused: 'none' })
  })

  it('starts nothing at target or above it', () => {
    assert.deepStrictEqual(plan({ active: 12 }), { start: 0, refused: 'atTarget' })
    assert.deepStrictEqual(plan({ active: 20 }), { start: 0, refused: 'atTarget' })
  })

  it('starts nothing when the host load is at or past the gate', () => {
    assert.deepStrictEqual(plan({ active: 8, load: 15 }), { start: 0, refused: 'load' })
    assert.deepStrictEqual(plan({ active: 8, load: 14 }), { start: 0, refused: 'load' })
  })

  it('starts nothing when the host load is unknown', () => {
    assert.deepStrictEqual(plan({ active: 8, load: null }), { start: 0, refused: 'loadUnknown' })
  })

  it('starts nothing when the ready queue is empty and the band has a deficit', () => {
    assert.deepStrictEqual(plan({ active: 8, ready: 0 }), { start: 0, refused: 'emptyQueue' })
  })
})

interface FillRun {
  readonly threadId: string
  readonly parked?: 'wait' | 'approval'
}

interface FillState {
  readonly runs: Array<FillRun>
  load: number | null
  readonly ready: ReadonlyArray<{ readonly id: string; readonly tag?: string; readonly createdBy?: { readonly id: string; readonly kind: string } }>
  readonly starts: Array<string>
  readonly failOn?: string
}

const readyIds = ['aaaa', 'aaab', 'aaac', 'aaad', 'aaae', 'aaaf', 'aaag', 'aaah', 'aaaj', 'aaak'] as const

const activeRuns = (count: number): Array<FillRun> => Array.from({ length: count }, (_, index) => ({ threadId: `thread-${index}` }))

const itemOf = (id: string, tag?: string, createdBy: Item['createdBy'] = { id: 'local', kind: 'human' }): Item => ({
  id,
  title: `Item ${id}`,
  body: '',
  status: 'todo',
  priority: 'none',
  tags: tag === undefined ? [] : [tag],
  assignee: null,
  parent: null,
  attention: 'none',
  attentionNote: null,
  links: [],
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
  state: 'running',
  reason: null,
  pendingApproval: entry.parked === 'approval' ? { key: 'approval', reason: 'waits for a person' } : null,
  pendingWait: entry.parked === 'wait' ? { key: 'wait', kind: 'event', until: null, event: null } : null,
  createdAt: 0,
  updatedAt: 0,
})

const fixture = (state: FillState) =>
  definePlugin({
    id: 'fixture-fill',
    version: '1.0.0',
    operations: [backlogList, backlogStart],
    setup: Effect.succeed([
      contribute(runsList).impl({
        name: 'fixture-fill',
        strength: 'force',
        run: () => Effect.sync(() => state.runs.map(runOf)).pipe(Effect.flatMap(rows => Effect.yieldNow.pipe(Effect.as(rows)))),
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
            disk: null,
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
            items: state.ready.filter(entry => input.tag === undefined || entry.tag === input.tag).map(entry => itemOf(entry.id, entry.tag, entry.createdBy)),
          }),
      }),
      contribute(backlogStart).impl({
        name: 'fixture-fill',
        strength: 'force',
        run: input => {
          if (state.failOn === input.id) return Effect.fail(new BacklogFailure({ message: 'the item cannot start', hint: 'Fix the item, then retry.' }))
          state.starts.push(input.id)
          state.runs.push({ threadId: `thread-${input.id}` })
          return Effect.succeed({
            item: itemOf(input.id),
            threadId: `thread-${input.id}`,
            runId: `run-${input.id}`,
            workspace: null,
            reviewMode: 'off',
          } satisfies StartResult)
        },
      }),
    ]),
  })

const fillInput = (overrides: Partial<typeof delegationFill.input.Type> = {}): typeof delegationFill.input.Type => ({
  target: 12,
  loadBelow: 14,
  max: 6,
  agent: 'executor',
  ...overrides,
})

const booted = onlyBuiltins(['threads', 'runs', 'triggers', 'host-monitor'])

const session = (state: FillState, use: Effect.Effect<void, unknown, Kernel | Scope.Scope>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fill-' })
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: booted.entries,
      plugins: [delegationPlugin(), fixture(state)],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
    return yield* use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))), booted.named)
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
          assert.deepStrictEqual(answers.map(answer => answer.refused).toSorted(), ['atTarget', 'none'])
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
})
