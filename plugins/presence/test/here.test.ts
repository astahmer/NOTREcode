import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, orgsCreate, threadsUnshare } from '@notrecode/members/contracts'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { makePresencePlugin, presenceHere, presenceOverview, presenceSetVisibility, presenceWatch } from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer, Option, Path, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { HereEntry } from '../src/contracts.ts'
import { Here } from '../src/here.ts'

/**
 * "Here now" (plan §9 M17): the sidebar section and `notre presence here` name who else is where, across the threads the
 * caller can read. Both read what `presence.overview` holds, so they keep its D1 rules: a thread the caller cannot read
 * (`threads.get` as the caller) is never named, a person who chose "Hide where I am" is never listed, and the caller is
 * never one of the people listed. People come first, then agents.
 */

const as = (id: string, kind: 'human' | 'agent' = 'human'): Invocation => ({ participant: { id, kind }, scope: {}, correlationId: `corr-${id}` })
const root = as('root')
const alice = as('alice')
const bob = as('bob')
const carol = as('carol')
const coder = as('agent:coder', 'agent')

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

const linesOf = (here: ReadonlyArray<HereEntry>) => here.map(entry => [entry.participant, entry.kind, entry.name, entry.title, entry.place, entry.follow])

describe('presence.here: who else is where, for the sidebar and the terminal (M17)', () => {
  it.effect('names only readable threads, never a hidden person nor the caller, people before agents', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makeParticipantsPlugin(), makePresencePlugin()])
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      for (const participant of ['alice', 'bob', 'carol', 'agent:coder'])
        yield* kernel.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
      const open = yield* kernel.invoke(threadsCreate, { title: 'Open' }).pipe(withInvocation(alice))
      const secret = yield* kernel.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(alice))

      yield* kernel.invoke(presenceWatch, { thread: open.id, focus: { panel: 'thread', anchor: 'm-12' } }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: secret.id, session: 'second-tab' }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(carol))
      yield* kernel.invoke(presenceWatch, { thread: open.id }).pipe(withInvocation(carol))
      yield* kernel.invoke(presenceWatch, { thread: open.id, focus: { panel: 'replay', anchor: '3' } }).pipe(withInvocation(bob))
      yield* TestClock.adjust(500)
      // The agent is seen last, so the overview lists it first; the section still puts people first.
      yield* kernel.invoke(presenceWatch, { thread: open.id, runId: 'r1', focus: { panel: 'tool', anchor: 'call-1' } }).pipe(withInvocation(coder))

      const hereFor = (who: Invocation) => Effect.map(kernel.invoke(presenceHere, {}).pipe(withInvocation(who)), answer => linesOf(answer.here))

      assert.deepStrictEqual(
        yield* hereFor(bob),
        [
          ['alice', 'human', 'alice', 'Open', 'reading', 'alice'],
          ['agent:coder', 'agent', 'coder', 'Open', 'running a tool', 'run:r1'],
        ],
        'bob reads neither alice’s secret thread nor hidden carol, and not himself',
      )
      assert.deepStrictEqual(
        yield* hereFor(alice),
        [
          ['bob', 'human', 'bob', 'Open', 'replaying', 'bob'],
          ['agent:coder', 'agent', 'coder', 'Open', 'running a tool', 'run:r1'],
        ],
        'alice alone on her secret thread names it to nobody, herself included',
      )
      const carolSees = yield* hereFor(carol)
      assert.deepStrictEqual(
        carolSees.map(line => line[0]),
        ['alice', 'bob', 'agent:coder'],
        'carol hides herself, not the others',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('the overview carries each thread’s title and each face’s place, so one stream feeds the rows and the section', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makePresencePlugin()])
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      for (const participant of ['alice', 'bob', 'agent:coder'])
        yield* kernel.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
      const open = yield* kernel.invoke(threadsCreate, { title: 'Release notes' }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: open.id, focus: { panel: 'thread', anchor: 'm-12' } }).pipe(withInvocation(alice))
      yield* TestClock.adjust(10)
      yield* kernel.invoke(presenceWatch, { thread: open.id, runId: 'r1' }).pipe(withInvocation(coder))

      const overview = Option.getOrThrow(yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, bob))))
      const row = overview.threads[0]
      assert.strictEqual(row?.title, 'Release notes')
      assert.deepStrictEqual(
        row?.watchers.map(watcher => [watcher.participant, watcher.focus ?? null, watcher.runId ?? null]),
        [
          ['agent:coder', null, 'r1'],
          ['alice', { panel: 'thread', anchor: 'm-12' }, null],
        ],
      )
      assert.deepStrictEqual(
        linesOf(Here.hereOf(overview)),
        [
          ['alice', 'human', 'alice', 'Release notes', 'reading', 'alice'],
          ['agent:coder', 'agent', 'coder', 'Release notes', 'working', 'run:r1'],
        ],
        'the section’s entries are the overview’s faces, people first',
      )
    }).pipe(Effect.provide(database)),
  )

  it('words a place as a reader names it', () => {
    const person = { kind: 'human' as const, activity: null }
    const agent = { kind: 'agent' as const, activity: null }
    assert.strictEqual(Here.placeOf({ ...person, focus: { panel: 'thread', anchor: 'm-12' } }), 'reading')
    assert.strictEqual(
      Here.placeOf({ ...person, focus: { panel: 'thread', anchor: 'm-12' } }, anchor => (anchor === 'm-12' ? 'message 12' : 'an earlier message')),
      'message 12',
      'the page that draws the thread names the message by its place',
    )
    assert.strictEqual(Here.placeOf({ ...person, focus: { panel: 'replay', anchor: '3' } }), 'replaying')
    assert.strictEqual(Here.placeOf({ ...person, focus: { panel: 'files', anchor: 'src/a.ts' } }), 'files')
    assert.strictEqual(Here.placeOf({ ...person, focus: null }), 'on the thread')
    assert.strictEqual(Here.placeOf({ ...agent, focus: { panel: 'tool', anchor: 'call-1' } }), 'running a tool')
    assert.strictEqual(Here.placeOf({ ...agent, focus: null, activity: 'waiting-approval' }), 'waiting for approval')
    assert.strictEqual(Here.placeOf({ ...agent, focus: null, activity: 'running' }), 'running')
    assert.strictEqual(Here.placeOf({ ...agent, focus: null }), 'working')
  })
})
