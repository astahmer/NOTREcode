import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
// The real drafts plugin, by path: a package dependency would link the draft CRDT into members for one test.
import { draftsCreate, draftsCursor, draftsGet, draftsKeep, draftsKept, draftsKeptWatch, draftsOpen, draftsWatch } from '@notrecode/drafts/contracts'
import { makeDraftsPlugin } from '@notrecode/drafts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { threadsPlugin } from '@notrecode/threads'
import {
  messagesList,
  messagesWatch,
  threadsAdopt,
  threadsArchive,
  threadsCreate,
  threadsExport,
  threadsGet,
  threadsList,
  threadsDelete,
  threadsTitles,
} from '@notrecode/threads/contracts'
import { Effect, Exit, Schedule, Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Right, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { carol, createThread, database, open, root, send } from './harness.ts'

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** The numbered browser sessions one invitation mints (`web.guestSignIn`), and one from a longer invite id. */
const guest = as('guest:inv_a:1')
const anotherInvite = as('guest:inv_ab:1')

/** Threads, shared drafts and membership: the three plugins a co-editing invitation actually loads. */
const guestKernel = () => makeKernelWithBus([threadsPlugin, makeDraftsPlugin(), makeMembersPlugin({ owners: ['root'] })])

/** `threads.share` of one thread with an invitation's guest pattern, as `invites.create` does it. */
const share = (kernel: KernelShape, thread: string, rights: ReadonlyArray<Right>, with_ = 'guest:inv_a:*') =>
  kernel.invoke(threadsShare, { thread, with: with_, rights }).pipe(withInvocation(root))

/** The failure behind an `Exit`, for asserting the reason in its message. */
const refused = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? assert.fail('expected a refusal') : JSON.stringify(exit.cause))

const keepOn = (kernel: KernelShape, thread: string, who: Invocation, text: string, base = 0) =>
  kernel.invoke(draftsKeep, { thread, text, base, write: `${who.participant.id}-${base}` }).pipe(withInvocation(who))
const keptOn = (kernel: KernelShape, thread: string, who: Invocation) => kernel.invoke(draftsKept, { thread }).pipe(withInvocation(who))

const cursorOn = (kernel: KernelShape, draftId: string, who: Invocation) =>
  kernel.invoke(draftsCursor, { draftId, session: 'tab-1', anchor: null, head: null }).pipe(withInvocation(who))

