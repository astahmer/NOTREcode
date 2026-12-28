import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { StartedBy, type Thread, threadsArchive, threadsCreate, threadsLink, threadsList, threadsSearch } from '../src/contracts.ts'
import { threadsCounts } from '../src/facts-contracts.ts'
import { makeThreadsPlugin, threadsPlugin } from '../src/index.ts'
import { agent, alice, bob, database, send } from './harness.ts'

/** A peer installation's own alice: the same id as the local one, another person (PR #82 review). */
const peerAlice: Invocation = {
  participant: { id: 'alice', kind: 'human', installation: 'did:key:z6MkPeer' },
  scope: {},
  correlationId: 'corr-peer-alice',
}

const create = (kernel: KernelShape, title: string, as: Invocation) => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(as))

const titles = (page: { readonly threads: ReadonlyArray<Thread> }) => page.threads.map(thread => thread.title).sort()

/** Every page through `next`, one row each: a filter applied after the page cut would skip or repeat rows. */
const walk = (kernel: KernelShape, startedBy: (typeof threadsList.input.Type)['startedBy']) =>
  Effect.gen(function* () {
    const seen: Array<string> = []
    let cursor: string | null = null
    do {
      const page: { readonly threads: ReadonlyArray<Thread>; readonly next: string | null } = yield* kernel.invoke(threadsList, {
        limit: 1,
        ...(startedBy === undefined ? {} : { startedBy }),
        ...(cursor === null ? {} : { cursor }),
      })
      seen.push(...page.threads.map(thread => thread.title))
      cursor = page.next
    } while (cursor !== null)

    return seen.sort()
  })

describe('threads.list startedBy (multiplayer M77)', () => {
  it.effect('keeps only the threads the named creators started, a peer’s alice apart from the local one, across pages', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      yield* create(kernel, 'alice one', alice)
      yield* create(kernel, 'bob one', bob)
      yield* create(kernel, 'alice two', alice)
      yield* create(kernel, 'peer alice', peerAlice)
      yield* create(kernel, 'agent one', agent)

      assert.deepStrictEqual(titles(yield* kernel.invoke(threadsList, {})), ['agent one', 'alice one', 'alice two', 'bob one', 'peer alice'])
      assert.deepStrictEqual(titles(yield* kernel.invoke(threadsList, { startedBy: [{ id: 'alice' }] })), ['alice one', 'alice two'])
      assert.deepStrictEqual(
        titles(yield* kernel.invoke(threadsList, { startedBy: [{ id: 'alice', installation: null }] })),
        ['alice one', 'alice two'],
        'null names this installation, as absent does',
      )
      assert.deepStrictEqual(titles(yield* kernel.invoke(threadsList, { startedBy: [{ id: 'alice', installation: 'did:key:z6MkPeer' }] })), ['peer alice'])
      assert.deepStrictEqual(titles(yield* kernel.invoke(threadsList, { startedBy: [{ id: 'bob' }, { id: 'claude' }] })), ['agent one', 'bob one'])
      assert.deepStrictEqual(titles(yield* kernel.invoke(threadsList, { startedBy: [] })), [], 'an empty list keeps nobody')

      assert.deepStrictEqual(yield* walk(kernel, [{ id: 'alice' }]), ['alice one', 'alice two'], 'pages hold only kept rows and end with them')
      assert.deepStrictEqual(yield* walk(kernel, [{ id: 'alice' }, { id: 'claude' }]), ['agent one', 'alice one', 'alice two'])
    }).pipe(Effect.provide(database)),
  )
})

describe('threads.list startedBy with roots', () => {
  it.effect('a thread under a parent somebody else started is a root of its creator’s list, and stays under it in a list of both', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const parent = yield* create(kernel, 'alice parent', alice)
      const child = yield* create(kernel, 'bob child', bob)
      const own = yield* create(kernel, 'bob grandchild', bob)
      yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent.id, kind: 'subagent' })
      yield* kernel.invoke(threadsLink, { threadId: own.id, parentId: child.id, kind: 'subagent' })
      for (const rootsPerProject of [false, true]) {
        const roots = (startedBy: (typeof threadsList.input.Type)['startedBy']) =>
          Effect.map(kernel.invoke(threadsList, { roots: true, rootsPerProject, ...(startedBy === undefined ? {} : { startedBy }) }), titles)
        assert.deepStrictEqual(yield* roots([{ id: 'bob' }]), ['bob child'], 'the grandchild is under the child, which is on the page')
        assert.deepStrictEqual(yield* roots([{ id: 'alice' }, { id: 'bob' }]), ['alice parent'])
        assert.deepStrictEqual(yield* roots(undefined), ['alice parent'])
      }
    }).pipe(Effect.provide(database)),
  )
})

