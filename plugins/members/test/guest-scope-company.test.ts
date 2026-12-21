import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { commentsPlugin } from '@notrecode/comments'
import { commentsAdd } from '@notrecode/comments/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList } from '@notrecode/threads/contracts'
import { Effect, Ref } from 'effect'
import { TestClock } from 'effect/testing'
// The real participants and presence plugins, by path: a package dependency would link their stores into members for one test.
import { participantsResolve, participantsSet } from '../../participants/src/contracts.ts'
import { makeParticipantsPlugin } from '../../participants/src/plugin.ts'
import { presenceWatch } from '../../presence/src/contracts/heartbeat.ts'
import { makePresencePlugin } from '../../presence/src/plugin.ts'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { alice, bob, createThread, database, root, send } from './harness.ts'

/**
 * Multiplayer M49: M43 let a guest read the profiles of the people of its threads, but found them through grants and
 * message authors only, so someone who had only commented in the thread, or was there watching it, read as "Someone"
 * on the guest's page while everyone else saw their name. Erin commented and then lost her grant (her comments stay on
 * the page); Frank is on the thread right now, watching, and lost his grant a moment ago (his lease still shows him).
 * Bob is a member of the team who was never there.
 */

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })
const vi = as('guest:inv_vi:1')
const erin = as('erin')
const frank = as('frank')
/** Gus watches from another installation (federation's forwarded participant): presence names him by installation and did. */
const gusDid = 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH'
const gus: Invocation = { participant: { id: gusDid, kind: 'human', installation: 'did:key:z6MkInstallationOfGus' }, scope: {}, correlationId: 'corr-gus' }

const setup = Effect.gen(function* () {
  const pages = yield* Ref.make(0)
  const counter = definePlugin({
    id: 'fixture-message-pages',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesList).prepare({
        name: 'count-message-pages',
        map: input =>
          Effect.as(
            Ref.update(pages, count => count + 1),
            input,
          ),
      }),
    ]),
  })
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    commentsPlugin(),
    makePresencePlugin(),
    makeParticipantsPlugin(),
    makeMembersPlugin({ owners: ['root'] }),
    counter,
  ])
  yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'member' }).pipe(withInvocation(root))
  for (const [who, name] of [
    [root, 'Root Owner'],
    [alice, 'Alice Liddell'],
    [bob, 'Bob Private'],
    [erin, 'Erin Commenter'],
    [frank, 'Frank Watcher'],
    [as(gusDid), 'Gus Peer'],
  ] as const)
    yield* kernel.invoke(participantsSet, { name }).pipe(withInvocation(who))
  const thread = yield* createThread(kernel, root, 'Review')
  yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(root))
  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:inv_vi:*', rights: ['read'] }).pipe(withInvocation(root))
  const message = yield* send(kernel, thread.id, root, 'retries capped at three')

  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'erin', rights: ['read', 'comment'] }).pipe(withInvocation(root))
  yield* kernel.invoke(commentsAdd, { thread: thread.id, message: message.id, text: 'why three?' }).pipe(withInvocation(erin))
  yield* kernel.invoke(threadsUnshare, { thread: thread.id, with: 'erin' }).pipe(withInvocation(root))

  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'frank', rights: ['read'] }).pipe(withInvocation(root))
  yield* kernel.invoke(presenceWatch, { thread: thread.id, via: 'web', session: 'frank-tab' }).pipe(withInvocation(frank))
  yield* kernel.invoke(threadsUnshare, { thread: thread.id, with: 'frank' }).pipe(withInvocation(root))

  yield* kernel.invoke(threadsShare, { thread: thread.id, with: gusDid, rights: ['read'] }).pipe(withInvocation(root))
  yield* kernel.invoke(presenceWatch, { thread: thread.id, via: 'web', session: 'gus-tab' }).pipe(withInvocation(gus))
  yield* kernel.invoke(threadsUnshare, { thread: thread.id, with: gusDid }).pipe(withInvocation(root))

  return { kernel, pages }
})

const namesFor = (kernel: Effect.Success<typeof setup>['kernel'], ids: ReadonlyArray<string>) =>
  kernel.invoke(participantsResolve, { ids }).pipe(
    withInvocation(vi),
    Effect.map(answer => answer.profiles.map(profile => profile.name)),
  )

describe('a guest names everyone its thread shows (multiplayer M49)', () => {
  it.effect('a commenter and a person watching the thread read by name; someone never there stays neutral', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      assert.deepStrictEqual(yield* namesFor(kernel, ['erin', 'frank', 'bob']), ['Erin Commenter', 'Frank Watcher', 'Someone'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a person of another installation watching the thread reads by name, as presence names him by installation and did', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      // PR #82 review 2, point 3 (M79): presence lists Gus as `["<installation>","<did>"]`; his did is the id the page asks.
      assert.deepStrictEqual(yield* namesFor(kernel, [gusDid]), ['Gus Peer'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('an id found nowhere is remembered for a few seconds, so asking again pages no messages', () =>
    Effect.gen(function* () {
      const { kernel, pages } = yield* setup
      assert.deepStrictEqual(yield* namesFor(kernel, ['bob']), ['Someone'])
      const first = yield* Ref.get(pages)
      assert.isAbove(first, 0, 'the first answer reads the thread to look for bob')

      assert.deepStrictEqual(yield* namesFor(kernel, ['bob']), ['Someone'])
      assert.strictEqual(yield* Ref.get(pages), first, 'the second answer, moments later, reads nothing again')

      yield* TestClock.adjust('1 minute')
      assert.deepStrictEqual(yield* namesFor(kernel, ['bob']), ['Someone'])
      assert.isAbove(yield* Ref.get(pages), first, 'once the memory expired, the guard looks again')
    }).pipe(Effect.provide(database)),
  )
})
