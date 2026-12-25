import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Exit, Fiber, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { StageAdvice } from '../src/stage-advice.ts'
import { workstreamBoardChanges, workstreamAsksDecide, workstreamAsksList, workstreamLink } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'

/**
 * The asks listing and the person's decision (owner 2026-12-08): `workstream.asks.list` is the board's own projection
 * narrowed to asks, with the same filters on every channel; `workstream.asks.decide` is the person's move on an ask that
 * waits for one, the middle step between the agent's answer and the build. An agent caller is refused, a preview changes
 * no file, and once decided an ask stops asking the person for anything.
 */

const asks = [
  '---',
  'work: workstream',
  'id: ws102030',
  '---',
  '# Asks',
  '',
  '- [ ] Fold the diff into the review pane ^aaaa0001 state:open seen:#1 owner:person',
  '- [ ] Compare two themes side by side ^bbbb0002 state:answered seen:#2 answer:#3 owner:agent',
  '- [ ] Sort the palette by recency ^cccc0003 state:open seen:#4 owner:person',
  '- [ ] Remove the sound when a run finishes ^dddd0004 state:declined seen:#5 reason:"not now" owner:agent',
  '',
  '## Items are not asks',
  '',
  '- [ ] A plain checklist item ^eeee0005',
  '',
].join('\n')

const scratchRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'plans', 'work', 'asks.md'), asks)

  return { root, database: path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db'), file: path.join(root, 'plans', 'work', 'asks.md') }
})

const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map(row => row.id)

const asAgent = (thread: string): Invocation => ({ participant: { id: 'agent:coder', kind: 'agent' }, scope: { thread }, correlationId: thread })

