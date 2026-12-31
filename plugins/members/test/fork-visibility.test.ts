import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import {
  messagesList,
  messagesSend,
  threadsArchive,
  threadsFork,
  threadsGet,
  threadsList,
  threadsDelete,
  threadsSearch,
  threadsTitles,
} from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { alice, bob, carol, createThread, database, membersKernel, root, send, text } from './harness.ts'

/** An organization with two members: `alice` makes the threads, `bob` reads what is shared with everyone in it. */
const team = Effect.gen(function* () {
  const kernel = yield* membersKernel()
  yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
  for (const participant of ['alice', 'bob']) yield* kernel.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
  const source = yield* createThread(kernel, alice, 'Salary plan')
  yield* send(kernel, source.id, alice, 'the plan')

  return { kernel, source: source.id }
})

/** What `bob` reaches of a thread, by every way that names it or lists it. */
const bobReaches = (kernel: KernelShape, thread: string) =>
  Effect.gen(function* () {
    const listed = yield* kernel.invoke(threadsList, { limit: 200, linkKind: 'side-chat' })
    const plain = yield* kernel.invoke(threadsList, { limit: 200 })
    const found = yield* kernel.invoke(threadsSearch, { query: 'plan' })
    const titles = yield* kernel.invoke(threadsTitles, { threads: [thread] })
    const direct = yield* Effect.exit(kernel.invoke(threadsGet, { thread }))
    const read = yield* Effect.exit(kernel.invoke(messagesList, { thread }))
    const wrote = yield* Effect.exit(kernel.invoke(messagesSend, { thread, parts: [text('hello')] }))

    return {
      listed: [...listed.threads, ...plain.threads].some(each => each.id === thread),
      found: found.hits.some(hit => hit.thread.id === thread),
      titled: titles.threads.length > 0,
      direct: Exit.isSuccess(direct),
      read: Exit.isSuccess(read),
      wrote: Exit.isSuccess(wrote),
    }
  }).pipe(withInvocation(bob))

const nothing = { listed: false, found: false, titled: false, direct: false, read: false, wrote: false }