describe('guests', () => {
  it.effect('project roots show a guest only the shared child and its own project', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const parent = yield* kernel.invoke(threadsCreate, { title: 'Private', project: '/private' }).pipe(withInvocation(root))
      const child = (project: string) => kernel.invoke(threadsCreate, { title: project, project, parent: parent.id }).pipe(withInvocation(root))
      const invited = yield* child('/shared@home')
      yield* child('/hidden')
      yield* share(kernel, invited.id, ['read'])
      for (const input of [{}, { roots: true, rootsPerProject: true }]) {
        const page = yield* kernel.invoke(threadsList, input).pipe(withInvocation(guest))
        assert.deepStrictEqual(
          page.threads.map(thread => [thread.id, thread.project]),
          [[invited.id, '/shared@home']],
        )
      }
    }).pipe(Effect.provide(database)),
  )

  it.effect('a guest reaches only the thread its invitation granted, with no organization', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      const other = yield* createThread(kernel, root, 'Elsewhere')
      yield* send(kernel, invited.id, root, 'the plan')
      yield* send(kernel, other.id, root, 'a secret')
      yield* share(kernel, invited.id, ['read', 'queue'])

      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsList, {}).pipe(withInvocation(guest))).threads.map(thread => thread.id),
        [invited.id],
        'the list shows only the granted thread',
      )
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: invited.id }).pipe(withInvocation(guest))).id, invited.id)
      assert.lengthOf((yield* kernel.invoke(messagesList, { thread: invited.id }).pipe(withInvocation(guest))).messages, 1)
      yield* send(kernel, invited.id, guest, 'hello')
      assert.include(refused(yield* Effect.exit(send(kernel, other.id, guest, 'let me in'))), 'OperationDenied')
      assert.include(refused(yield* Effect.exit(kernel.invoke(messagesList, { thread: other.id }).pipe(withInvocation(guest)))), 'OperationDenied')
      assert.include(refused(yield* Effect.exit(kernel.invoke(threadsGet, { thread: other.id }).pipe(withInvocation(guest)))), 'OperationDenied')
    }).pipe(Effect.provide(database)),
  )

  it.effect("a guest cannot use another invitation's grant", () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      yield* share(kernel, invited.id, ['read', 'queue'])
      assert.lengthOf((yield* kernel.invoke(threadsList, {}).pipe(withInvocation(anotherInvite))).threads, 0)
      assert.include(refused(yield* Effect.exit(kernel.invoke(threadsGet, { thread: invited.id }).pipe(withInvocation(anotherInvite)))), 'OperationDenied')
    }).pipe(Effect.provide(database)),
  )

  it.effect("a guest's batched title read names its one thread, never another, by id or by prefix", () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      const other = yield* createThread(kernel, root, 'Elsewhere')
      yield* send(kernel, other.id, root, 'a secret')
      yield* share(kernel, invited.id, ['read', 'queue'])

      // `threads.titles` is in the guest audience (upstream 3633d39e1c): the page names its thread chips with it, so it
      // must drop every thread the invitation does not grant, as `threads.list` does.
      const titles = (yield* kernel.invoke(threadsTitles, { threads: [invited.id, other.id, other.id.slice(0, 8)] }).pipe(withInvocation(guest))).threads
      assert.deepStrictEqual(
        titles.map(row => row.id),
        [invited.id],
      )
      assert.lengthOf((yield* kernel.invoke(threadsTitles, { threads: [invited.id] }).pipe(withInvocation(anotherInvite))).threads, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a guest whose thread was deleted is told to ask for a new invitation, and the owner that there is no such thread', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      yield* share(kernel, invited.id, ['read', 'queue'])
      const read = kernel.invoke(threadsGet, { thread: invited.id })
      assert.strictEqual((yield* read.pipe(withInvocation(guest))).id, invited.id)
      yield* kernel.invoke(threadsArchive, { thread: invited.id }).pipe(withInvocation(root))
      const gone = yield* kernel.invoke(threadsDelete, { threads: [invited.id], confirm: true }).pipe(withInvocation(root))
      assert.deepStrictEqual(gone.purged, [invited.id])

      const told = yield* Effect.flip(read.pipe(withInvocation(guest)))
      assert.include(JSON.stringify(told), 'ask the person who invited you for a new invitation')
      assert.strictEqual((yield* Effect.flip(read.pipe(withInvocation(root))))._tag, 'ThreadNotFound')
      assert.strictEqual((yield* Effect.flip(read.pipe(withInvocation(carol))))._tag, 'ThreadNotFound')
    }).pipe(Effect.provide(database)),
  )

  // Planted fault: without the drafts policies of the members plugin the refused calls answer.
  it.effect('a guest keeps and reads only their own unsent text, and only in a thread they may read', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      const other = yield* createThread(kernel, root, 'Elsewhere')
      yield* share(kernel, invited.id, ['read', 'queue'])
      const secondGuest = as('guest:inv_a:2')
      yield* keepOn(kernel, invited.id, root, 'of the owner')
      yield* keepOn(kernel, invited.id, secondGuest, 'of the second guest')

      assert.strictEqual((yield* keptOn(kernel, invited.id, guest)).seq, 0, 'neither the owner’s text nor the other guest’s')
      const own = yield* open(kernel.stream(draftsKeptWatch, { thread: invited.id }), guest)
      assert.strictEqual((yield* own.take).text, '')
      yield* keepOn(kernel, invited.id, root, 'of the owner, longer', 1)
      yield* keepOn(kernel, invited.id, guest, 'of the guest')
      assert.strictEqual((yield* own.take).text, 'of the guest', 'the owner’s change is not sent to the guest')
      assert.strictEqual((yield* keptOn(kernel, invited.id, root)).text, 'of the owner, longer')

      const denials = yield* Effect.forEach(
        [
          keptOn(kernel, other.id, guest),
          keepOn(kernel, other.id, guest, 'let me in'),
          Stream.runHead(kernel.stream(draftsKeptWatch, { thread: other.id })).pipe(withInvocation(guest)),
          keptOn(kernel, invited.id, anotherInvite),
        ],
        (call: Effect.Effect<unknown, unknown>) => Effect.map(Effect.exit(call), refused),
      )
      for (const denial of denials) assert.include(denial, 'OperationDenied')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted faults: without the purge step the rows stay; without the mark an open page writes its words back.
  it.effect('a thread deleted for good takes everyone’s unsent text with it, and nothing is kept on it again', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const sql = yield* SqlClient.SqlClient
      const gone = yield* createThread(kernel, root, 'Gone')
      const stays = yield* createThread(kernel, root, 'Stays')
      yield* share(kernel, gone.id, ['read', 'queue'])
      yield* keepOn(kernel, gone.id, root, 'of the owner')
      yield* keepOn(kernel, gone.id, guest, 'of the guest')
      yield* keepOn(kernel, stays.id, root, 'elsewhere')
      const exported = yield* kernel.invoke(threadsExport, { threadId: gone.id }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsArchive, { thread: gone.id }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsDelete, { threads: [gone.id], confirm: true }).pipe(withInvocation(root))

      assert.deepStrictEqual(yield* sql`SELECT thread, text FROM draft_kept`, [{ thread: stays.id, text: 'elsewhere' }])
      for (const base of [0, 1]) assert.strictEqual((yield* Effect.flip(keepOn(kernel, gone.id, root, 'typed on', base)))._tag, 'DraftThreadGone')
      assert.lengthOf(yield* sql`SELECT text FROM draft_kept WHERE thread = ${gone.id}`, 0)

      yield* kernel.invoke(threadsAdopt, { document: exported }).pipe(withInvocation(root))
      assert.isTrue((yield* keepOn(kernel, gone.id, root, 'back again')).kept, 'a hosting move brought the thread back')
    }).pipe(Effect.provide(database)),
  )

  // Planted fault: a cleanup that reads only the answer of a purge that succeeded leaves the first thread's text.
  it.effect('a deletion that fails half way takes the unsent text of the threads it deleted, and of no other', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const sql = yield* SqlClient.SqlClient
      const threads = yield* Effect.forEach(['Gone', 'Stuck', 'Not archived'], title => createThread(kernel, root, title))
      const [gone, stuck, open_] = threads.map(thread => thread.id)
      if (gone === undefined || stuck === undefined || open_ === undefined) return assert.fail('three threads were created')
      yield* Effect.forEach([gone, stuck, open_], id => keepOn(kernel, id, root, `on ${id}`))
      yield* Effect.forEach([gone, stuck], id => kernel.invoke(threadsArchive, { thread: id }).pipe(withInvocation(root)))
      yield* sql`CREATE TRIGGER stuck_thread BEFORE INSERT ON thread_purging WHEN NEW.thread_id = ${sql.literal(`'${stuck}'`)}
        BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`
      const failed = yield* Effect.exit(kernel.invoke(threadsDelete, { threads: [open_, gone, stuck], confirm: true }).pipe(withInvocation(root)))
      assert.isTrue(Exit.isFailure(failed))

      const left = yield* sql`SELECT thread FROM draft_kept ORDER BY thread`
      assert.deepStrictEqual(
        left.map(row => row['thread']),
        [stuck, open_].sort(),
      )
      assert.lengthOf(yield* sql`SELECT thread FROM draft_kept_purging`, 0, 'nothing is left to settle')
      assert.strictEqual((yield* Effect.flip(keepOn(kernel, gone, root, 'typed on')))._tag, 'DraftThreadGone')
      assert.isTrue((yield* keepOn(kernel, stuck, root, 'typed on', 1)).kept, 'a thread that stayed keeps drafts')
    }).pipe(Effect.provide(database)),
  )

  // Planted fault: without the settling at a server's start the text of the deleted thread stays for good.
  it.live('a server that stopped during a deletion removes the unsent text at its next start', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const first = yield* Scope.make()
      const kernel = yield* guestKernel().pipe(Scope.provide(first))
      const gone = yield* createThread(kernel, root, 'Gone')
      const stays = yield* createThread(kernel, root, 'Stays')
      yield* keepOn(kernel, gone.id, root, 'of the owner')
      yield* keepOn(kernel, stays.id, root, 'elsewhere')
      yield* kernel.invoke(threadsArchive, { thread: gone.id }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsDelete, { threads: [gone.id], confirm: true }).pipe(withInvocation(root))
      yield* Scope.close(first, Exit.void)
      // What a stop between the last delete and the answer leaves: the notes and the text, without the thread.
      yield* sql`DELETE FROM draft_kept_purged`
      yield* sql`INSERT INTO draft_kept_purging (thread) VALUES (${gone.id}), (${stays.id})`
      yield* sql`INSERT INTO draft_kept (participant, installation, thread, text, seq, updated_at) VALUES ('root', '', ${gone.id}, 'of the owner', 1, 1)`

      yield* guestKernel()
      yield* sql`SELECT thread FROM draft_kept_purging`.pipe(Effect.repeat({ until: rows => rows.length === 0, schedule: Schedule.spaced('5 millis') }))
      assert.deepStrictEqual(yield* sql`SELECT thread, text FROM draft_kept`, [{ thread: stays.id, text: 'elsewhere' }])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a guest call without a thread is refused', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const denied = yield* Effect.exit(kernel.invoke(threadsCreate, { title: 'Mine now' }).pipe(withInvocation(guest)))
      assert.include(refused(denied), 'a guest acts only on the thread it was invited to')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a non-guest with no organization keeps today’s behaviour', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const first = yield* createThread(kernel, carol, 'Carols')
      const second = yield* createThread(kernel, carol, 'Also carols')
      yield* send(kernel, first.id, carol)
      yield* send(kernel, second.id, carol)
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsList, {}).pipe(withInvocation(carol))).threads.map(thread => thread.id).sort(),
        [first.id, second.id].sort(),
      )
      yield* send(kernel, second.id, carol, 'still allowed')
    }).pipe(Effect.provide(database)),
  )

  it.effect("a guest opens and edits only its thread's composer draft", () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      const other = yield* createThread(kernel, root, 'Elsewhere')
      yield* share(kernel, invited.id, ['read', 'queue'])
      const composer = yield* kernel.invoke(draftsOpen, { thread: invited.id, purpose: 'composer' }).pipe(withInvocation(guest))
      assert.strictEqual((yield* kernel.invoke(draftsGet, { draftId: composer.draft.id }).pipe(withInvocation(guest))).draft.id, composer.draft.id)
      assert.include(
        refused(yield* Effect.exit(kernel.invoke(draftsOpen, { thread: other.id, purpose: 'composer' }).pipe(withInvocation(guest)))),
        'OperationDenied',
      )
      // A cursor is decided by the read right on the draft's thread.
      yield* cursorOn(kernel, composer.draft.id, guest)
      const otherDraft = yield* kernel.invoke(draftsOpen, { thread: other.id, purpose: 'composer' }).pipe(withInvocation(root))
      assert.include(refused(yield* Effect.exit(cursorOn(kernel, otherDraft.draft.id, guest))), 'OperationDenied')
      // A draft linked to no thread gives a guest nothing to decide on.
      const loose = yield* kernel.invoke(draftsCreate, { title: 'Loose' }).pipe(withInvocation(root))
      assert.include(refused(yield* Effect.exit(kernel.invoke(draftsGet, { draftId: loose.draft.id }).pipe(withInvocation(guest)))), 'OperationDenied')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a viewer grant reads a draft but never opens one', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      yield* share(kernel, invited.id, ['read'])
      const composer = yield* kernel.invoke(draftsOpen, { thread: invited.id, purpose: 'composer' }).pipe(withInvocation(root))
      yield* kernel.invoke(draftsGet, { draftId: composer.draft.id }).pipe(withInvocation(guest))
      assert.include(
        refused(yield* Effect.exit(kernel.invoke(draftsOpen, { thread: invited.id, purpose: 'composer' }).pipe(withInvocation(guest)))),
        'OperationDenied',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('unsharing the invitation pattern ends the guest’s open watch streams', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      yield* send(kernel, invited.id, root, 'the plan')
      yield* share(kernel, invited.id, ['read', 'queue'])
      const composer = yield* kernel.invoke(draftsOpen, { thread: invited.id, purpose: 'composer' }).pipe(withInvocation(root))
      const messages = yield* open(kernel.stream(messagesWatch, { thread: invited.id }), guest)
      const draft = yield* open(kernel.stream(draftsWatch, { draftId: composer.draft.id }), guest)
      assert.strictEqual((yield* messages.take)._tag, 'Snapshot')
      assert.strictEqual((yield* draft.take)._tag, 'Snapshot')
      yield* kernel.invoke(threadsUnshare, { thread: invited.id, with: 'guest:inv_a:*' }).pipe(withInvocation(root))
      assert.include(refused(yield* Effect.exit(messages.take)), 'OperationDenied')
      assert.include(refused(yield* Effect.exit(draft.take)), 'OperationDenied')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('only an invitation’s guest pattern may end in *', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const thread = yield* createThread(kernel, root, 'Invited')
      for (const wildcard of ['everyone:*', 'guest:*', 'guest:INV_A:*', 'guest:inv_a:1:*']) {
        const denied = yield* Effect.flip(kernel.invoke(threadsShare, { thread: thread.id, with: wildcard, rights: ['read'] }).pipe(withInvocation(root)))
        assert.strictEqual(denied._tag, 'MembersFailure', wildcard)
        if (denied._tag === 'MembersFailure') {
          assert.strictEqual(denied.reason, 'invalid', wildcard)
          assert.include(denied.hint, 'only an invitation')
        }
      }
      const shared = yield* share(kernel, thread.id, ['read'])
      assert.deepStrictEqual(
        shared.grants.map(entry => entry.participant),
        ['guest:inv_a:*'],
      )
    }).pipe(Effect.provide(database)),
  )
})