// The thread list counts and searches the creators it lists (M77 follow-up): the same rule as `threads.list`, in the query.
describe('threads.counts and threads.search startedBy (multiplayer M77)', () => {
  it.effect('count only the threads the named creators started, a peer’s alice apart from the local one', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const archived = yield* create(kernel, 'alice archived', alice)
      yield* kernel.invoke(threadsArchive, { thread: archived.id }).pipe(withInvocation(alice))
      // A section holds the threads with a message: an empty one is a draft.
      for (const [title, by] of [
        ['alice one', alice],
        ['bob one', bob],
        ['bob two', bob],
        ['peer alice', peerAlice],
      ] as const) {
        const thread = yield* create(kernel, title, by)
        yield* send(kernel, thread.id, `hello from ${title}`)
      }
      const counts = (startedBy?: (typeof threadsCounts.input.Type)['startedBy']) =>
        kernel.invoke(threadsCounts, startedBy === undefined ? {} : { startedBy }).pipe(withInvocation(alice))

      const every = yield* counts()
      assert.deepStrictEqual([every.all, every.archived, every.sections.idle], [4, 1, 4])
      const alices = yield* counts([{ id: 'alice' }])
      assert.deepStrictEqual([alices.all, alices.archived, alices.sections.idle], [1, 1, 1], 'the local alice only: the peer’s is another person')
      const bobs = yield* counts([{ id: 'bob', installation: null }])
      assert.deepStrictEqual([bobs.all, bobs.archived, bobs.sections.idle], [2, 0, 2])
      const peers = yield* counts([{ id: 'alice', installation: 'did:key:z6MkPeer' }])
      assert.deepStrictEqual([peers.all, peers.sections.idle], [1, 1])
      const nobody = yield* counts([])
      assert.deepStrictEqual([nobody.all, nobody.archived, nobody.sections.idle], [0, 0, 0], 'an empty list counts nobody')
    }).pipe(Effect.provide(database)),
  )

  const searches = (kernel: KernelShape) =>
    Effect.gen(function* () {
      const aliceThreads = [yield* create(kernel, 'login alice one', alice), yield* create(kernel, 'login alice two', alice)]
      const bobs = yield* create(kernel, 'login bob', bob)
      yield* send(kernel, bobs.id, 'the login form again', bob)
      // Newer than bob's: with no narrowing they fill a one-hit page before his is read.
      for (const each of aliceThreads) yield* send(kernel, each.id, 'login still broken')
      const hits = (input: Omit<typeof threadsSearch.input.Type, 'query'>, query = 'login') =>
        Effect.map(kernel.invoke(threadsSearch, { query, ...input }), result => result.hits.map(hit => hit.thread.title).sort())

      assert.deepStrictEqual(yield* hits({}), ['login alice one', 'login alice two', 'login bob'])
      assert.deepStrictEqual(yield* hits({ startedBy: [{ id: 'alice' }] }), ['login alice one', 'login alice two'])
      assert.deepStrictEqual(yield* hits({ startedBy: [{ id: 'bob' }], limit: 1 }), ['login bob'], 'narrowed before the limit cuts the hits')
      assert.deepStrictEqual(yield* hits({ startedBy: [{ id: 'bob', installation: 'did:key:z6MkPeer' }] }), [], 'a peer’s bob is not ours')
      assert.deepStrictEqual(yield* hits({ startedBy: [] }), [])
      // A pasted id names one thread: it leads only when its creator is one of those asked for.
      assert.deepStrictEqual(yield* hits({ startedBy: [{ id: 'alice' }] }, bobs.id), [])
      assert.deepStrictEqual(yield* hits({ startedBy: [{ id: 'bob' }] }, bobs.id), ['login bob'])
    })

  it.effect('search only the threads the named creators started, before the limit, with full-text search', () =>
    Effect.gen(function* () {
      yield* searches(yield* makeKernelWithBus([threadsPlugin]))
    }).pipe(Effect.provide(database)),
  )

  it.effect('search only the threads the named creators started, before the limit, with the LIKE fallback', () =>
    Effect.gen(function* () {
      yield* searches(yield* makeKernelWithBus([makeThreadsPlugin({ search: 'like' })]))
    }).pipe(Effect.provide(database)),
  )
})

