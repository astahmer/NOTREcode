import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { makeApprovalIssuer, withApproval } from '@notrecode/kernel/approval'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { makeMembersPlugin, membersAdd, orgsCreate, threadsShare } from '@notrecode/members'
import { makeApprovalGrants } from '@notrecode/runs'
import { runsBuiltin } from '@notrecode/runs/builtin'
import { approvalsAllowed, approvalsTakeBack } from '@notrecode/runs/rights-contracts'
import { ApprovedChanges } from '@notrecode/runtime-contracts/approved-changes'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Context, Effect, Layer, Ref, Schema } from 'effect'
import { approvedChangesLayer } from '../src/approved-changes.ts'
import { sqliteConfigStore } from '../src/config-store-sqlite.ts'
import { layerEnvSecrets } from '../src/secrets.ts'

/**
 * Who sees what a person allowed agents, and who takes it back, once an organization has members: alice is one, dave
 * is an admin, bob only reads, carol is nobody there and root owns the installation. Threads are private unless shared.
 */
const lampRead = defineOperation({ id: 'lamp.read', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({ value: Schema.String }) })
const lampWrite = defineOperation({ id: 'lamp.write', kind: 'mutation', input: Schema.Struct({ color: Schema.String }), output: Schema.Struct({}) })

const root = human('root')
const alice = human('alice')
const bob = human('bob')
const carol = human('carol')
const dave = human('dave')
const guest = human('guest:inv:1')
const agentOf = (person: Invocation) => agent('agent:default', { onBehalfOf: person.participant })

const gone = 'thread-that-is-gone'

const scene = Effect.gen(function* () {
  const issuer = makeApprovalIssuer()
  const changes = Context.get(yield* Layer.build(approvedChangesLayer(issuer)), ApprovedChanges)
  const color = yield* Ref.make('red')
  const lamp = definePlugin({
    id: 'lamp',
    version: '1',
    operations: [lampRead, lampWrite],
    setup: Effect.succeed([
      contribute(lampRead).impl({ name: 'read', run: () => Effect.map(Ref.get(color), value => ({ value })) }),
      contribute(lampWrite).impl({ name: 'write', run: input => Effect.as(Ref.set(color, input.color), {}) }),
    ]),
  })
  const runs = yield* Effect.promise(() => runsBuiltin.load({}))
  const kernel = yield* makeKernelWithBus(
    [personOnlyPlugin, threadsPlugin, ...runs, makeMembersPlugin({ owners: ['root'], defaultVisibility: 'private' }), lamp],
    { approvalIssuer: issuer },
  ).pipe(Effect.provideService(ApprovedChanges, changes))
  yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
  for (const [participant, role] of [
    ['alice', 'member'],
    ['bob', 'viewer'],
    ['dave', 'admin'],
  ] as const)
    yield* kernel.invoke(membersAdd, { org: 'acme', participant, role }).pipe(withInvocation(root))
  const mine = (yield* kernel.invoke(threadsCreate, { title: 'Alice’s' }).pipe(withInvocation(alice))).id
  const theirs = (yield* kernel.invoke(threadsCreate, { title: 'Dave’s' }).pipe(withInvocation(dave))).id
  yield* kernel.invoke(threadsShare, { thread: mine, with: 'bob', rights: ['read'] }).pipe(withInvocation(alice))
  yield* kernel.invoke(threadsShare, { thread: mine, with: 'guest:inv:*', rights: ['read', 'steer', 'approve'] }).pipe(withInvocation(alice))

  /** A change an agent made after a person's yes, asked for in `thread`. */
  const allowed = (title: string, { thread, onlyThread }: { readonly thread: string | null; readonly onlyThread?: string }) =>
    Effect.gen(function* () {
      const asker = withInvocation(agent('agent:default', thread === null ? {} : { scope: { thread } }))
      const request = { operationId: 'lamp.set', input: { title } }
      const change = yield* asker(
        changes.open({
          ...request,
          change: { title, target: title, stamp: title, rows: [], notes: [] },
          undo: {
            steps: [{ operationId: lampWrite.id, input: { color: title } }],
            read: { operationId: lampRead.id, input: {} },
            ...(onlyThread === undefined ? {} : { onlyThread }),
          },
        }),
      )
      const [id] = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])))(change.stamp)
      const yes = issuer.issue({ ...request, change, by: 'root', person: true })
      yield* changes.once(id, Effect.void).pipe(withApproval(yes), asker, Effect.provideService(Kernel, kernel))
    })
  yield* allowed('mine', { thread: mine, onlyThread: mine })
  yield* allowed('theirs', { thread: theirs, onlyThread: theirs })
  yield* allowed('beyond one thread', { thread: mine })
  yield* allowed('theirs, asked in mine', { thread: mine, onlyThread: theirs })
  yield* allowed('in a deleted thread', { thread: gone })
  yield* allowed('in no thread', { thread: null })
  const grants = yield* makeApprovalGrants
  yield* grants.keep([mine, 'answer in mine', 'root'].join('\u0000'), 'root')
  yield* grants.keep([theirs, 'answer in theirs', 'root'].join('\u0000'), 'root')
  yield* grants.keep([gone, 'answer in a deleted thread', 'root'].join('\u0000'), 'root')

  const list = (who: Invocation) => kernel.invoke(approvalsAllowed, {}).pipe(withInvocation(who))
  const seenBy = (who: Invocation) =>
    Effect.map(list(who), answer => [...answer.changes.map(row => row.title), ...answer.standing.map(row => row.call)].toSorted())
  const all = yield* list(root)
  const idOf = (name: string) => [...all.changes, ...all.standing].find(row => ('title' in row ? row.title : row.call) === name)?.id ?? assert.fail(name)
  const takeBack = (who: Invocation, id: string) => kernel.invoke(approvalsTakeBack, { id }).pipe(withInvocation(who))
  /** Why it was refused, without the id asked for. */
  const refused = (who: Invocation, id: string) =>
    Effect.map(Effect.flip(takeBack(who, id)), error => (error._tag === 'OperationDenied' ? error.reason.replace(id, '…') : assert.fail(error._tag)))

  return { theirs, list, seenBy, idOf, takeBack, refused, color: Ref.get(color) }
})

