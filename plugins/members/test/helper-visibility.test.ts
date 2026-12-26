import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import {
  messagesList,
  messagesSend,
  messagesWatch,
  threadsCreate,
  threadsFork,
  threadsGet,
  threadsLink,
  threadsList,
  threadsSearch,
} from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  membersAdd,
  orgsCreate,
  orgsProjectsAdd,
  orgsRulesSet,
  threadsApprovalsSet,
  threadsKeepPrivate,
  threadsShare,
  threadsUnshare,
} from '../src/contracts.ts'
import { alice, bob, carol, createThread, database, membersKernel, open, root, send, text } from './harness.ts'

/** An organization with two members: `alice` makes the thread; `bob` is in the organization, `carol` is not. */
const team = (options: Parameters<typeof membersKernel>[0] = {}) =>
  Effect.gen(function* () {
    const kernel = yield* membersKernel(options)
    yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
    for (const participant of ['alice', 'bob']) yield* kernel.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
    const main = yield* createThread(kernel, alice, 'Salary plan')
    yield* send(kernel, main.id, alice, 'the plan')

    return { kernel, main: main.id }
  })

/** A thread the agent of `who` starts for `parent`, as a subagent's or a delegated one is: created, linked, then written to. */
const helper = (kernel: KernelShape, input: { readonly who: Invocation; readonly parent: string; readonly kind: string }) =>
  Effect.gen(function* () {
    const made = yield* kernel.invoke(threadsCreate, { title: 'Read the plan' })
    yield* kernel.invoke(threadsLink, { threadId: made.id, parentId: input.parent, kind: input.kind })
    yield* kernel.invoke(messagesSend, { thread: made.id, parts: [text('the plan, read')] })

    return made.id
  }).pipe(
    withInvocation({
      ...input.who,
      participant: { id: 'agent:claude', kind: 'agent', onBehalfOf: input.who.participant },
      scope: { thread: input.parent },
    }),
  )

/** What `who` reaches of a thread, by every way that names it or lists it. */
const reaches = (kernel: KernelShape, input: { readonly who: Invocation; readonly thread: string }) =>
  Effect.gen(function* () {
    const { thread } = input
    const listed = yield* Effect.orElseSucceed(kernel.invoke(threadsList, { limit: 200 }), () => ({ threads: [] }))
    const found = yield* Effect.orElseSucceed(kernel.invoke(threadsSearch, { query: 'plan' }), () => ({ hits: [] }))
    const direct = yield* Effect.exit(kernel.invoke(threadsGet, { thread }))
    const read = yield* Effect.exit(kernel.invoke(messagesList, { thread }))
    const wrote = yield* Effect.exit(kernel.invoke(messagesSend, { thread, parts: [text('hello')] }))

    return {
      listed: listed.threads.some(each => each.id === thread),
      found: found.hits.some(hit => hit.thread.id === thread),
      direct: Exit.isSuccess(direct),
      read: Exit.isSuccess(read),
      wrote: Exit.isSuccess(wrote),
    }
  }).pipe(withInvocation(input.who))

const nothing = { listed: false, found: false, direct: false, read: false, wrote: false }
const everything = { listed: true, found: true, direct: true, read: true, wrote: true }
const guest: Invocation = { ...carol, participant: { id: 'guest:inv_a:1', kind: 'human' } }

