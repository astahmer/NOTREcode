import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { annotationsPlugin } from '@notrecode/annotations'
import {
  annotationsAdd,
  annotationsList,
  annotationsRemove,
  annotationsReveal,
  annotationsSend,
  annotationsUpdate,
  annotationsWatch,
} from '@notrecode/annotations/contracts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { threadsPlugin } from '@notrecode/threads'
import { Effect } from 'effect'
import { membersAdd, orgsCreate, threadsShare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { defaultOperationRights } from '../src/policy.ts'
import { createThread, database, open, root } from './harness.ts'

/**
 * Multiplayer M14 (D53): line comments are annotations, decided by role. Drafting, reading, editing and deleting one's
 * drafts needs `comment` (owner, member, commenter; never a viewer); sending them to the agent needs `queue`, on the
 * thread they come from and on the thread `to` moves them to.
 */

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** `root` owns the installation and `acme`; dana is a member who did not start the thread. */
const people = {
  owner: as('root'),
  member: as('dana'),
  commenter: as('cleo'),
  viewer: as('vic'),
  guestMember: as('guest:inv_m:1'),
  guestCommenter: as('guest:inv_c:1'),
  guestViewer: as('guest:inv_v:1'),
} as const
type Person = keyof typeof people

const setUp = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([threadsPlugin, annotationsPlugin(), makeMembersPlugin({ owners: ['root'] })])
  yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
  for (const [participant, role] of [
    ['dana', 'member'],
    ['cleo', 'commenter'],
    ['vic', 'viewer'],
  ] as const)
    yield* kernel.invoke(membersAdd, { org: 'acme', participant, role }).pipe(withInvocation(root))
  const thread = (yield* createThread(kernel, root, 'Review')).id
  for (const [guest, rights] of [
    ['guest:inv_m:*', ['read', 'comment', 'queue', 'steer']],
    ['guest:inv_c:*', ['read', 'comment']],
    ['guest:inv_v:*', ['read']],
  ] as const)
    yield* kernel.invoke(threadsShare, { thread, with: guest, rights: [...rights] }).pipe(withInvocation(root))

  return { kernel, thread }
})

/** Every person, and whether the right lets them through. */
const commenters: ReadonlyArray<Person> = ['owner', 'member', 'commenter', 'guestMember', 'guestCommenter']
const viewers: ReadonlyArray<Person> = ['viewer', 'guestViewer']
const senders: ReadonlyArray<Person> = ['owner', 'member', 'guestMember']

