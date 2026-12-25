import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Exit, FileSystem, Path, Schema } from 'effect'
import { workstreamAsksDecide, workstreamAsksList, workstreamLink } from '../src/contracts.ts'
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
  it.effect('lists asks only, narrowed by the same filters the board takes', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const all = yield* kernel.invoke(workstreamAsksList, { root: scratch.root })
        assert.deepStrictEqual(ids(all.rows), ['aaaa0001', 'bbbb0002', 'cccc0003', 'dddd0004'], 'the plain item is not an ask')
        assert.deepStrictEqual([...ids(all.groups.flatMap(group => group.rows))].sort(), [...ids(all.rows)].sort(), 'every ask is in one group')

        const queue = yield* kernel.invoke(workstreamAsksList, { root: scratch.root, stage: ['queued'] })
        assert.deepStrictEqual(ids(queue.rows), ['aaaa0001', 'cccc0003'])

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
  output: Schema.Struct({
    entries: Schema.Array(Schema.Struct({ bookmark: Schema.String, position: Schema.Int, status: Schema.String })),
    open: Schema.Array(Schema.Struct({ seq: Schema.Int, thread: Schema.NullOr(Schema.String) })),
  }),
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
            run: () => Effect.succeed({ entries: [{ bookmark: 'l-fold', position: 3, status: 'waiting' }], open: [] }),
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
