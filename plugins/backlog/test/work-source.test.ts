import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { workstreamRows, workstreamSources } from '@notrecode/workstream/sources'
import { Effect, Schema } from 'effect'
import { backlogList, Board, type Item } from '../src/contracts.ts'
import { backlogWorkSource } from '../src/work-source.ts'

const columns = [
  { id: 'todo', name: 'Next up', category: 'todo' },
  { id: 'doing', name: 'Doing', category: 'doing' },
  { id: 'done', name: 'Done', category: 'done' },
]

const alice = { id: 'alice', kind: 'human' } as const

const item = (id: string, status: string, over: Partial<Item> = {}) => ({
  id,
  title: `Item ${id}`,
  body: '',
  status,
  priority: 'none',
  tags: [],
  assignee: null,
  claim: null,
  parent: null,
  attention: 'none',
  attentionNote: null,
  links: [],
  external: null,
  budgetMicros: null,
  revision: 1,
  createdBy: alice,
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

/** Another board behind `backlog.list` that cuts at 1000 like the real one, its done items first. */
const otherBoard = (items: ReadonlyArray<unknown>) =>
  definePlugin({
    id: 'other-board',
    version: '1.0.0',
    operations: [backlogList, workstreamSources, workstreamRows],
    setup: Effect.gen(function* () {
      const board = yield* Schema.decodeUnknownEffect(Board)({ columns, items })

      return [
        contribute(workstreamSources).impl({ name: 'registry', strength: 'default', run: () => Effect.succeed([]) }),
        contribute(backlogList).impl({
          name: 'other',
          run: ({ status }) => {
            const asked = board.items.filter(each => status === undefined || status.includes(each.status))
            return Effect.succeed({ columns: board.columns, items: asked.slice(0, 1000), ...(asked.length > 1000 ? { more: true } : {}) })
          },
        }),
        ...backlogWorkSource,
      ]
    }),
  })

describe('the backlog in the joined work list', () => {
  it.effect('reads whatever board answers `backlog.list`, each item in its column’s name', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([otherBoard([item('aaaa', 'doing', { attention: 'blocked' }), item('bbbb', 'todo')])])
      const { rows, sources } = yield* kernel.invoke(workstreamRows, { source: 'backlog' })
      assert.deepStrictEqual(
        rows.map(row => [row.ref, row.state, row.word, row.attention, row.open?.params]),
        [
          ['b:aaaa', 'active', 'Doing', 'Blocked', { item: 'aaaa' }],
          ['b:bbbb', 'to-do', 'Next up', null, { item: 'bbbb' }],
        ],
      )
      assert.deepStrictEqual(sources, [{ id: 'backlog', title: 'Backlog', state: 'complete', reason: '' }])
    }).pipe(Effect.scoped),
  )

  it.effect('places what is still to do in the board’s manual order, column by column, and nothing else', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        otherBoard([item('aaaa', 'todo', { rank: 2048 }), item('bbbb', 'todo', { rank: 1024 }), item('cccc', 'doing', { rank: 1 })]),
      ])
      const { rows } = yield* kernel.invoke(workstreamRows, { source: 'backlog' })
      assert.deepStrictEqual(
        rows.map(row => [row.id, row.place?.in]),
        [
          ['cccc', undefined],
          ['bbbb', 'backlog:todo'],
          ['aaaa', 'backlog:todo'],
        ],
      )
    }).pipe(Effect.scoped),
  )

  it.effect('keeps every open item of a board too long for one answer, and says there is more', () =>
    Effect.gen(function* () {
      const done = Array.from({ length: 999 }, (_, index) => item(`d${String(100 + index).padStart(4, '0')}`, 'done'))
      const kernel = yield* makeKernel([otherBoard([...done, item('aaaa', 'doing'), item('bbbb', 'todo')])])
      const { rows, sources } = yield* kernel.invoke(workstreamRows, { source: 'backlog' })
      assert.deepStrictEqual(
        rows.slice(0, 2).map(row => row.id),
        ['aaaa', 'bbbb'],
      )
      assert.strictEqual(sources[0]?.state, 'more')
    }).pipe(Effect.scoped),
  )
})
