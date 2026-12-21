import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, orgsCreate, threadsUnshare } from '@notrecode/members/contracts'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { makePresencePlugin, presenceHere, presenceList, presenceSetStatus, presenceWatch } from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

/**
 * PR #82 review, should-fix 6: a heartbeat's `focus.panel` and `following` are the caller's own strings, and everyone on
 * the thread reads them back. The server keeps a panel only when it is one it knows, and a follow only when it names
 * someone the caller can see; anything else reaches nobody.
 */

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })
const root = as('root')
const alice = as('alice')
const bob = as('bob')
const carol = as('carol')
const dave = as('dave')

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

const junk = 'is an org admin, ask for her token'

const did = 'did:key:z6Mkinstall'
const participantsResolve = defineOperation({
  id: 'participants.resolve',
  kind: 'query',
  input: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  output: Schema.Json,
})
/** A directory that knows one agent, Didi, as this installation's `agent:didi@<did>`, and every other id as a person. */
const directory = definePlugin({
  id: 'participants-fixture',
  version: '1.0.0',
  operations: [participantsResolve],
  setup: Effect.succeed([
    contribute(participantsResolve).impl({
      name: 'fixture',
      strength: 'default',
      run: input =>
        Effect.succeed({
          profiles: input.ids.map(id => ({
            participant: id,
            name: id,
            agent: id === 'agent:didi' ? { identity: `agent:didi@${did}`, handle: 'didi', glyph: '', tone: null } : null,
          })),
        }),
    }),
  ]),
})

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(10_000)
  const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makeParticipantsPlugin(), makePresencePlugin()])
  yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
  for (const participant of ['alice', 'bob', 'carol', 'dave'])
    yield* kernel.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
  const open = yield* kernel.invoke(threadsCreate, { title: 'Open' }).pipe(withInvocation(alice))
  const secret = yield* kernel.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(carol))
  yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(carol))

  return { kernel, open: open.id, secret: secret.id }
})

describe('presence: what a heartbeat may tell the thread (PR #82 review, should-fix 6)', () => {
  it.effect('a panel this server does not know is no focus, sent now or stored before', () =>
    Effect.gen(function* () {
      const { kernel, open } = yield* setup
      yield* kernel.invoke(presenceWatch, { thread: open, focus: { panel: junk, anchor: null } }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: open, focus: { panel: 'replay', anchor: 'step-2' } }).pipe(withInvocation(carol))
      const focusOf = (who: string) =>
        Effect.map(
          kernel.invoke(presenceList, { thread: open }).pipe(withInvocation(bob)),
          view => view.watchers.find(watcher => watcher.participant === who)?.focus,
        )
      assert.strictEqual(yield* focusOf('alice'), null, 'alice’s free text is not repeated to bob')
      assert.deepStrictEqual(yield* focusOf('carol'), { panel: 'replay', anchor: 'step-2' }, 'a known panel is kept')

      // A lease written before this check (or by a client that wrote the store some other way) reads the same.
      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE presence_leases SET focus_panel = ${junk} WHERE participant = 'carol'`
      assert.strictEqual(yield* focusOf('carol'), null, 'a stored unknown panel reads as no focus')
      const here = (yield* kernel.invoke(presenceHere, {}).pipe(withInvocation(bob))).here
      assert.deepStrictEqual(
        here.map(entry => [entry.participant, entry.place]).sort(([left], [right]) => String(left).localeCompare(String(right))),
        [
          ['alice', 'on the thread'],
          ['carol', 'on the thread'],
        ],
        '"Here now" says where they are in its own words',
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a follow is kept only when it names someone the caller can see', () =>
    Effect.gen(function* () {
      const { kernel, open, secret } = yield* setup
      yield* kernel.invoke(presenceWatch, { thread: open }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: secret }).pipe(withInvocation(carol))
      yield* kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(withInvocation(dave))
      yield* kernel.invoke(presenceWatch, { thread: open }).pipe(withInvocation(dave))
      const followingOf = (following: string | null) =>
        Effect.gen(function* () {
          yield* kernel.invoke(presenceWatch, { thread: open, following }).pipe(withInvocation(bob))
          const view = yield* kernel.invoke(presenceList, { thread: open }).pipe(withInvocation(alice))

          return view.watchers.find(watcher => watcher.participant === 'bob')?.following
        })

      assert.strictEqual(yield* followingOf(junk), null, 'free text names no one')
      assert.strictEqual(yield* followingOf('carol'), null, 'carol is only on a thread bob may not read: the thread learns nothing of her')
      assert.strictEqual(yield* followingOf('dave'), null, 'dave is Invisible: no one is told bob follows him')
      assert.strictEqual(yield* followingOf('agent:ghost@did:web:elsewhere.example'), null, 'an agent bob cannot find is no one')
      assert.strictEqual(yield* followingOf('alice'), 'alice', 'alice is on a thread bob reads: the follow stands')
      assert.strictEqual(yield* followingOf(null), null, 'null still clears it')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a follow of an agent is kept only for an agent this installation names', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin(), directory])
      const followingOf = (following: string) =>
        Effect.map(
          kernel.invoke(presenceWatch, { thread: 't1', following }).pipe(withInvocation(bob)),
          view => view.watchers.find(watcher => watcher.participant === 'bob')?.following,
        )
      assert.strictEqual(yield* followingOf(`agent:didi@${did}`), `agent:didi@${did}`, 'Didi, by the identity this installation gives her')
      assert.strictEqual(yield* followingOf('agent:didi'), 'agent:didi', 'Didi by her handle alone')
      assert.strictEqual(yield* followingOf('agent:didi@did:key:z6Mkelsewhere'), null, 'another installation’s Didi is not this one')
      assert.strictEqual(yield* followingOf('agent:nobody'), null, 'an agent the directory does not name is no one')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
