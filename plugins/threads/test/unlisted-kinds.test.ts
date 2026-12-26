import { assert, describe, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { threadsFork, threadsLink, threadsList, threadsSearch, threadsTree, threadsUnlistedKinds } from '../src/contracts.ts'
import { threadsCounts, threadsFacts } from '../src/facts-contracts.ts'
import { makeThreadsPlugin } from '../src/index.ts'
import { alice, createThread, database, send, watchThreads } from './harness.ts'

/** A plugin whose threads get no row of their own. */
const quietKind = definePlugin({
  id: 'quiet-kind',
  version: '1.0.0',
  operations: [],
  setup: Effect.succeed([
    contribute(threadsUnlistedKinds).finalize({
      name: 'quiet',
      map: output => Effect.succeed({ kinds: [...output.kinds, 'side-chat'] }),
    }),
  ]),
})

const list = (kernel: KernelShape, input: typeof threadsList.input.Type = {}) =>
  kernel.invoke(threadsList, input).pipe(
    Effect.map(page => page.threads.map(thread => thread.title).toSorted()),
    withInvocation(alice),
  )

const forked = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const main = yield* createThread(kernel, { title: 'Main' })
    yield* send(kernel, main.id, 'hello')
    const side = yield* kernel.invoke(threadsFork, { threadId: main.id, title: 'Side chat', linkKind: 'side-chat' })
    const plain = yield* kernel.invoke(threadsFork, { threadId: main.id })

    return { main, side, plain }
  }).pipe(withInvocation(alice))

const childrenOf = (kernel: KernelShape, thread: string) =>
  kernel.invoke(threadsFacts, { threads: [thread] }).pipe(
    Effect.map(answer => answer.facts[0]?.subagents),
    withInvocation(alice),
  )

describe('threads.unlistedKinds', () => {
  it.live('a fork recorded with a kind a plugin leaves out is in no list and no count, and a read that names it finds it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({}), quietKind])
      const { main, side, plain } = yield* forked(kernel)
      assert.strictEqual(side.title, 'Side chat')
      assert.strictEqual(side.forkedFrom?.threadId, main.id)

      const listed = ['Main', plain.title].toSorted()
      assert.deepStrictEqual(yield* list(kernel), listed)
      const counts = yield* kernel.invoke(threadsCounts, {}).pipe(withInvocation(alice))
      assert.strictEqual(counts.all, 2)
      assert.strictEqual(yield* childrenOf(kernel, main.id), 0)

      assert.deepStrictEqual(yield* list(kernel, { parent: main.id, linkKind: 'side-chat' }), ['Side chat'])
      const tree = yield* kernel.invoke(threadsTree, { threadId: main.id }).pipe(withInvocation(alice))
      assert.include(
        tree.nodes.map(node => node.thread.id),
        side.id,
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('a thread linked with that kind that is no fork stays a row, in the list and in what an open list is told; search finds both', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({}), quietKind])
      const { main, side } = yield* forked(kernel)
      const older = yield* createThread(kernel, { title: 'Older side chat' })
      yield* kernel.invoke(threadsLink, { threadId: older.id, parentId: main.id, kind: 'side-chat' }).pipe(withInvocation(alice))
      assert.include(yield* list(kernel), 'Older side chat')
      assert.strictEqual((yield* kernel.invoke(threadsCounts, {}).pipe(withInvocation(alice))).all, 3)
      assert.strictEqual(yield* childrenOf(kernel, main.id), 1)

      const opened = yield* watchThreads(kernel, {})
      yield* send(kernel, older.id, 'still here').pipe(withInvocation(alice))
      const event = yield* opened.next
      assert.strictEqual(event._tag === 'Upserted' ? event.thread.id : undefined, older.id)

      const { hits } = yield* kernel.invoke(threadsSearch, { query: 'side chat' }).pipe(withInvocation(alice))
      assert.sameMembers(
        hits.map(hit => hit.thread.id),
        [side.id, older.id],
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('an open list is told of the thread and its ordinary fork, never of the one left out', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({}), quietKind])
      const opened = yield* watchThreads(kernel, {})
      assert.strictEqual(opened.first._tag, 'Snapshot')
      const { side, plain } = yield* forked(kernel)
      const told: Array<string> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- reads the stream in order
      while (!told.includes(plain.id)) {
        const event = yield* opened.next
        if (event._tag === 'Upserted') told.push(event.thread.id)
      }
      assert.notInclude(told, side.id)

      const again = yield* watchThreads(kernel, {})
      assert.deepStrictEqual(again.first._tag === 'Snapshot' ? again.first.threads.map(thread => thread.id).includes(side.id) : undefined, false)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('without the plugin the same thread is an ordinary row under its parent', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({})])
      const { main } = yield* forked(kernel)
      assert.include(yield* list(kernel), 'Side chat')
      assert.strictEqual(yield* childrenOf(kernel, main.id), 1)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
