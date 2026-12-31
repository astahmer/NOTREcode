import { assert, describe, it } from '@effect/vitest'
import { type InvokeError } from '@notrecode/kernel/errors'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import {
  messagesList,
  messagesWatch,
  threadsArchive,
  threadsGet,
  threadsList,
  threadsDelete,
  threadsRename,
  threadsSearch,
  threadsTitles,
  threadsWatch,
} from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  membersAccept,
  type MembersFailure,
  membersAdd,
  membersInvite,
  membersMe,
  membersRemove,
  membersUninvite,
  membersUpdate,
  orgsCreate,
  orgsList,
  orgsRolesRemove,
  orgsRolesSet,
  threadsAccess,
  threadsShare,
  threadsUnshare,
} from '../src/contracts.ts'
import { alice, bob, carol, createThread, crowdLists, database, dave, membersKernel, open, root, send } from './harness.ts'

/** `root` creates `acme`; alice is a member, bob a viewer. */
const acme = Effect.gen(function* () {
  const kernel = yield* membersKernel()
  yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(root))

  return kernel
})

/** Watches the thread list as `who` until its snapshot, then leaves: the place a reconnect sends back. */
const leftAt = (kernel: KernelShape, who: Invocation) =>
  Effect.gen(function* () {
    const first = yield* (yield* open(kernel.stream(threadsWatch, {}), who)).take
    const cursor = threadsWatch.resume?.cursor(first)
    if (first._tag !== 'Snapshot' || cursor === undefined) return assert.fail('expected a snapshot with a cursor')

    return cursor
  }).pipe(Effect.scoped)

/** A membership refusal's reason, or the kernel error's tag. */
const why = (error: MembersFailure | InvokeError) => (error._tag === 'MembersFailure' ? error.reason : error._tag)

const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a refusal')
  return JSON.stringify(exit.cause)
}