const everything = [
  'answer in a deleted thread',
  'answer in mine',
  'answer in theirs',
  'beyond one thread',
  'in a deleted thread',
  'in no thread',
  'mine',
  'theirs',
  'theirs, asked in mine',
]
const ofMine = ['answer in mine', 'beyond one thread', 'mine']
const unknown = 'nothing you may take back has the id …; read `approvals.allowed` for what is allowed now'
const database = Layer.provideMerge(Layer.merge(sqliteConfigStore, layerEnvSecrets()), temporaryDatabase('rights.db'))

describe('what a person allowed, among members', () => {
  it.live('is listed by the threads the caller reads, for an agent as for the person it works for', () =>
    Effect.gen(function* () {
      const { theirs, list, seenBy } = yield* scene
      for (const who of [root, dave, agentOf(root), agentOf(dave)]) assert.deepStrictEqual(yield* seenBy(who), everything, who.participant.id)
      for (const who of [alice, agentOf(alice), bob]) assert.deepStrictEqual(yield* seenBy(who), ofMine, who.participant.id)
      assert.notInclude(JSON.stringify(yield* list(alice)), theirs)
      // The guest holds rights on alice's thread, and what was allowed there is still not theirs to see.
      for (const who of [carol, agentOf(carol), guest, agentOf(guest)]) assert.deepStrictEqual(yield* seenBy(who), [], who.participant.id)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('is taken back only by someone who could make that change', () =>
    Effect.gen(function* () {
      const { idOf, takeBack, refused, seenBy, color } = yield* scene
      assert.include(yield* refused(alice, idOf('beyond one thread')), 'only an owner or admin')
      for (const hidden of ['theirs', 'theirs, asked in mine', 'in a deleted thread', 'in no thread', 'answer in theirs', 'answer in a deleted thread'])
        assert.strictEqual(yield* refused(alice, idOf(hidden)), unknown, hidden)
      assert.strictEqual(yield* refused(alice, 'an-id-nobody-has'), unknown)
      // bob reads the thread, and may neither answer approvals nor steer there.
      assert.include(yield* refused(bob, idOf('answer in mine')), 'does not allow runs.approve')
      assert.include(yield* refused(bob, idOf('mine')), 'does not allow agent.mode')
      for (const id of [idOf('mine'), idOf('answer in mine')]) {
        assert.strictEqual(yield* refused(guest, id), unknown)
        assert.strictEqual(yield* refused(carol, id), unknown)
        assert.include(yield* refused(agentOf(root), id), 'only a person')
      }
      assert.deepStrictEqual(yield* seenBy(root), everything)
      assert.strictEqual(yield* color, 'red')

      yield* takeBack(alice, idOf('answer in mine'))
      yield* takeBack(alice, idOf('mine'))
      assert.strictEqual(yield* color, 'mine')
      assert.notInclude(yield* seenBy(root), 'answer in mine')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('is taken back by an admin, and by the owner', () =>
    Effect.gen(function* () {
      const { idOf, takeBack, color } = yield* scene
      yield* takeBack(dave, idOf('answer in a deleted thread'))
      yield* takeBack(root, idOf('answer in theirs'))
      yield* takeBack(dave, idOf('beyond one thread'))
      assert.strictEqual(yield* color, 'beyond one thread')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
