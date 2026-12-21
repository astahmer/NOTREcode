import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { threadsList } from '@notrecode/threads/contracts'
import { threadsCounts } from '@notrecode/threads/facts'
import { Effect, Exit } from 'effect'
import { membersAdd, orgsCreate, threadsUnshare } from '../src/contracts.ts'
import { alice, createThread, dave, database, membersKernel, root, send } from './harness.ts'

/** `root` creates `acme` with alice and dave as members; alice keeps one thread private and shares another. */
const acme = Effect.gen(function* () {
  const kernel = yield* membersKernel()
  yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'dave', role: 'member' }).pipe(withInvocation(root))
  const secret = yield* createThread(kernel, alice, 'Secret')
  yield* send(kernel, secret.id, alice, 'only me')
  yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(alice))
  const open = yield* createThread(kernel, alice, 'Open')
  yield* send(kernel, open.id, alice, 'everyone')
  const daves = yield* createThread(kernel, dave, 'Dave’s')
  yield* send(kernel, daves.id, dave, 'mine')

  return kernel
})

const counts = (kernel: KernelShape, who: Invocation, startedBy: (typeof threadsCounts.input.Type)['startedBy']) =>
  Effect.exit(kernel.invoke(threadsCounts, startedBy === undefined ? {} : { startedBy }).pipe(withInvocation(who)))

// Multiplayer M77: `threads.counts` counts in the store, every thread, not the ones the caller reads as `threads.list`
// filters them. A creator's count would then tell a member how many threads that person keeps where they cannot look.
describe('threads.counts startedBy under membership (multiplayer M77)', () => {
  it.effect('a member counts their own threads, never another creator’s private ones', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const listed = yield* kernel.invoke(threadsList, { startedBy: [{ id: 'alice' }] }).pipe(withInvocation(dave))
      assert.deepStrictEqual(
        listed.threads.map(thread => thread.title),
        ['Open'],
        'the list hides alice’s private thread from dave',
      )

      const theirs = yield* counts(kernel, dave, [{ id: 'alice' }])
      assert.isTrue(Exit.isFailure(theirs) || theirs.value.all <= 1, 'dave learns nothing of alice’s private thread from a count')
      const mine = yield* counts(kernel, dave, ['@me'])
      assert.isTrue(Exit.isSuccess(mine) && mine.value.all === 1, 'dave counts his own threads')
      const named = yield* counts(kernel, dave, [{ id: 'dave', installation: null }])
      assert.isTrue(Exit.isSuccess(named) && named.value.all === 1, 'his own ref is his own threads too')
      const owner = yield* counts(kernel, root, [{ id: 'alice' }])
      assert.isTrue(Exit.isSuccess(owner) && owner.value.all === 2, 'the installation owner reads every thread, so counts every one')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent’s @me is the agent, so acting for a member it counts no one else’s threads either', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const agentForDave: Invocation = {
        participant: { id: 'agent:default', kind: 'agent', onBehalfOf: dave.participant },
        scope: {},
        correlationId: 'turn',
      }
      const agents = yield* counts(kernel, agentForDave, ['@me'])
      assert.isTrue(Exit.isFailure(agents) || agents.value.all === 0, 'the agent’s threads may hold ones dave cannot read')
      const asDave = yield* counts(kernel, agentForDave, [{ id: 'alice' }])
      assert.isTrue(Exit.isFailure(asDave) || asDave.value.all <= 1)
    }).pipe(Effect.provide(database)),
  )
})