describe('who reaches a helper thread', () => {
  for (const kind of ['subagent', 'delegation', 'handoff'])
    it.effect(`${kind}: as private as the thread it belongs to, further down too, and it follows a later change`, () =>
      Effect.gen(function* () {
        const { kernel, main } = yield* team()
        const first = yield* helper(kernel, { who: alice, parent: main, kind })
        const below = yield* helper(kernel, { who: alice, parent: first, kind })
        for (const thread of [first, below]) assert.deepStrictEqual(yield* reaches(kernel, { who: bob, thread }), everything, 'open while its thread is')

        yield* kernel.invoke(threadsUnshare, { thread: main }).pipe(withInvocation(alice))
        const later = yield* helper(kernel, { who: alice, parent: main, kind })
        for (const thread of [first, below, later]) {
          assert.deepStrictEqual(yield* reaches(kernel, { who: bob, thread }), nothing)
          assert.deepStrictEqual(yield* reaches(kernel, { who: alice, thread }), everything, 'the person it works for keeps it')
        }

        yield* kernel.invoke(threadsShare, { thread: main }).pipe(withInvocation(alice))
        for (const thread of [first, below, later])
          assert.deepStrictEqual(yield* reaches(kernel, { who: bob, thread }), everything, 'open again with its thread')
      }).pipe(Effect.provide(database)),
    )

  it.effect('a helper read before it was linked, or linked under another thread, goes by the thread it belongs to now', () =>
    Effect.gen(function* () {
      const { kernel, main } = yield* team()
      yield* kernel.invoke(threadsUnshare, { thread: main }).pipe(withInvocation(alice))
      const open = yield* createThread(kernel, alice, 'Open plan')
      const made = yield* createThread(kernel, root, 'A plan of its own')
      const below = yield* createThread(kernel, root, 'A plan below it')
      const link = (threadId: string, parentId: string) => kernel.invoke(threadsLink, { threadId, parentId, kind: 'delegation' }).pipe(withInvocation(root))
      yield* link(below.id, made.id)
      for (const thread of [made.id, below.id]) assert.isTrue((yield* reaches(kernel, { who: bob, thread })).read)
      yield* link(made.id, main)
      for (const thread of [made.id, below.id]) assert.isFalse((yield* reaches(kernel, { who: bob, thread })).read)
      yield* link(made.id, open.id)
      for (const thread of [made.id, below.id]) assert.isTrue((yield* reaches(kernel, { who: bob, thread })).read)
    }).pipe(Effect.provide(database)),
  )

  it.effect('an invitation to a thread opens none of its helpers: not to a member without one, a person outside, or a guest', () =>
    Effect.gen(function* () {
      const { kernel, main } = yield* team()
      yield* kernel.invoke(threadsUnshare, { thread: main }).pipe(withInvocation(alice))
      const thread = yield* helper(kernel, { who: alice, parent: main, kind: 'subagent' })
      for (const who of [bob, carol, guest]) assert.deepStrictEqual(yield* reaches(kernel, { who, thread }), nothing, who.participant.id)
      for (const invited of ['carol', 'guest:inv_a:*'])
        yield* kernel.invoke(threadsShare, { thread: main, with: invited, rights: ['read', 'queue'] }).pipe(withInvocation(alice))
      for (const who of [bob, carol, guest]) assert.deepStrictEqual(yield* reaches(kernel, { who, thread }), nothing, who.participant.id)
    }).pipe(Effect.provide(database)),
  )

  it.effect("a project rule shares the project's new threads, not the helpers of one kept private", () =>
    Effect.gen(function* () {
      const { kernel } = yield* team()
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'api' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsCreate, { id: 'backend', name: 'Backend' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'backend', participant: 'carol', role: 'member' }).pipe(withInvocation(root))
      yield* TestClock.setTime(1_000)
      yield* kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'viewer', confirm: true }).pipe(withInvocation(root))
      yield* TestClock.adjust(1_000)
      const create = (title: string) => kernel.invoke(threadsCreate, { title, project: 'api' }).pipe(withInvocation(alice))
      const [kept, shared] = [yield* create('A plan kept private'), yield* create('A plan the team reads')]
      yield* kernel.invoke(threadsKeepPrivate, { thread: kept.id }).pipe(withInvocation(alice))
      const [ofKept, ofShared] = [yield* create('Read the kept plan'), yield* create('Read the shared plan')]
      const link = (threadId: string, parentId: string) => kernel.invoke(threadsLink, { threadId, parentId, kind: 'subagent' }).pipe(withInvocation(alice))
      yield* link(ofKept.id, kept.id)
      yield* link(ofShared.id, shared.id)
      assert.deepStrictEqual(yield* reaches(kernel, { who: carol, thread: ofKept.id }), nothing)
      assert.isTrue((yield* reaches(kernel, { who: carol, thread: ofShared.id })).read)
    }).pipe(Effect.provide(database)),
  )

  it.effect('an open feed of a helper ends when the thread it belongs to is made private, or when it moves under one that is', () =>
    Effect.gen(function* () {
      const { kernel, main } = yield* team()
      const elsewhere = yield* createThread(kernel, alice, 'A plan kept private')
      yield* kernel.invoke(threadsUnshare, { thread: elsewhere.id }).pipe(withInvocation(alice))
      const first = yield* helper(kernel, { who: alice, parent: main, kind: 'subagent' })
      const moved = yield* helper(kernel, { who: alice, parent: main, kind: 'delegation' })
      const [ofFirst, ofMoved] = [
        yield* open(kernel.stream(messagesWatch, { thread: first }), bob),
        yield* open(kernel.stream(messagesWatch, { thread: moved }), bob),
      ]
      for (const feed of [ofFirst, ofMoved]) yield* feed.take
      yield* kernel.invoke(threadsLink, { threadId: moved, parentId: elsewhere.id, kind: 'delegation' }).pipe(withInvocation(alice))
      assert.include(JSON.stringify(yield* Effect.flip(Effect.forever(ofMoved.take))), 'OperationDenied')
      yield* kernel.invoke(threadsUnshare, { thread: main }).pipe(withInvocation(alice))
      assert.include(JSON.stringify(yield* Effect.flip(Effect.forever(ofFirst.take))), 'OperationDenied')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a helper whose way up is not known in full counts as private: it breaks off, or is longer than one read follows', () =>
    Effect.gen(function* () {
      const { kernel, main } = yield* team()
      const sql = yield* SqlClient.SqlClient
      yield* kernel.invoke(threadsUnshare, { thread: main }).pipe(withInvocation(alice))
      const [broken, far] = [
        yield* helper(kernel, { who: alice, parent: main, kind: 'subagent' }),
        yield* helper(kernel, { who: alice, parent: main, kind: 'subagent' }),
      ]
      yield* sql`UPDATE thread_links SET parent_thread = 'nothing-known' WHERE thread_id = ${broken}`
      // 1,200 deleted threads between it and the private one.
      yield* sql`WITH RECURSIVE steps(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM steps WHERE n < 1200)
        INSERT INTO thread_parents_kept (thread_id, parent_thread, kind)
        SELECT 'deleted-' || n, CASE WHEN n = 1200 THEN ${main} ELSE 'deleted-' || (n + 1) END, 'subagent' FROM steps`
      yield* sql`UPDATE thread_links SET parent_thread = 'deleted-1' WHERE thread_id = ${far}`
      // Any change of access reads the way up again.
      yield* kernel.invoke(threadsUnshare, { thread: main }).pipe(withInvocation(alice))
      for (const thread of [broken, far]) {
        for (const who of [bob, carol, guest]) assert.deepStrictEqual(yield* reaches(kernel, { who, thread }), nothing, who.participant.id)
        const refused = yield* Effect.flip(kernel.invoke(threadsFork, { threadId: thread }).pipe(withInvocation(bob)))
        assert.strictEqual(refused._tag, 'OperationDenied')
        assert.isTrue((yield* reaches(kernel, { who: root, thread })).read, 'an owner still reads it')
      }

      yield* kernel.invoke(threadsShare, { thread: broken }).pipe(withInvocation(root))
      assert.isTrue((yield* reaches(kernel, { who: bob, thread: broken })).read, 'somebody shared it')
    }).pipe(Effect.provide(database)),
  )
})

describe('a thread nobody chose for, where threads are private', () => {
  it.effect('stays private when one person is invited or its approvals are set, and opens when it is shared', () =>
    Effect.gen(function* () {
      const { kernel, main } = yield* team({ defaultVisibility: 'private' })
      assert.deepStrictEqual(yield* reaches(kernel, { who: bob, thread: main }), nothing)
      yield* kernel.invoke(threadsShare, { thread: main, with: 'guest:inv_a:*', rights: ['read'] }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* reaches(kernel, { who: bob, thread: main }), nothing, 'after an invitation')
      assert.isTrue((yield* reaches(kernel, { who: guest, thread: main })).read, 'who was invited reads it')

      const other = yield* createThread(kernel, alice, 'Another plan')
      yield* kernel.invoke(threadsApprovalsSet, { thread: other.id, policy: 'everyone' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* reaches(kernel, { who: bob, thread: other.id }), nothing, 'after its approvals were set')

      yield* kernel.invoke(threadsShare, { thread: main }).pipe(withInvocation(alice))
      assert.isTrue((yield* reaches(kernel, { who: bob, thread: main })).read)
    }).pipe(Effect.provide(database)),
  )
})
