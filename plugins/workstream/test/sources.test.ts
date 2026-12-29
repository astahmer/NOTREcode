import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { workstreamPlugin } from '@notrecode/workstream'
import { workstreamBoard } from '@notrecode/workstream/contracts'
import { WorkSources, type SourceAnswer, type SourceRow, workstreamRows, workstreamSources } from '@notrecode/workstream/sources'
import { Effect, Schema } from 'effect'
import { scratchRepository } from './work-fixture.ts'

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const projectsList = defineOperation({
  id: 'projects.list',
  kind: 'query',
  description: 'The scratch repository as the only project.',
  input: Schema.Struct({ images: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String })) }),
})

const inProject = (root: string) =>
  definePlugin({
    id: 'one-project',
    version: '1.0.0',
    operations: [projectsList],
    setup: Effect.succeed([contribute(projectsList).impl({ name: 'one', run: () => Effect.succeed({ projects: [{ path: root }] }) })]),
  })

/** A plugin workstream has never heard of, with its own words for its states. */
const garden = (read: Effect.Effect<SourceAnswer, unknown>, id = 'garden', title = 'Garden') =>
  definePlugin({
    id,
    version: '1.0.0',
    setup: Effect.succeed([...WorkSources.defineWorkSource({ source: { id, title, icon: 'file', watch: null }, read })]),
  })

const bed = (over: Partial<SourceRow> = {}): SourceRow => ({
  id: 'bed-1',
  ref: 'g:bed-1',
  title: 'Dig the bed',
  state: 'active',
  word: 'Half dug',
  attention: null,
  owner: 'robin',
  at: 5,
  open: { kind: 'garden.beds', params: { bed: 'bed-1' } },
  ...over,
})

const withPlugins = <A, E>(plugins: ReadonlyArray<Plugin>, body: (kernel: KernelShape) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const scratch = yield* scratchRepository
    return yield* Effect.gen(function* () {
      return yield* body(yield* makeKernel([exposureBase, workstreamPlugin(), inProject(scratch.root), ...plugins]))
    }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the joined work list', () => {
  it.effect('with no other plugin on, holds the board’s own rows and names only its own two sources', () =>
    withPlugins([], kernel =>
      Effect.gen(function* () {
        const board = yield* kernel.invoke(workstreamBoard, { changelog: false })
        const joined = yield* kernel.invoke(workstreamRows, {})
        assert.isAbove(board.rows.length, 0)
        assert.sameMembers(
          joined.rows.map(row => row.id),
          board.rows.map(row => row.key),
        )
        assert.deepStrictEqual(
          joined.sources.map(source => [source.id, source.state]),
          [
            ['work-file', 'complete'],
            ['ask', 'complete'],
          ],
        )
        assert.deepStrictEqual(joined.unplaced, [])
      }),
    ),
  )

  it.effect('shows a row of a plugin it does not know, in that plugin’s word, with the panel that opens it', () =>
    withPlugins([garden(Effect.succeed({ rows: [bed()] }))], kernel =>
      Effect.gen(function* () {
        const joined = yield* kernel.invoke(workstreamRows, {})
        assert.deepStrictEqual(
          joined.rows.find(row => row.source === 'garden'),
          { ...bed(), source: 'garden', lines: [] },
        )
        const alone = yield* kernel.invoke(workstreamRows, { source: 'garden' })
        assert.deepStrictEqual(
          alone.rows.map(row => row.title),
          ['Dig the bed'],
          'one source can be read alone',
        )
        assert.include(
          (yield* kernel.invoke(workstreamSources, {})).map(source => source.id),
          'garden',
        )
      }),
    ),
  )

  it.effect('puts another plugin’s line under the row it speaks of, says when only the row is still open, and counts the rest', () =>
    withPlugins(
      [
        garden(Effect.succeed({ rows: [bed(), bed({ id: 'bed-2', state: 'done' })] })),
        garden(
          Effect.succeed({
            lines: [
              { of: { source: 'garden', id: 'bed-1' }, text: 'Watering over', over: true },
              { of: { source: 'garden', id: 'bed-2' }, text: 'Watering over', over: true },
              { of: { source: 'garden', id: 'hidden' }, text: 'Watering', over: false },
            ],
          }),
          'water',
          'Water',
        ),
      ],
      kernel =>
        Effect.gen(function* () {
          const joined = yield* kernel.invoke(workstreamRows, {})
          assert.deepStrictEqual(
            joined.rows.filter(row => row.source === 'garden').map(row => [row.id, row.lines]),
            [
              ['bed-1', [{ by: 'water', text: 'Watering over, item still open' }]],
              ['bed-2', [{ by: 'water', text: 'Watering over' }]],
            ],
          )
          assert.deepStrictEqual(
            joined.unplaced.map(line => line.of.id),
            ['hidden'],
          )
        }),
    ),
  )

  it.live('goes on without a source that never answers or fails, and says which and what to do', () =>
    withPlugins(
      [garden(Effect.succeed({ rows: [bed()] })), garden(Effect.never, 'slow', 'Slow'), garden(Effect.fail({ hint: 'Sign in again.' }), 'broken', 'Broken')],
      kernel =>
        Effect.gen(function* () {
          const garden = yield* kernel.invoke(workstreamRows, { source: 'garden', waitMs: 5000 })
          assert.strictEqual(garden.rows.length, 1)
          const slow = yield* kernel.invoke(workstreamRows, { source: 'slow', waitMs: 10 })
          assert.deepStrictEqual([slow.sources[0]?.state, slow.sources[0]?.reason], ['failed', 'Slow took longer than 1 s to answer. Try again.'])
          const broken = yield* kernel.invoke(workstreamRows, { source: 'broken' })
          assert.deepStrictEqual([broken.sources[0]?.state, broken.sources[0]?.reason], ['failed', 'Could not read Broken. Sign in again.'])
        }),
    ),
  )

  it.effect('refuses a source no plugin registers, naming those there are', () =>
    withPlugins([], kernel =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(kernel.invoke(workstreamRows, { source: 'garden' }))
        assert.deepInclude(refused, { _tag: 'WorkSourceUnknown', hint: 'Use one of work-file, ask, or turn that plugin on.' })
      }),
    ),
  )
})