describe('who reaches a fork', () => {
  for (const linkKind of [undefined, 'side-chat'] as const)
    it.effect(`${linkKind ?? 'a plain fork'}: as private as the thread it came from, now and later`, () =>
      Effect.gen(function* () {
        const { kernel, source } = yield* team
        const fork = yield* kernel.invoke(threadsFork, { threadId: source, ...(linkKind === undefined ? {} : { linkKind }) }).pipe(withInvocation(alice))
        assert.isTrue((yield* bobReaches(kernel, fork.id)).read, 'a thread open to the organization has forks open to it')

        yield* kernel.invoke(threadsUnshare, { thread: source }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* bobReaches(kernel, fork.id), nothing)
        assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: fork.id }).pipe(withInvocation(alice))).id, fork.id, 'who made it keeps it')
        const later = yield* kernel.invoke(threadsFork, { threadId: fork.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* bobReaches(kernel, later.id), nothing, 'a fork of the fork')
      }).pipe(Effect.provide(database)),
    )

  it.effect('sharing a fork by its own choice opens that fork alone, and a share with one person opens it to nobody else', () =>
    Effect.gen(function* () {
      const { kernel, source } = yield* team
      yield* kernel.invoke(threadsUnshare, { thread: source }).pipe(withInvocation(alice))
      const fork = yield* kernel.invoke(threadsFork, { threadId: source }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsShare, { thread: fork.id, with: 'carol' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* bobReaches(kernel, fork.id), nothing)
      yield* kernel.invoke(threadsShare, { thread: fork.id }).pipe(withInvocation(alice))
      assert.isTrue((yield* bobReaches(kernel, fork.id)).read)
      assert.deepStrictEqual(yield* bobReaches(kernel, source), nothing)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a fork its maker could not open is refused before it is made', () =>
    Effect.gen(function* () {
      const { kernel, source } = yield* team
      const all = kernel.invoke(threadsList, { limit: 200 }).pipe(
        withInvocation(root),
        Effect.map(page => page.threads.map(thread => thread.id)),
      )
      const guest: Invocation = { ...carol, participant: { id: 'guest:inv_a:1', kind: 'human' } }
      for (const [who, invited] of [
        [carol, 'carol'],
        [guest, 'guest:inv_a:*'],
      ] as const) {
        yield* kernel.invoke(threadsShare, { thread: source, with: invited, rights: ['read', 'queue'] }).pipe(withInvocation(alice))
        assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: source }).pipe(withInvocation(who))).id, source)
        const forked = yield* Effect.exit(kernel.invoke(threadsFork, { threadId: source }).pipe(withInvocation(who)))
        assert.include(Exit.isSuccess(forked) ? 'it went through' : JSON.stringify(forked.cause), 'so none was made', invited)
        assert.deepStrictEqual(yield* all, [source], invited)
      }

      yield* kernel.invoke(threadsUnshare, { thread: source }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsShare, { thread: source, with: 'bob', rights: ['read'] }).pipe(withInvocation(alice))
      const own = yield* kernel.invoke(threadsFork, { threadId: source }).pipe(withInvocation(bob))
      assert.isTrue((yield* bobReaches(kernel, own.id)).read, 'a member forks what was shared with them, and keeps the fork')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a fork an agent makes of a private thread is for the people of that thread, and for nobody else', () =>
    Effect.gen(function* () {
      const { kernel, source } = yield* team
      yield* kernel.invoke(threadsUnshare, { thread: source }).pipe(withInvocation(alice))
      const agentOf = (who: Invocation, thread: string): Invocation => ({
        ...who,
        participant: { id: 'agent:claude', kind: 'agent', onBehalfOf: who.participant },
        scope: { thread },
      })
      const fork = yield* kernel.invoke(threadsFork, { threadId: source }).pipe(withInvocation(agentOf(alice, source)))
      const below = yield* kernel.invoke(threadsFork, { threadId: fork.id }).pipe(withInvocation(agentOf(alice, fork.id)))
      for (const thread of [fork.id, below.id]) {
        for (const who of [alice, agentOf(alice, source)])
          assert.strictEqual((yield* kernel.invoke(threadsGet, { thread }).pipe(withInvocation(who))).id, thread)
        assert.deepStrictEqual(yield* bobReaches(kernel, thread), nothing)
      }

      yield* kernel.invoke(threadsShare, { thread: source, with: 'bob', rights: ['read'] }).pipe(withInvocation(alice))
      for (const thread of [fork.id, below.id]) {
        const reached = yield* bobReaches(kernel, thread)
        assert.deepStrictEqual([reached.read, reached.wrote], [true, false], 'the right they were given on the thread, and no other')
      }
      const own = yield* kernel.invoke(threadsFork, { threadId: source }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* bobReaches(kernel, own.id), nothing, 'a fork a person made is that person’s')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a fork stays private when the threads it came from are deleted', () =>
    Effect.gen(function* () {
      const { kernel, source } = yield* team
      yield* kernel.invoke(threadsUnshare, { thread: source }).pipe(withInvocation(alice))
      const middle = yield* kernel.invoke(threadsFork, { threadId: source }).pipe(withInvocation(alice))
      const fork = yield* kernel.invoke(threadsFork, { threadId: middle.id }).pipe(withInvocation(alice))
      for (const thread of [middle.id, source]) {
        yield* kernel.invoke(threadsArchive, { thread }).pipe(withInvocation(alice))
        yield* kernel.invoke(threadsDelete, { threads: [thread], confirm: true }).pipe(withInvocation(root))
        assert.deepStrictEqual(yield* bobReaches(kernel, fork.id), nothing)
      }
    }).pipe(Effect.provide(database)),
  )
})