describe('line comments by role (multiplayer M14, D53)', () => {
  it('the drafts operations need comment, and sending them to the agent needs queue', () => {
    assert.deepStrictEqual(
      [
        defaultOperationRights['annotations.list'],
        defaultOperationRights['annotations.watch'],
        defaultOperationRights['annotations.add'],
        defaultOperationRights['annotations.update'],
        defaultOperationRights['annotations.remove'],
        defaultOperationRights['annotations.reveal'],
        defaultOperationRights['annotations.send'],
      ],
      ['comment', 'comment', 'comment', 'comment', 'comment', 'comment', 'queue'],
    )
  })

  it.effect('owner, member and commenter (an org role or an invitation) draft, list and remove; a viewer is refused each', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setUp
      for (const person of commenters) {
        const who = withInvocation(people[person])
        const added = yield* kernel
          .invoke(annotationsAdd, { threadId: thread, text: 'retry()', comment: `${person}: why retry?`, path: 'src/a.ts', startLine: 3 })
          .pipe(who)
        const id = added.annotations[0]?.id ?? ''
        assert.lengthOf((yield* kernel.invoke(annotationsList, { threadId: thread }).pipe(who)).annotations, 1, `${person} lists its draft`)
        yield* kernel.invoke(annotationsUpdate, { threadId: thread, id, comment: `${person}: retry forever?` }).pipe(who)
        yield* kernel.invoke(annotationsReveal, { threadId: thread, id }).pipe(who)
        const left = yield* kernel.invoke(annotationsRemove, { threadId: thread, id, confirm: true }).pipe(who)
        assert.lengthOf(left.annotations, 0, `${person} removes its draft`)
      }

      for (const person of viewers) {
        const who = withInvocation(people[person])
        const attempts: ReadonlyArray<readonly [string, Effect.Effect<void, { readonly _tag: string }>]> = [
          ['annotations.add', Effect.asVoid(kernel.invoke(annotationsAdd, { threadId: thread, text: 'retry()', comment: 'mine' }).pipe(who))],
          ['annotations.list', Effect.asVoid(kernel.invoke(annotationsList, { threadId: thread }).pipe(who))],
          ['annotations.remove', Effect.asVoid(kernel.invoke(annotationsRemove, { threadId: thread, confirm: true }).pipe(who))],
          ['annotations.update', Effect.asVoid(kernel.invoke(annotationsUpdate, { threadId: thread, id: 'a1', comment: 'mine' }).pipe(who))],
          ['annotations.reveal', Effect.asVoid(kernel.invoke(annotationsReveal, { threadId: thread, id: 'a1' }).pipe(who))],
        ]
        for (const [operation, attempt] of attempts) {
          const refused = yield* Effect.flip(attempt)
          assert.strictEqual(refused._tag, 'OperationDenied', `${person}: ${operation} refused`)
        }
      }
    }).pipe(Effect.provide(database)),
  )

  // The timeline layer offers Annotate until its drafts watch is refused: the watch is what keeps a viewer from it.
  it.effect('a commenter watches its drafts; a viewer’s drafts watch is refused', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setUp
      for (const person of commenters) {
        const watch = yield* open(kernel.stream(annotationsWatch, { threadId: thread }), people[person])
        assert.strictEqual((yield* watch.take)._tag, 'Drafts', `${person} watches its drafts`)
      }
      for (const person of viewers) {
        const watch = yield* open(kernel.stream(annotationsWatch, { threadId: thread }), people[person])
        const refused = yield* Effect.flip(watch.take)
        assert.strictEqual(refused._tag, 'OperationDenied', `${person}: annotations.watch refused`)
      }
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('owner, member and a member invitation send drafts to the agent; a commenter and a viewer are refused and keep their drafts', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setUp
      for (const person of commenters) {
        const who = withInvocation(people[person])
        yield* kernel.invoke(annotationsAdd, { threadId: thread, text: 'retry()', comment: `${person}: why retry?` }).pipe(who)
        const sent = yield* Effect.exit(kernel.invoke(annotationsSend, { threadId: thread, text: 'look' }).pipe(who))
        const allowed = senders.includes(person)
        assert.strictEqual(sent._tag === 'Success', allowed, `${person}: annotations.send ${allowed ? 'allowed' : 'refused'}`)
        if (sent._tag === 'Failure') assert.include(JSON.stringify(sent.cause), 'OperationDenied', `${person} is refused by the guard`)
        const listing = yield* kernel.invoke(annotationsList, { threadId: thread }).pipe(who)
        assert.strictEqual(listing.canSend, allowed, `${person}: the card offers Send only when it is allowed`)
        assert.lengthOf(listing.annotations, allowed ? 0 : 1, allowed ? `${person}'s drafts left with the message` : `${person} keeps its draft`)
      }

      for (const person of viewers) {
        const refused = yield* Effect.flip(kernel.invoke(annotationsSend, { threadId: thread }).pipe(withInvocation(people[person])))
        assert.strictEqual(refused._tag, 'OperationDenied', `${person}: annotations.send refused`)
      }
    }).pipe(Effect.provide(database)),
  )

  it.effect('sending to another thread needs queue there too: the drafts never move to a thread the sender may only read', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setUp
      // The member invitation queues on `thread` and only reads `elsewhere`.
      const elsewhere = (yield* createThread(kernel, root, 'Elsewhere')).id
      yield* kernel.invoke(threadsShare, { thread: elsewhere, with: 'guest:inv_m:*', rights: ['read'] }).pipe(withInvocation(root))
      const guest = withInvocation(people.guestMember)
      yield* kernel.invoke(annotationsAdd, { threadId: thread, text: 'retry()', comment: 'why retry?' }).pipe(guest)

      const refused = yield* Effect.flip(kernel.invoke(annotationsSend, { threadId: thread, to: elsewhere }).pipe(guest))
      assert.strictEqual(refused._tag, 'OperationDenied')
      assert.lengthOf((yield* kernel.invoke(annotationsList, { threadId: thread }).pipe(guest)).annotations, 1, 'the draft stays where it was written')

      // A member queues on both: the drafts move and go out there.
      const member = withInvocation(people.member)
      yield* kernel.invoke(annotationsAdd, { threadId: thread, text: 'retry()', comment: 'why retry?' }).pipe(member)
      const sent = yield* kernel.invoke(annotationsSend, { threadId: thread, to: elsewhere }).pipe(member)
      assert.strictEqual(sent.threadId, elsewhere)
    }).pipe(Effect.provide(database)),
  )
})
