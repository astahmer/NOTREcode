import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { type Thread, threadsCreate, threadsList } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { StartedBy } from '../src/started-by.ts'
import { agent, alice, bob, database } from './harness.ts'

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