describe('StartedBy.keeps', () => {
  const local = { id: 'alice', kind: 'human', installation: null } as const
  const peer = { id: 'alice', kind: 'human', installation: 'did:key:z6MkPeer' } as const

  it('matches id and installation, absent installation meaning this one', () => {
    assert.isTrue(StartedBy.keeps(local, undefined))
    assert.isTrue(StartedBy.keeps(local, [{ id: 'alice' }]))
    assert.isFalse(StartedBy.keeps(peer, [{ id: 'alice' }]))
    assert.isTrue(StartedBy.keeps(peer, [{ id: 'alice', installation: 'did:key:z6MkPeer' }]))
    assert.isFalse(StartedBy.keeps(local, []))
  })

  it('reads a row another installation hosts in its owner’s frame: its local creator is the owner’s person, ours is ours', () => {
    const frame = { owner: 'did:key:z6MkPeer', self: 'did:key:z6MkSelf' }
    // The owner's own alice wrote `installation: null` on its side: here she is the peer's alice, not ours.
    assert.isFalse(StartedBy.keeps(local, [{ id: 'alice' }], frame))
    assert.isTrue(StartedBy.keeps(local, [{ id: 'alice', installation: 'did:key:z6MkPeer' }], frame))
    // A thread our alice started on the owner's installation carries our did there: it is hers here.
    assert.isTrue(StartedBy.keeps({ ...local, installation: 'did:key:z6MkSelf' }, [{ id: 'alice' }], frame))
  })
})

// `@me` names the caller (M77 follow-up): `notre threads list --started-by '["@me"]'` and the page's Me send it as is, and
// the server reads it as the calling participant with its installation, once, before any plugin narrows by it.
describe('startedBy @me (multiplayer M77)', () => {
  it.effect('reads as the caller on list, search and counts: a peer’s alice is their own me', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      for (const [title, by] of [
        ['mine one', alice],
        ['mine two', alice],
        ['bob one', bob],
        ['peer mine', peerAlice],
      ] as const) {
        const thread = yield* create(kernel, title, by)
        yield* send(kernel, thread.id, `mine: ${title}`, by)
      }
      const listed = (as: Invocation) => Effect.map(kernel.invoke(threadsList, { startedBy: ['@me'] }).pipe(withInvocation(as)), titles)
      const found = (as: Invocation) =>
        Effect.map(kernel.invoke(threadsSearch, { query: 'mine', startedBy: ['@me'] }).pipe(withInvocation(as)), output =>
          output.hits.map(hit => hit.thread.title).sort(),
        )
      const counted = (as: Invocation) => Effect.map(kernel.invoke(threadsCounts, { startedBy: ['@me'] }).pipe(withInvocation(as)), counts => counts.all)

      assert.deepStrictEqual(yield* listed(alice), ['mine one', 'mine two'])
      assert.deepStrictEqual(yield* listed(peerAlice), ['peer mine'], 'the peer’s alice is herself, not the local one')
      assert.deepStrictEqual(yield* listed(bob), ['bob one'])
      assert.deepStrictEqual(yield* found(alice), ['mine one', 'mine two'])
      assert.deepStrictEqual(yield* found(peerAlice), ['peer mine'])
      assert.deepStrictEqual([yield* counted(alice), yield* counted(bob)], [2, 1])
      assert.deepStrictEqual(
        titles(yield* kernel.invoke(threadsList, { startedBy: ['@me', { id: 'bob' }] }).pipe(withInvocation(alice))),
        ['bob one', 'mine one', 'mine two'],
        'me beside a named creator',
      )
    }).pipe(Effect.provide(database)),
  )

  it('keeps nothing for an @me no caller resolved', () => {
    assert.isFalse(StartedBy.keeps({ id: '@me', kind: 'human', installation: null }, ['@me']))
    assert.isTrue(StartedBy.keeps({ id: 'alice', kind: 'human', installation: null }, ['@me', { id: 'alice' }]))
  })
})

// The creator filter reads an index (M77 follow-up): a person's own threads out of thousands without a scan of each row's
// JSON. The statements are the store's own, recorded as they run, so the index matches exactly what the clause reads.
describe('startedBy reads the threads_by_creator index', () => {
  it.effect('in the list page and in the counts, under either name the row goes by', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient
      yield* create(kernel, 'alice one', alice)
      const statements: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text' && typeof value === 'string' && value.includes("'$.installation'")) statements.push(value)
            attribute(key, value)
          }
          return span
        },
      })
      const startedBy = [{ id: 'alice' }]
      yield* kernel.invoke(threadsList, { startedBy }).pipe(withInvocation(alice), Effect.provideService(Tracer.Tracer, recording))
      yield* kernel.invoke(threadsCounts, { startedBy }).pipe(withInvocation(alice), Effect.provideService(Tracer.Tracer, recording))
      assert.isAtLeast(statements.length, 3, 'the page, the counts and the placements')

      for (const statement of statements) {
        // The planner picks an index by the shape of the query, not the values bound: any will do.
        const parameters = Array.from({ length: statement.split('?').length - 1 }, () => null)
        const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, parameters)
        const details = plan.map(step => step.detail)
        assert.isTrue(
          details.some(detail => detail.includes('USING INDEX threads_by_creator')),
          `${statement}\n${details.join('\n')}`,
        )
      }
    }).pipe(Effect.provide(database)),
  )
})