describe('workstream.asks.list', () => {
  it.effect('a link signals a fresh read even with no other streams installed', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const signal = yield* Effect.forkChild(kernel.stream(workstreamBoardChanges, {}).pipe(Stream.runHead))
        yield* TestClock.adjust(0)
        yield* kernel.invoke(workstreamLink, { root: scratch.root, threadId: 't1', nodes: ['aaaa0001'] })
        yield* TestClock.adjust('20 seconds')
        assert.isTrue(Option.isSome(yield* Fiber.join(signal)))
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('reserves one slot per case and caps all panels together per UTC day', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        yield* makeKernel([workstreamPlugin()])
        const sql = yield* SqlClient.SqlClient
        assert.isTrue(yield* StageAdvice.claim(sql, 'a', 1, 1))
        assert.isFalse(yield* StageAdvice.claim(sql, 'a', 1, 1))
        assert.isFalse(yield* StageAdvice.claim(sql, 'b', 1, 1))
        assert.isTrue(yield* StageAdvice.claim(sql, 'b', 1, 2))
        assert.isTrue(Option.isSome(StageAdvice.parse('{"stage":"queued","reason":"No build evidence"}')))
        for (const stage of ['landed', 'closed', 'in-progress']) assert.isTrue(Option.isNone(StageAdvice.parse(JSON.stringify({ stage, reason: 'guess' }))))
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('lists asks only, narrowed by the same filters the board takes', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const all = yield* kernel.invoke(workstreamAsksList, { root: scratch.root })
        assert.isNumber(all.checkedAt)
        assert.deepStrictEqual(ids(all.rows), ['aaaa0001', 'bbbb0002', 'cccc0003', 'dddd0004'], 'the plain item is not an ask')
        assert.deepStrictEqual([...ids(all.groups.flatMap(group => group.rows))].sort(), [...ids(all.rows)].sort(), 'every ask is in one group')

        const queue = yield* kernel.invoke(workstreamAsksList, { root: scratch.root, stage: ['queued'] })
        assert.deepStrictEqual(ids(queue.rows), ['aaaa0001', 'bbbb0002', 'cccc0003'])

        const needsYou = yield* kernel.invoke(workstreamAsksList, { root: scratch.root, needsYou: true })
        assert.deepStrictEqual(ids(needsYou.rows), ['aaaa0001', 'cccc0003'], 'a person-owned ask nobody decided waits for the person')
        assert.deepStrictEqual(
          needsYou.groups.map(group => group.id),
          ['needs-you'],
        )
        assert.strictEqual(needsYou.rows[0]?.next, 'decide')
        assert.match(needsYou.rows[0]?.command ?? '', /^notre workstream asks decide aaaa0001 --words/u)

        const found = yield* kernel.invoke(workstreamAsksList, { root: scratch.root, query: 'palette' })
        assert.deepStrictEqual(ids(found.rows), ['cccc0003'])

        const capped = yield* kernel.invoke(workstreamAsksList, { root: scratch.root, limit: 1 })
        assert.deepStrictEqual(ids(capped.rows), ['aaaa0001'])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const inThread = Schema.Struct({ thread: Schema.String })
const branchOnly = Schema.Struct({ branch: Schema.NullOr(Schema.String) })
const landingQueue = defineOperation({
  id: 'landing.queue',
  kind: 'query',
  description: 'The fleet queue with one line.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ bookmark: Schema.String, position: Schema.Int, status: Schema.String })),
})
const branchRead = defineOperation({
  id: 'workspaces.forgeInspection',
  kind: 'query',
  description: 'The bookmark of a workspace.',
  input: inThread,
  output: branchOnly,
})
const changesRead = defineOperation({
  id: 'workspaces.changes',
  kind: 'query',
  description: 'The bookmark of a workspace, with its diff.',
  input: inThread,
  output: branchOnly,
})

describe('the cost of a built ask in the landing queue', () => {
  it.effect('gives the ask its place without diffing its workspace or reading a work file twice', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(
        scratch.file,
        ['---', 'work: workstream', 'id: ws102030', '---', '# Asks', '', '- [ ] Fold the diff ^aaaa0001 state:built seen:#1 owner:agent', ''].join('\n'),
      )
      const read: Array<string> = []
      const diffed: Array<string> = []
      const counting = FileSystem.FileSystem.of({
        ...fs,
        readFileString: (file, encoding) =>
          Effect.suspend(() => {
            read.push(file)
            return fs.readFileString(file, encoding)
          }),
      })
      const fleet = definePlugin({
        id: 'fleet-stand-in',
        version: '1.0.0',
        operations: [landingQueue, branchRead, changesRead],
        setup: Effect.succeed([
          contribute(landingQueue).impl({
            name: 'base',
            strength: 'default',
            run: () => Effect.succeed([{ bookmark: 'l-fold', position: 3, status: 'waiting' }]),
          }),
          contribute(branchRead).impl({ name: 'base', strength: 'default', run: () => Effect.succeed({ branch: 'l-fold' }) }),
          contribute(changesRead).impl({
            name: 'base',
            strength: 'default',
            run: input =>
              Effect.sync(() => {
                diffed.push(input.thread)
                return { branch: 'l-fold' }
              }),
          }),
        ]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([fleet, workstreamPlugin()])
        yield* kernel.invoke(workstreamLink, { threadId: 't1', root: scratch.root, nodes: ['aaaa0001'] })
        read.length = 0
        const listed = yield* kernel.invoke(workstreamAsksList, { root: scratch.root })

        assert.deepStrictEqual(
          listed.rows.map(row => row.queue),
          [{ position: 3, status: 'waiting' }],
        )
        assert.deepStrictEqual(diffed, [], 'the branch is read without the diff')
        assert.deepStrictEqual(
          read.filter(file => file.endsWith('asks.md')),
          [scratch.file],
          'the work file is read once',
        )
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })), Effect.provideService(FileSystem.FileSystem, counting))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('workstream.asks.decide', () => {
  it.effect('records the person decision, previews by default, and stops the ask from waiting on them', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const fs = yield* FileSystem.FileSystem

        const preview = yield* kernel.invoke(workstreamAsksDecide, {
          root: scratch.root,
          id: 'aaaa0001',
          words: 'fold it into the review pane, not the diff',
          by: 'owner',
        })
        assert.strictEqual(preview.applied, false)
        assert.strictEqual(preview.ask.state, 'decided')
        assert.strictEqual(yield* fs.readFileString(scratch.file), asks, 'a preview changes no file')

        const decided = yield* kernel.invoke(workstreamAsksDecide, {
          root: scratch.root,
          id: 'aaaa0001',
          words: 'fold it into the review pane, not the diff',
          by: 'owner',
          apply: true,
        })
        assert.strictEqual(decided.applied, true)
        assert.strictEqual(decided.ask.claimed, false, 'the person words are the evidence the state exists')
        assert.match(
          yield* fs.readFileString(scratch.file),
          /Fold the diff into the review pane \^aaaa0001 state:decided seen:#1 owner:person reason:"fold it into the review pane, not the diff"/u,
        )
        const after = yield* kernel.invoke(workstreamAsksList, { root: scratch.root, needsYou: true })
        assert.deepStrictEqual(ids(after.rows), ['cccc0003'], 'a decided ask stops waiting on the person')

        const terminal = yield* Effect.exit(kernel.invoke(workstreamAsksDecide, { root: scratch.root, id: 'dddd0004', words: 'change of mind', by: 'owner' }))
        assert.isTrue(Exit.isFailure(terminal), 'a declined ask is terminal')
        assert.match(JSON.stringify(terminal), /already declined/u)

        const refused = yield* Effect.exit(
          kernel.invoke(workstreamAsksDecide, { root: scratch.root, id: 'cccc0003', words: 'do it', by: 'owner' }).pipe(withInvocation(asAgent('t1'))),
        )
        assert.isTrue(Exit.isFailure(refused), 'an agent may not decide an ask for the person')
        assert.match(JSON.stringify(refused), /only the person decides/u)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const placementFacts = defineOperation({
  id: 'threads.placementFacts',
  kind: 'query',
  description: 'What each thread does now.',
  input: Schema.Struct({ threads: Schema.Array(Schema.String) }),
  output: Schema.Struct({
    facts: Schema.Array(
      Schema.Struct({
        thread: Schema.String,
        state: Schema.String,
        backgroundJobs: Schema.Int,
        wake: Schema.NullOr(Schema.Struct({ on: Schema.String })),
      }),
    ),
  }),
})
const childCounts = defineOperation({
  id: 'delegation.childCounts',
  kind: 'query',
  description: 'How many threads each thread delegated to.',
  input: Schema.Struct({ threads: Schema.Array(Schema.String) }),
  output: Schema.Struct({ counts: Schema.Array(Schema.Struct({ thread: Schema.String, count: Schema.Int })) }),
})
const childThreads = defineOperation({
  id: 'delegation.childThreads',
  kind: 'query',
  description: 'The threads one thread delegated to.',
  input: Schema.Struct({ threadId: Schema.String, limit: Schema.Int }),
  output: Schema.Struct({ threads: Schema.Array(Schema.String) }),
})
const integrationQueue = defineOperation({
  id: 'integrations.list',
  kind: 'query',
  description: 'The changes that wait to land.',
  input: Schema.Struct({ status: Schema.Array(Schema.String), limit: Schema.Int }),
  output: Schema.Array(Schema.Struct({ thread: Schema.String, target: Schema.String, status: Schema.String })),
})

const childrenOf = (parents: Readonly<Record<string, string>>, parent: string) => Object.keys(parents).filter(child => parents[child] === parent)

/** Every thread `parents` names works for the thread it gives; the ones in `working` run a turn, the ones in `armed` hold a wake. */
const threadsStandIn = (input: {
  readonly parents: Readonly<Record<string, string>>
  readonly working?: ReadonlyArray<string>
  readonly armed?: ReadonlyArray<string>
  readonly landing?: ReadonlyArray<string>
}) =>
  definePlugin({
    id: 'threads-stand-in',
    version: '1.0.0',
    operations: [placementFacts, childCounts, childThreads, integrationQueue],
    setup: Effect.succeed([
      contribute(placementFacts).impl({
        name: 'base',
        strength: 'default',
        run: asked =>
          Effect.succeed({
            facts: asked.threads.map(thread => ({
              thread,
              state: input.working?.includes(thread) === true ? 'working' : 'idle',
              backgroundJobs: 0,
              wake: input.armed?.includes(thread) === true ? { on: 'the review' } : null,
            })),
          }),
      }),
      contribute(childCounts).impl({
        name: 'base',
        strength: 'default',
        run: asked => Effect.succeed({ counts: asked.threads.map(thread => ({ thread, count: childrenOf(input.parents, thread).length })) }),
      }),
      contribute(childThreads).impl({
        name: 'base',
        strength: 'default',
        run: asked => Effect.succeed({ threads: childrenOf(input.parents, asked.threadId) }),
      }),
      contribute(integrationQueue).impl({
        name: 'base',
        strength: 'default',
        run: () => Effect.succeed((input.landing ?? []).map(thread => ({ thread, target: 'main', status: 'queued' }))),
      }),
    ]),
  })

describe('a request in progress has somebody working on it', () => {
  type Links = Readonly<Record<string, readonly [string, ...string[]]>>

  /** Which asks read as in progress with these links and threads. */
  const inProgress = (links: Links, threads: Parameters<typeof threadsStandIn>[0]) =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      return yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([threadsStandIn(threads), workstreamPlugin()])
        yield* Effect.forEach(Object.entries(links), ([threadId, nodes]) => kernel.invoke(workstreamLink, { root: scratch.root, threadId, nodes }))
        const list = yield* kernel.invoke(workstreamAsksList, { root: scratch.root, stage: ['in-progress'] })

        return ids(list.rows)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

  const handedOut: Links = { lead: ['aaaa0001', 'bbbb0002', 'cccc0003'], one: ['aaaa0001'], two: ['bbbb0002'] }
  const parents = { one: 'lead', two: 'lead' }

  it.effect('a thread that hands requests to others never counts, whether it runs, holds a wake or lands something', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* inProgress(handedOut, { parents, working: ['lead'], armed: ['lead'], landing: ['lead'] }), [])
      assert.deepStrictEqual(yield* inProgress(handedOut, { parents, working: ['lead', 'one'], armed: ['two'] }), ['aaaa0001', 'bbbb0002'])
    }),
  )

  it.effect('a thread that splits its own request among helpers still works on it', () =>
    Effect.gen(function* () {
      const links: Links = { worker: ['aaaa0001'], one: ['aaaa0001'], two: ['aaaa0001'] }
      assert.deepStrictEqual(yield* inProgress(links, { parents: { one: 'worker', two: 'worker' }, working: ['worker'] }), ['aaaa0001'])
    }),
  )
})
