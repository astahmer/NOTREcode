import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { threadsArchive, threadsDiff, threadsExport, threadsFork, threadsImport, threadsLink, threadsTree } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { agent, alice, createThread, database, send } from './harness.ts'

const textsOf = (messages: ReadonlyArray<{ readonly parts: ReadonlyArray<{ readonly _tag: string; readonly text?: string }> }>) =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' && part.text !== undefined ? [part.text] : [])))

describe('threads.tree', () => {
  it.live('draws forks, imports and linked threads as one pre-order tree from any node', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const root = yield* createThread(kernel, { title: 'Root' })
      yield* Effect.forEach(['one', 'two', 'three'], value => send(kernel, root.id, value))
      const fork = yield* kernel.invoke(threadsFork, { threadId: root.id, atSeq: 2 }).pipe(withInvocation(alice))
      const grandchild = yield* kernel.invoke(threadsFork, { threadId: fork.id }).pipe(withInvocation(alice))
      const delegated = yield* createThread(kernel, { title: 'Subtask' })
      yield* kernel.invoke(threadsLink, { threadId: delegated.id, parentId: root.id, kind: 'delegation' })
      const copy = yield* kernel.invoke(threadsImport, { document: yield* kernel.invoke(threadsExport, { threadId: fork.id }), asNew: true })
      const stranger = yield* createThread(kernel, { title: 'Elsewhere' })

      const fromLeaf = yield* kernel.invoke(threadsTree, { threadId: grandchild.id })
      assert.strictEqual(fromLeaf.rootId, root.id)
      assert.strictEqual(fromLeaf.focusId, grandchild.id)
      assert.isFalse(fromLeaf.truncated)
      const byId = new Map(fromLeaf.nodes.map(node => [node.thread.id, node]))
      const shape = (id: string) => {
        const node = byId.get(id)
        return node === undefined ? null : [node.depth, node.parent?.threadId ?? null, node.parent?.kind ?? null, node.parent?.seq ?? null, node.messages]
      }
      assert.strictEqual(fromLeaf.nodes.length, 5)
      assert.strictEqual(fromLeaf.nodes[0]?.thread.id, root.id)
      assert.deepStrictEqual(shape(root.id), [0, null, null, null, 3])
      assert.deepStrictEqual(shape(fork.id), [1, root.id, 'fork', 2, 2])
      assert.deepStrictEqual(shape(grandchild.id), [2, fork.id, 'fork', 2, 2])
      // The import keeps the fork's `forkedFrom`, but hangs under the thread it was imported from.
      assert.deepStrictEqual(shape(copy.id), [2, fork.id, 'import', null, 2])
      assert.deepStrictEqual(shape(delegated.id), [1, root.id, 'delegation', null, 0])
      const positions = new Map(fromLeaf.nodes.map((node, index) => [node.thread.id, index]))
      for (const [index, node] of fromLeaf.nodes.entries()) {
        if (node.parent === null) continue
        assert.isBelow(positions.get(node.parent.threadId) ?? Infinity, index, 'pre-order: a node follows its parent')
        const subtreeEnd = fromLeaf.nodes.findIndex((other, at) => at > index && other.depth <= node.depth)
        const descendants = fromLeaf.nodes.slice(index + 1, subtreeEnd === -1 ? undefined : subtreeEnd)
        assert.isTrue(
          descendants.every(other => other.depth > node.depth),
          'a subtree is contiguous',
        )
      }
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsTree, { threadId: root.id })).nodes.map(node => node.thread.id),
        fromLeaf.nodes.map(node => node.thread.id),
        'the same tree from the root',
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsTree, { threadId: stranger.id })).nodes.map(node => node.thread.id),
        [stranger.id],
        'an unrelated thread is a tree of one',
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('includes archived branches, stops at the limit and says so', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const root = yield* createThread(kernel, { title: 'Root' })
      const first = yield* kernel.invoke(threadsFork, { threadId: root.id })
      yield* kernel.invoke(threadsFork, { threadId: root.id })
      yield* kernel.invoke(threadsArchive, { thread: first.id })
      const whole = yield* kernel.invoke(threadsTree, { threadId: root.id })
      assert.strictEqual(whole.nodes.length, 3)
      assert.isNotNull(whole.nodes.find(node => node.thread.id === first.id)?.thread.archivedAt, 'the archived fork is listed and marked')
      const capped = yield* kernel.invoke(threadsTree, { threadId: root.id, limit: 2 })
      assert.strictEqual(capped.nodes.length, 2)
      assert.isTrue(capped.truncated)
    }).pipe(Effect.provide(database)),
  )

  it.live('writes the same spans for a tree of two forks and a tree of eight', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const spansOfTree = (forks: number) =>
        Effect.gen(function* () {
          const root = yield* createThread(kernel, { title: `Root of ${forks}` })
          yield* Effect.forEach(Array.from({ length: forks }), () => kernel.invoke(threadsFork, { threadId: root.id }))
          const names: Array<string> = []
          const tracer = Tracer.make({
            span: options => {
              if (!options.name.startsWith('sql')) names.push(options.name)
              return new Tracer.NativeSpan(options)
            },
          })
          const tree = yield* kernel.invoke(threadsTree, { threadId: root.id }).pipe(Effect.withTracer(tracer))
          assert.lengthOf(tree.nodes, forks + 1)

          return names.length
        })

      assert.strictEqual(yield* spansOfTree(8), yield* spansOfTree(2), 'no span per node')
    }).pipe(Effect.provide(database)),
  )

  // Owner 2026-12-17: a root with 297 sub-threads listed none of the running ones: the limit cut the newest children and
  // the thread being read, and kept the 199 oldest.
  it.live('a cut keeps the newest children and the thread it was asked from', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const root = yield* createThread(kernel, { title: 'Root' })
      const children = yield* Effect.forEach(['c1', 'c2', 'c3', 'c4'], title =>
        Effect.gen(function* () {
          const child = yield* createThread(kernel, { title })
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: root.id, kind: 'delegation' })

          return child.id
        }),
      )
      const [c1, , c3, c4] = children
      const fromRoot = yield* kernel.invoke(threadsTree, { threadId: root.id, limit: 3 })
      assert.deepStrictEqual(
        fromRoot.nodes.map(node => node.thread.id),
        [root.id, c3, c4],
      )
      assert.isTrue(fromRoot.truncated)
      const fromOldest = yield* kernel.invoke(threadsTree, { threadId: c1 ?? '', limit: 3 })
      assert.deepStrictEqual(
        fromOldest.nodes.map(node => node.thread.id),
        [root.id, c1, c4],
      )
    }).pipe(Effect.provide(database)),
  )

  // Main-check of 2d7f3c89 listed c4 before c3 there, intermittently: the children shared a millisecond, and the order
  // of a tie fell back to their ids, which are random. A batch delegation makes siblings in one millisecond, and a
  // reader expects the order they were made in, which the row the store already keeps holds.
  it.live('children made in the same millisecond list in the order they were made', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient
      const root = yield* createThread(kernel, { title: 'Root' })
      const titles = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']
      const children = yield* Effect.forEach(titles, title =>
        Effect.gen(function* () {
          const child = yield* createThread(kernel, { title })
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: root.id, kind: 'delegation' })

          return child.id
        }),
      )
      // One millisecond for all eight, written straight to the store as a batch delegation leaves it: only the order
      // they were made in can tell them apart. Eight random ids sorting in that same order is a 1-in-40 320 accident,
      // so a query that falls back to the ids fails this every time.
      yield* sql`UPDATE threads SET created_at = 1_700_000_000_000 WHERE ${sql.in('id', children)}`
      const tree = yield* kernel.invoke(threadsTree, { threadId: root.id })
      assert.deepStrictEqual(
        tree.nodes.map(node => node.thread.id),
        [root.id, ...children],
      )
    }).pipe(Effect.provide(database)),
  )

  // Owner 2026-12-20: a sub-thread's question never reached the root form. Older siblings with sub-threads of their own
  // filled the limit before the walk reached the thread being read, so its parent edge was missing.
  it.live('a cut keeps the thread it was asked from when older siblings have subtrees', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const root = yield* createThread(kernel, { title: 'Root' })
      const delegate = (parentId: string, title: string) =>
        Effect.gen(function* () {
          const child = yield* createThread(kernel, { title })
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId, kind: 'delegation' })

          return child.id
        })
      const c1 = yield* delegate(root.id, 'c1')
      const g1 = yield* delegate(c1, 'g1')
      const c2 = yield* delegate(root.id, 'c2')
      yield* delegate(c2, 'g2')
      const asked = yield* delegate(root.id, 'asked')
      const tree = yield* kernel.invoke(threadsTree, { threadId: asked, limit: 4 })
      assert.deepStrictEqual(
        tree.nodes.map(node => node.thread.id),
        [root.id, c1, g1, asked],
      )
      assert.strictEqual(tree.nodes.at(-1)?.parent?.threadId, root.id)
      assert.isTrue(tree.truncated)
    }).pipe(Effect.provide(database)),
  )

  it.live('threads.link replaces the recorded parent and refuses a cycle or an unknown thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const a = yield* createThread(kernel, { title: 'A' })
      const b = yield* createThread(kernel, { title: 'B' })
      const c = yield* createThread(kernel, { title: 'C' })
      yield* kernel.invoke(threadsLink, { threadId: b.id, parentId: a.id, kind: 'handoff', seq: 4 })
      yield* kernel.invoke(threadsLink, { threadId: c.id, parentId: b.id, kind: 'delegation' })
      const cycle = yield* Effect.flip(kernel.invoke(threadsLink, { threadId: a.id, parentId: c.id, kind: 'handoff' }))
      assert.strictEqual(cycle._tag, 'ThreadLinkCycle')
      const self = yield* Effect.flip(kernel.invoke(threadsLink, { threadId: a.id, parentId: a.id, kind: 'handoff' }))
      assert.strictEqual(self._tag, 'ThreadLinkCycle')
      const missing = yield* Effect.flip(kernel.invoke(threadsLink, { threadId: a.id, parentId: 'nope', kind: 'handoff' }))
      assert.strictEqual(missing._tag, 'ThreadNotFound')
      const invalid = yield* Effect.flip(kernel.invokeEncoded('threads.link', { threadId: a.id, parentId: b.id, kind: 'Bad Kind' }))
      assert.strictEqual(invalid._tag, 'InvalidInput')

      yield* kernel.invoke(threadsLink, { threadId: c.id, parentId: a.id, kind: 'handoff' })
      const tree = yield* kernel.invoke(threadsTree, { threadId: c.id })
      // B and C are siblings created in the same millisecond, so their order falls to the id tie-break.
      assert.deepStrictEqual(
        tree.nodes
          .map(node => [node.thread.title, node.depth, node.parent?.kind ?? null, node.parent?.seq ?? null])
          .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
        [
          ['A', 0, null, null],
          ['B', 1, 'handoff', 4],
          ['C', 1, 'handoff', null],
        ],
      )
      assert.strictEqual(tree.nodes[0]?.thread.title, 'A', 'the root comes first')
    }).pipe(Effect.provide(database)),
  )
})

