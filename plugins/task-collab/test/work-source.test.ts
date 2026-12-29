import { assert, describe, it } from '@effect/vitest'
import { backlogCreate, backlogList } from '@notrecode/backlog'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { workstreamPlugin } from '@notrecode/workstream'
import { workstreamRows, workstreamSources } from '@notrecode/workstream/sources'
import { Effect, Queue, Stream } from 'effect'
import { tasksCancel, tasksClaim, tasksList, tasksPublish, tasksWatch } from '../src/contracts.ts'
import { agent, as, session } from './session.ts'

const publish = Effect.gen(function* () {
  const kernel = yield* Kernel
  const item = yield* kernel.invoke(backlogCreate, { title: 'Ship the parser' })
  yield* kernel.invoke(tasksPublish, { item: `b:${item.id}`, maxContributors: 3, verification: { _tag: 'Command', command: 'true' } })

  return item
})

describe('shared tasks in the joined work list', () => {
  it.live(
    'a published item is one row with its task under it; a claim is told to who watches, and changes the line',
    () =>
      session(
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const heard = yield* Queue.unbounded<string>()
            yield* kernel.stream(tasksWatch, {}).pipe(
              Stream.runForEach(change => Queue.offer(heard, change._tag === 'Changed' ? change.id : 'subscribed')),
              Effect.forkScoped,
            )
            assert.strictEqual(yield* Queue.take(heard), 'subscribed')
            const item = yield* publish
            assert.strictEqual(yield* Queue.take(heard), item.id)
            const read = Effect.map(kernel.invoke(workstreamRows, {}), joined =>
              joined.rows.filter(row => row.title === 'Ship the parser').map(row => [row.source, row.lines.map(line => line.text)]),
            )
            assert.deepStrictEqual(yield* read, [['backlog', ['Shared task · open, nobody has it yet']]])

            yield* kernel.invoke(tasksClaim, { task: item.id }).pipe(as(agent('alpha')))
            assert.strictEqual(yield* Queue.take(heard), item.id)
            assert.deepStrictEqual(yield* read, [['backlog', ['Shared task · 1 of 3 agents']]])

            yield* kernel.invoke(tasksCancel, { task: item.id, confirm: true })
            assert.deepStrictEqual(yield* read, [['backlog', []]], 'a cancelled task says nothing')
          }),
        [workstreamPlugin()],
      ),
    // Boots the local runtime (SQLite, every built-in).
    15_000,
  )

  it.live(
    'the line of a task whose row is not in the answer carries no title',
    () =>
      session(
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* publish
            const joined = yield* kernel.invoke(workstreamRows, {})
            assert.notInclude(JSON.stringify(joined), 'Ship the parser')
            assert.strictEqual(joined.unplaced.length, 1)
          }),
        [
          workstreamPlugin(),
          definePlugin({
            id: 'narrow',
            version: '1.0.0',
            setup: Effect.succeed([contribute(backlogList).finalize({ name: 'none', map: board => Effect.succeed({ ...board, items: [] }) })]),
          }),
        ],
      ),
    15_000,
  )

  it.live(
    'tasks that never answer leave the backlog’s rows readable, and are named as not read',
    () =>
      session(
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* publish
            const tasks = yield* kernel.invoke(workstreamRows, { source: 'task-collab', waitMs: 10 })
            assert.strictEqual(tasks.sources[0]?.state, 'failed')
            const backlog = yield* kernel.invoke(workstreamRows, { source: 'backlog' })
            assert.deepStrictEqual(
              backlog.rows.map(row => row.title),
              ['Ship the parser'],
            )
          }),
        [
          workstreamPlugin(),
          definePlugin({
            id: 'stuck',
            version: '1.0.0',
            setup: Effect.succeed([contribute(tasksList).around({ name: 'stuck', wrap: () => () => Effect.never })]),
          }),
        ],
      ),
    15_000,
  )

  it.live(
    'without workstream both plugins still work and put nothing anywhere',
    () =>
      session(() =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* publish
          assert.strictEqual((yield* kernel.invoke(tasksList, {})).length, 1)
          assert.strictEqual((yield* Effect.exit(kernel.invoke(workstreamSources, {})))._tag, 'Failure')
        }),
      ),
    15_000,
  )
})
