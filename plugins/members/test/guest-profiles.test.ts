import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Exit, Queue, Stream } from 'effect'
// The real participants plugin, by path: a package dependency would link the profile store into members for one test.
import { participantsGet, participantsResolve, participantsSet, participantsWatch } from '../../participants/src/contracts.ts'
import { makeParticipantsPlugin } from '../../participants/src/plugin.ts'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { alice, bob, createThread, database, root, send } from './harness.ts'

/**
 * Multiplayer M43: a guest reads the profiles of the people of the thread it was invited to, and of nobody else. Before,
 * `participants.resolve`, `.get` and `.watch` answered any id a guest named, so a viewer from outside the team could read
 * every teammate's chosen name and picture by guessing ids. Bob is a member of the team who has no access to the thread.
 */

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })
const vi = as('guest:inv_vi:1')

const kernelOf = () => makeKernelWithBus([threadsPlugin, makeParticipantsPlugin(), makeMembersPlugin({ owners: ['root'] })])

const refused = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? assert.fail('expected a refusal, the call succeeded') : JSON.stringify(exit.cause))

const setup = Effect.gen(function* () {
  const kernel = yield* kernelOf()
  yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'member' }).pipe(withInvocation(root))
  for (const [who, name] of [
    [root, 'Root Owner'],
    [alice, 'Alice Liddell'],
    [bob, 'Bob Private'],
    [as('carol'), 'Carol Outsider'],
  ] as const)
    yield* kernel.invoke(participantsSet, { name }).pipe(withInvocation(who))
  const thread = yield* createThread(kernel, root, 'Review')
  yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(root))
  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'alice', rights: ['read', 'queue'] }).pipe(withInvocation(root))
  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:inv_vi:*', rights: ['read'] }).pipe(withInvocation(root))
  yield* send(kernel, thread.id, root, 'retries capped at three')
  yield* send(kernel, thread.id, alice, 'agreed')

  return { kernel, thread: thread.id }
})

describe('a guest reads the profiles of its thread only (multiplayer M43)', () => {
  it.effect('resolve names the people of its thread and hides everyone else behind a neutral profile', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      const { profiles } = yield* kernel.invoke(participantsResolve, { ids: ['root', 'alice', 'guest:inv_vi:1', 'bob', 'carol'] }).pipe(withInvocation(vi))
      assert.deepStrictEqual(
        profiles.map(profile => profile.participant),
        ['root', 'alice', 'guest:inv_vi:1', 'bob', 'carol'],
        'the answer keeps the order and length the client asked for',
      )
      assert.deepStrictEqual(
        profiles.slice(0, 2).map(profile => profile.name),
        ['Root Owner', 'Alice Liddell'],
      )
      for (const hidden of profiles.slice(3)) {
        assert.notInclude(JSON.stringify(hidden), 'Private')
        assert.notInclude(JSON.stringify(hidden), 'Outsider')
        assert.deepInclude(hidden, { name: 'Someone', nickname: null, avatar: null, updatedAt: null, handle: null })
      }
      // A member of the team still reads everyone, as before.
      const seen = yield* kernel.invoke(participantsResolve, { ids: ['bob', 'carol'] }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        seen.profiles.map(profile => profile.name),
        ['Bob Private', 'Carol Outsider'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('get answers itself and the people of its thread, and refuses anyone else', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      assert.strictEqual((yield* kernel.invoke(participantsGet, {}).pipe(withInvocation(vi))).participant, 'guest:inv_vi:1')
      assert.strictEqual((yield* kernel.invoke(participantsGet, { participant: 'alice' }).pipe(withInvocation(vi))).name, 'Alice Liddell')
      assert.include(
        refused(yield* kernel.invoke(participantsGet, { participant: 'bob' }).pipe(withInvocation(vi), Effect.exit)),
        'not a participant of a thread',
      )
      assert.include(
        refused(yield* kernel.invoke(participantsGet, { participant: 'carol' }).pipe(withInvocation(vi), Effect.exit)),
        'not a participant of a thread',
      )
      // The owner and members are unchanged.
      assert.strictEqual((yield* kernel.invoke(participantsGet, { participant: 'carol' }).pipe(withInvocation(root))).name, 'Carol Outsider')
      assert.strictEqual((yield* kernel.invoke(participantsGet, { participant: 'carol' }).pipe(withInvocation(bob))).name, 'Carol Outsider')
    }).pipe(Effect.provide(database)),
  )

  it.effect('watch hears the people of its thread, never a change of anyone else', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      const seen = yield* Queue.unbounded<ReadonlyArray<string>>()
      yield* kernel.stream(participantsWatch, { ids: ['bob', 'alice'] }).pipe(
        Stream.runForEach(event => Queue.offer(seen, event.changed)),
        withInvocation(vi),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(seen), [], 'the first event answers the subscription itself')
      yield* kernel.invoke(participantsSet, { name: 'Bob Renamed' }).pipe(withInvocation(bob))
      yield* kernel.invoke(participantsSet, { name: 'Alice L.' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* Queue.take(seen), ['alice'], "Bob's rename never reaches the guest")
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('a guest reads the authors of its thread, found in its messages (multiplayer M43)', () => {
  it.effect('a person who wrote there but holds no grant any more, and an agent that answered there, are named; nobody else is', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setup
      // Dave wrote in the thread, then lost his grant: only the thread's messages say he is one of its people.
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'dave', role: 'member' }).pipe(withInvocation(root))
      yield* kernel.invoke(participantsSet, { name: 'Dave Writer' }).pipe(withInvocation(as('dave')))
      yield* kernel.invoke(threadsShare, { thread, with: 'dave', rights: ['read', 'queue'] }).pipe(withInvocation(root))
      yield* send(kernel, thread, as('dave'), 'one more thing')
      yield* kernel.invoke(threadsUnshare, { thread, with: 'dave' }).pipe(withInvocation(root))
      // The owner's agent answered there: only its message names it.
      const scout: Invocation = {
        participant: { id: 'agent:scout', kind: 'agent', onBehalfOf: { id: 'root', kind: 'human' } },
        scope: {},
        correlationId: 'corr-scout',
      }
      yield* send(kernel, thread, scout, 'retries are capped')
      const agents = yield* kernel.invoke(participantsResolve, { ids: ['agent:scout', 'agent:other'] }).pipe(withInvocation(vi))
      assert.notStrictEqual(agents.profiles[0]?.name, 'Someone', 'the agent that wrote in the thread is named')
      assert.strictEqual(agents.profiles[1]?.name, 'Someone', 'an agent that never wrote there is not')
      const { profiles } = yield* kernel.invoke(participantsResolve, { ids: ['dave', 'bob'] }).pipe(withInvocation(vi))
      assert.deepStrictEqual(
        profiles.map(profile => profile.name),
        ['Dave Writer', 'Someone'],
      )
      assert.strictEqual((yield* kernel.invoke(participantsGet, { participant: 'dave' }).pipe(withInvocation(vi))).name, 'Dave Writer')
      // A second read answers from what the first found, and still hides Bob.
      const again = yield* kernel.invoke(participantsResolve, { ids: ['bob', 'dave'] }).pipe(withInvocation(vi))
      assert.deepStrictEqual(
        again.profiles.map(profile => profile.name),
        ['Someone', 'Dave Writer'],
      )
    }).pipe(Effect.provide(database)),
  )
})