describe('threads.diff', () => {
  it.live('shows what each branch has after the fork point, with the relation', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const root = yield* createThread(kernel, { title: 'Root' })
      yield* Effect.forEach(['plan', 'try A'], value => send(kernel, root.id, value))
      const branch = yield* kernel.invoke(threadsFork, { threadId: root.id, atSeq: 1 })
      yield* send(kernel, root.id, 'A worked', agent)
      yield* send(kernel, branch.id, 'try B')
      yield* send(kernel, branch.id, 'B worked', agent)

      const toParent = yield* kernel.invoke(threadsDiff, { threadId: branch.id })
      assert.strictEqual(toParent.relation, 'ancestor')
      assert.strictEqual(toParent.common, 1)
      assert.strictEqual(toParent.commonSeq, 1)
      assert.deepStrictEqual(textsOf(toParent.left.messages), ['try B', 'B worked'])
      assert.deepStrictEqual(textsOf(toParent.right.messages), ['try A', 'A worked'])
      assert.deepStrictEqual([toParent.left.after, toParent.right.after], [2, 2])

      const sibling = yield* kernel.invoke(threadsFork, { threadId: root.id, atSeq: 1 })
      yield* send(kernel, sibling.id, 'try C')
      const siblings = yield* kernel.invoke(threadsDiff, { threadId: branch.id, otherThreadId: sibling.id, limit: 1 })
      assert.strictEqual(siblings.relation, 'related')
      assert.deepStrictEqual(textsOf(siblings.left.messages), ['try B'], 'limit caps each side')
      assert.strictEqual(siblings.left.after, 2, 'after still counts every message past the common prefix')
      assert.strictEqual((yield* kernel.invoke(threadsDiff, { threadId: root.id, otherThreadId: branch.id })).relation, 'descendant')

      const rootless = yield* Effect.flip(kernel.invoke(threadsDiff, { threadId: root.id }))
      assert.strictEqual(rootless._tag, 'ThreadHasNoParent')
      const other = yield* createThread(kernel, { title: 'Other' })
      const unrelated = yield* kernel.invoke(threadsDiff, { threadId: root.id, otherThreadId: other.id })
      assert.strictEqual(unrelated.relation, 'unrelated')
      assert.strictEqual(unrelated.common, 0)
    }).pipe(Effect.provide(database)),
  )
})