describe('members', () => {
  it.effect('with no organization nothing changes: anyone reads and sends, and no table exists until someone asks', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const sql = yield* SqlClient.SqlClient
      const thread = yield* createThread(kernel, alice)
      yield* send(kernel, thread.id, bob, 'from a stranger')
      assert.strictEqual((yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(carol))).messages.length, 1)
      const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE name LIKE 'members_%'`
      // A guarded call only reads memberships: with none stored there is nothing to find, so it creates nothing either.
      assert.lengthOf(tables, 0, 'a guarded call created the membership tables to read an empty snapshot')
      const me = yield* kernel.invoke(membersMe, {}).pipe(withInvocation(bob))
      assert.deepInclude(me, { enforced: false, installationOwner: false })
    }).pipe(Effect.provide(database)),
  )

  it.effect('an installation owner resumes the thread watch from its cursor, without a snapshot', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const first = yield* (yield* open(kernel.stream(threadsWatch, {}), root)).take
      if (first._tag !== 'Snapshot' || first.cursor === undefined) return assert.fail('expected a snapshot with a cursor')
      const made = yield* createThread(kernel, alice, 'While away')
      const next = yield* (yield* open(kernel.stream(threadsWatch, { since: first.cursor }), root)).take
      assert.deepInclude(next, { _tag: 'Upserted' })
      assert.strictEqual(next._tag === 'Upserted' ? next.thread.id : undefined, made.id)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted fault: drop `since` for every caller but an owner again, and the first event is a `Snapshot`.
  it.effect('a member resumes the thread watch from its cursor, without a snapshot, and never hears of a thread it cannot read', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel({ defaultVisibility: 'private' })
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'dave', role: 'member' }).pipe(withInvocation(root))
      const cursor = yield* leftAt(kernel, alice)
      const hidden = yield* createThread(kernel, dave, 'Not for alice')
      const made = yield* createThread(kernel, alice, 'While away')
      const back = yield* open(kernel.stream(threadsWatch, { since: cursor }), alice)
      const next = yield* back.take
      assert.strictEqual(next._tag === 'Upserted' ? next.thread.id : next._tag, made.id)
      assert.notInclude(JSON.stringify(next), hidden.id)
      // The place the resumed watch names resumes in turn.
      const again = threadsWatch.resume?.cursor(next)
      yield* kernel.invoke(threadsRename, { thread: made.id, title: 'Renamed while away' }).pipe(withInvocation(alice))
      const later = yield* (yield* open(kernel.stream(threadsWatch, { since: again ?? '' }), alice)).take
      assert.strictEqual(later._tag === 'Upserted' ? later.thread.title : later._tag, 'Renamed while away')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted fault: resume without comparing the access, and bob keeps a row he may no longer read: the thread history
  // holds no change for an unshare, so nothing would ever take it back.
  it.effect('a member whose access changed while away gets a snapshot under the new rules, not the changes since', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const kept = yield* createThread(kernel, alice, 'Kept')
      const lost = yield* createThread(kernel, alice, 'Made private')
      const cursor = yield* leftAt(kernel, bob)
      yield* kernel.invoke(threadsUnshare, { thread: lost.id }).pipe(withInvocation(alice))
      const next = yield* (yield* open(kernel.stream(threadsWatch, { since: cursor }), bob)).take
      assert.deepStrictEqual(next._tag === 'Snapshot' ? next.threads.map(thread => thread.id) : next._tag, [kept.id])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('with no organization anyone resumes the thread watch; the first organization, made while away, lists again', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const cursor = yield* leftAt(kernel, bob)
      const made = yield* createThread(kernel, alice, 'While away')
      const next = yield* (yield* open(kernel.stream(threadsWatch, { since: cursor }), bob)).take
      assert.strictEqual(next._tag === 'Upserted' ? next.thread.id : next._tag, made.id)
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      const outside = yield* (yield* open(kernel.stream(threadsWatch, { since: threadsWatch.resume?.cursor(next) ?? '' }), bob)).take
      assert.deepInclude(outside, { _tag: 'Snapshot', threads: [] })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a cursor this process stamped for nobody it knows lists again', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'dave', role: 'member' }).pipe(withInvocation(root))
      const cursor = yield* leftAt(kernel, bob)
      // dave was sent nothing here, so what dave holds is unknown.
      assert.strictEqual((yield* (yield* open(kernel.stream(threadsWatch, { since: cursor }), dave)).take)._tag, 'Snapshot')
      assert.strictEqual((yield* (yield* open(kernel.stream(threadsWatch, { since: 'elsewhere:3' }), bob)).take)._tag, 'Snapshot')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // The web list reads its rows with `threads.list` and follows them with `limit: 0`. Planted fault: remember only what
  // the watch itself sent, and the unshared row stays on bob's screen.
  it.effect('a thread made private leaves a list whose rows came from threads.list', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const thread = yield* createThread(kernel, alice)
      const list = yield* open(kernel.stream(threadsWatch, { limit: 0 }), bob)
      assert.deepInclude(yield* list.take, { _tag: 'Snapshot', threads: [] })
      assert.lengthOf((yield* kernel.invoke(threadsList, {}).pipe(withInvocation(bob))).threads, 1)
      yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(alice))
      assert.deepInclude(yield* list.take, { _tag: 'Removed', thread: thread.id })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted fault: forget the person unheard of for longest though their watch is open. The page bob reads next is then
  // noted where that watch does not look, so no `Removed` ever comes and the last `take` waits until the test times out.
  it.effect('a thread made private leaves an open list after more people than are remembered read theirs', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      // Made before the watch opens, so bob gets this row from the page alone, never as an upsert.
      const thread = yield* createThread(kernel, alice)
      const list = yield* open(kernel.stream(threadsWatch, { limit: 0 }), bob)
      assert.deepInclude(yield* list.take, { _tag: 'Snapshot', threads: [] })
      yield* crowdLists(kernel)
      assert.lengthOf((yield* kernel.invoke(threadsList, {}).pipe(withInvocation(bob))).threads, 1)
      yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(alice))
      assert.deepInclude(yield* list.take, { _tag: 'Removed', thread: thread.id })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted fault: resume whoever is known now, though forgotten since the cursor. One page read makes bob known again,
  // for that page's rows alone: a row from before would never be taken back. The first event is then the `Upserted`.
  it.effect('a member forgotten while away lists again, also after reading a page', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const cursor = yield* leftAt(kernel, bob)
      yield* crowdLists(kernel)
      yield* kernel.invoke(threadsList, {}).pipe(withInvocation(bob))
      const made = yield* createThread(kernel, alice, 'While away')
      const next = yield* (yield* open(kernel.stream(threadsWatch, { since: cursor }), bob)).take
      assert.deepStrictEqual(next._tag === 'Snapshot' ? next.threads.map(thread => thread.id) : next._tag, [made.id])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted fault: keep a thread this watch took back as taken when a later page gives it again, and the second loss is
  // never said: the last `take` waits until the test times out.
  it.effect('a thread taken back, shared again and read from a page is taken back again', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const thread = yield* createThread(kernel, alice)
      const list = yield* open(kernel.stream(threadsWatch, { limit: 0 }), bob)
      assert.deepInclude(yield* list.take, { _tag: 'Snapshot', threads: [] })
      yield* kernel.invoke(threadsList, {}).pipe(withInvocation(bob))
      yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(alice))
      assert.deepInclude(yield* list.take, { _tag: 'Removed', thread: thread.id })
      yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'bob', rights: ['read'] }).pipe(withInvocation(alice))
      assert.lengthOf((yield* kernel.invoke(threadsList, {}).pipe(withInvocation(bob))).threads, 1)
      yield* kernel.invoke(threadsUnshare, { thread: thread.id, with: 'bob' }).pipe(withInvocation(alice))
      assert.deepInclude(yield* list.take, { _tag: 'Removed', thread: thread.id })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted fault: send every `Removed` on. The first event is then the archive of a thread bob never could read.
  it.effect("somebody else's private thread is not named to a list that never had it, archived or purged", () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const hidden = yield* createThread(kernel, alice, 'Hidden')
      yield* kernel.invoke(threadsUnshare, { thread: hidden.id }).pipe(withInvocation(alice))
      const list = yield* open(kernel.stream(threadsWatch, { limit: 0 }), bob)
      const archived = yield* open(kernel.stream(threadsWatch, { includeArchived: true }), bob)
      assert.deepInclude(yield* list.take, { _tag: 'Snapshot', threads: [] })
      assert.deepInclude(yield* archived.take, { _tag: 'Snapshot', threads: [] })
      yield* kernel.invoke(threadsArchive, { thread: hidden.id }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsDelete, { threads: [hidden.id], confirm: true }).pipe(withInvocation(alice))
      const shown = yield* createThread(kernel, alice, 'Shown')
      const first = yield* list.take
      assert.strictEqual(first._tag === 'Upserted' ? first.thread.id : JSON.stringify(first), shown.id)
      const next = yield* archived.take
      assert.notInclude(JSON.stringify(next), hidden.id)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // A page read before the archive may still be on its way to bob, so the list is told. Planted fault: drop every removal
  // of a thread not sent yet, and that page would draw the archived thread for good; the `take` then times out.
  it.effect('a thread bob may read but was not sent yet is still said to leave', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const thread = yield* createThread(kernel, alice)
      const list = yield* open(kernel.stream(threadsWatch, { limit: 0 }), bob)
      assert.deepInclude(yield* list.take, { _tag: 'Snapshot', threads: [] })
      yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(withInvocation(alice))
      assert.deepInclude(yield* list.take, { _tag: 'Removed', thread: thread.id })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('boot creates no membership table', () =>
    Effect.gen(function* () {
      yield* membersKernel()
      const sql = yield* SqlClient.SqlClient
      assert.lengthOf(yield* sql`SELECT name FROM sqlite_master WHERE name LIKE 'members_%'`, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a viewer can read a shared thread but not send to it', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const thread = yield* createThread(kernel, alice)
      yield* send(kernel, thread.id, alice, 'plan')
      assert.strictEqual((yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(bob))).messages.length, 1, 'the viewer reads')
      const refused = yield* Effect.exit(send(kernel, thread.id, bob, 'can I?'))
      assert.include(reasonOf(refused), 'role viewer in acme does not allow messages.send')
      const renamed = yield* Effect.exit(kernel.invoke(threadsRename, { thread: thread.id, title: 'mine now' }).pipe(withInvocation(bob)))
      assert.isTrue(Exit.isFailure(renamed), 'a viewer does not manage the thread')
      const rights = yield* kernel.invoke(threadsAccess, { thread: thread.id }).pipe(withInvocation(bob))
      assert.deepStrictEqual(rights.rights, ['read'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a member works in shared threads but makes private only the threads it created', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'dave', role: 'member' }).pipe(withInvocation(root))
      const thread = yield* createThread(kernel, alice)
      yield* send(kernel, thread.id, dave, 'on it')
      assert.include(
        reasonOf(yield* Effect.exit(kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(dave)))),
        'role member in acme does not allow threads.unshare',
      )
      const own = yield* createThread(kernel, dave, 'Mine')
      assert.strictEqual((yield* kernel.invoke(threadsUnshare, { thread: own.id }).pipe(withInvocation(dave))).visibility, 'private')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent acting for a viewer has the viewer’s rights, never more', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const thread = yield* createThread(kernel, alice)
      const agentForBob = { participant: { id: 'agent:default', kind: 'agent' as const, onBehalfOf: bob.participant }, scope: {}, correlationId: 'turn' }
      const refused = yield* Effect.exit(send(kernel, thread.id, agentForBob, 'sneaky'))
      assert.include(reasonOf(refused), 'role viewer')
      const agentForAlice = { ...agentForBob, participant: { ...agentForBob.participant, onBehalfOf: alice.participant } }
      yield* send(kernel, thread.id, agentForAlice, 'on it')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a non-member gets nothing: refused watch, empty lists, no upserts of threads it cannot read', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const thread = yield* createThread(kernel, alice)
      yield* send(kernel, thread.id, alice, 'secret plan')

      const watch = yield* open(kernel.stream(messagesWatch, { thread: thread.id }), carol)
      assert.include(reasonOf(yield* Effect.exit(watch.take)), 'carol is not a member of organization acme')
      assert.lengthOf((yield* kernel.invoke(threadsList, {}).pipe(withInvocation(carol))).threads, 0)
      assert.lengthOf((yield* kernel.invoke(threadsSearch, { query: 'secret' }).pipe(withInvocation(carol))).hits, 0)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(carol)))))
      assert.lengthOf((yield* kernel.invoke(threadsTitles, { threads: [thread.id] }).pipe(withInvocation(carol))).threads, 0)
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsTitles, { threads: [thread.id] }).pipe(withInvocation(alice))).threads.map(row => row.id),
        [thread.id],
      )

      const list = yield* open(kernel.stream(threadsWatch, {}), carol)
      assert.deepInclude(yield* list.take, { _tag: 'Snapshot', threads: [] })
      // Activity on a thread carol cannot read must not reach her list; the next event she sees is the one she was granted.
      yield* send(kernel, thread.id, alice, 'more secrets')
      const granted = yield* createThread(kernel, alice, 'For carol')
      yield* kernel.invoke(threadsShare, { thread: granted.id, with: 'carol', rights: ['read'] }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsRename, { thread: granted.id, title: 'For carol, shared' }).pipe(withInvocation(alice))
      const next = yield* list.take
      assert.isTrue(next._tag === 'Upserted' && next.thread.id === granted.id, JSON.stringify(next))
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('removing a member cuts their live subscription at once', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const thread = yield* createThread(kernel, alice)
      const watch = yield* open(kernel.stream(messagesWatch, { thread: thread.id }), bob)
      assert.strictEqual((yield* watch.take)._tag, 'Snapshot')
      yield* kernel.invoke(membersRemove, { org: 'acme', participant: 'bob', confirm: true }).pipe(withInvocation(root))
      assert.include(reasonOf(yield* Effect.exit(watch.take)), 'bob is not a member of organization acme')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('making a thread private removes it from other members’ live lists and refuses their reads', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const thread = yield* createThread(kernel, alice)
      const list = yield* open(kernel.stream(threadsWatch, {}), bob)
      const first = yield* list.take
      assert.isTrue(first._tag === 'Snapshot' && first.threads.length === 1)
      const access = yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(alice))
      assert.strictEqual(access.visibility, 'private')
      assert.deepInclude(yield* list.take, { _tag: 'Removed', thread: thread.id })
      assert.include(reasonOf(yield* Effect.exit(kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(bob)))), 'is private')
      // An explicit grant reopens it to bob alone, with exactly the rights given.
      yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'bob', rights: ['read', 'queue'] }).pipe(withInvocation(alice))
      yield* send(kernel, thread.id, bob, 'thanks')
      const refused = yield* Effect.exit(kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(bob)))
      assert.isTrue(Exit.isFailure(refused), 'a grant of read and queue does not include manage')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('the sole owner cannot be removed or demoted; with a second owner they can', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const removeRoot = kernel.invoke(membersRemove, { org: 'acme', participant: 'root', confirm: true })
      const sole = yield* Effect.flip(removeRoot.pipe(withInvocation(root)))
      assert.strictEqual(why(sole), 'last-owner')
      assert.include(JSON.stringify(sole), 'notre members update acme <participant> --role owner')
      const demoted = yield* Effect.flip(kernel.invoke(membersUpdate, { org: 'acme', participant: 'root', role: 'admin' }).pipe(withInvocation(root)))
      assert.strictEqual(why(demoted), 'last-owner')
      const byMember = yield* Effect.flip(removeRoot.pipe(withInvocation(alice)))
      assert.strictEqual(why(byMember), 'forbidden')
      yield* kernel.invoke(membersUpdate, { org: 'acme', participant: 'alice', role: 'owner' }).pipe(withInvocation(root))
      assert.isTrue((yield* removeRoot.pipe(withInvocation(alice))).removed)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a custom role is a set of operation patterns', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      yield* kernel.invoke(orgsRolesSet, { org: 'acme', name: 'reader', operations: ['messages.list', 'threads.get'] }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'carol', role: 'reader' }).pipe(withInvocation(root))
      const thread = yield* createThread(kernel, alice)
      yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(carol))
      assert.include(
        reasonOf(yield* Effect.exit(open(kernel.stream(messagesWatch, { thread: thread.id }), carol).pipe(Effect.flatMap(watch => watch.take)))),
        'role reader',
      )
      const unknown = yield* Effect.flip(kernel.invoke(membersAdd, { org: 'acme', participant: 'dave', role: 'ghost' }).pipe(withInvocation(root)))
      assert.strictEqual(why(unknown), 'invalid')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // M52 put Save role and Delete in Settings › Members, hidden from whoever is not an owner or admin; the server is what
  // keeps the right, since a page can call either operation with the button hidden. A custom role that lists every
  // operation (`*`) is still not admin: what it may call on shared threads is not who may change the organization.
  it.effect('only an owner or admin defines or removes a custom role, whatever the caller’s own role lists', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      yield* kernel.invoke(orgsRolesSet, { org: 'acme', name: 'everything', operations: ['*'] }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'carol', role: 'everything' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsRolesSet, { org: 'acme', name: 'unused', operations: ['messages.list'] }).pipe(withInvocation(root))
      for (const [who, caller] of [
        ['alice (member)', alice],
        ['bob (viewer)', bob],
        ['carol (custom role listing *)', carol],
      ] as const) {
        const set = yield* Effect.flip(kernel.invoke(orgsRolesSet, { org: 'acme', name: 'triager', operations: ['*'] }).pipe(withInvocation(caller)))
        assert.strictEqual(why(set), 'forbidden', `${who} defined a role`)
        const removed = yield* Effect.flip(kernel.invoke(orgsRolesRemove, { org: 'acme', name: 'unused', confirm: true }).pipe(withInvocation(caller)))
        assert.strictEqual(why(removed), 'forbidden', `${who} removed a role`)
      }
      // The role nobody holds is still there, and an owner may remove it; one held by carol is refused even to the owner.
      assert.isTrue((yield* kernel.invoke(orgsRolesRemove, { org: 'acme', name: 'unused', confirm: true }).pipe(withInvocation(root))).removed)
      const held = yield* Effect.flip(kernel.invoke(orgsRolesRemove, { org: 'acme', name: 'everything', confirm: true }).pipe(withInvocation(root)))
      assert.strictEqual(why(held), 'conflict')
    }).pipe(Effect.provide(database)),
  )

  // M52 review: an open invitation for a custom role is a promise of that role. Removing the role under it left a code
  // that, once accepted, made a member whose role no longer existed. The server refuses and names the invitation, so the
  // admin knows which one to revoke; a revoked (or accepted, or expired) invitation holds the role no longer.
  it.effect('a custom role an open invitation grants is not removed, and the refusal names the invitation', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      yield* kernel.invoke(orgsRolesSet, { org: 'acme', name: 'triager', operations: ['messages.list'] }).pipe(withInvocation(root))
      const invited = yield* kernel.invoke(membersInvite, { org: 'acme', role: 'triager' }).pipe(withInvocation(root))
      const held = yield* Effect.flip(kernel.invoke(orgsRolesRemove, { org: 'acme', name: 'triager', confirm: true }).pipe(withInvocation(root)))
      assert.strictEqual(why(held), 'conflict')
      assert.include(held.message, invited.invitation.id, 'the refusal names the invitation that holds the role')
      assert.include(held._tag === 'MembersFailure' ? held.hint : '', `notre members uninvite ${invited.invitation.id}`)
      yield* kernel.invoke(membersUninvite, { id: invited.invitation.id, confirm: true }).pipe(withInvocation(root))
      assert.isTrue((yield* kernel.invoke(orgsRolesRemove, { org: 'acme', name: 'triager', confirm: true }).pipe(withInvocation(root))).removed)
    }).pipe(Effect.provide(database)),
  )

  it.effect('an invitation code makes the caller a member once', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const invited = yield* kernel.invoke(membersInvite, { org: 'acme', role: 'member' }).pipe(withInvocation(root))
      const joined = yield* kernel.invoke(membersAccept, { code: invited.code }).pipe(withInvocation(dave))
      assert.deepInclude(joined, { org: 'acme', participant: 'dave', role: 'member', source: 'token' })
      const thread = yield* createThread(kernel, dave)
      yield* send(kernel, thread.id, dave)
      const again = yield* Effect.flip(kernel.invoke(membersAccept, { code: invited.code }).pipe(withInvocation(carol)))
      assert.strictEqual(why(again), 'expired')
      const byViewer = yield* Effect.flip(kernel.invoke(membersInvite, { org: 'acme', role: 'owner' }).pipe(withInvocation(bob)))
      assert.strictEqual(why(byViewer), 'forbidden')
    }).pipe(Effect.provide(database)),
  )

  it.effect('only an installation owner or an organization owner creates organizations', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const refused = yield* Effect.flip(kernel.invoke(orgsCreate, { id: 'mine' }).pipe(withInvocation(bob)))
      assert.strictEqual(why(refused), 'forbidden')
      assert.deepStrictEqual((yield* kernel.invoke(orgsList, {}).pipe(withInvocation(root))).enforced, false)
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      assert.deepStrictEqual((yield* kernel.invoke(orgsList, {}).pipe(withInvocation(bob))).orgs, [], 'bob is in no organization')
    }).pipe(Effect.provide(database)),
  )
})
