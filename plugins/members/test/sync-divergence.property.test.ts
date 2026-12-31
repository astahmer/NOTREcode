// @vitest-environment happy-dom
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { makeThreadsPlugin } from '@notrecode/threads'
import {
  messagesSend,
  type Thread,
  threadsArchive,
  threadsCreate,
  threadsList,
  threadsDelete,
  threadsRename,
  threadsSetProject,
  threadsUnarchive,
} from '@notrecode/threads/contracts'
import { Effect, Layer, Random, Ref } from 'effect'
import { browserList, type Client, converged, follower, reader } from '@notrecode/threads-test/followers'
import { localWire, socketWires } from '@notrecode/threads-test/wires'
import { membersAdd, membersRemove, orgsCreate, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { alice, bob, database, root, text } from './harness.ts'

/**
 * A followed list or thread never shows a wrong view: seeded rounds of concurrent writes and permission changes, while
 * clients drop and come back (some after the kept history is gone), each compared with a fresh `threads.list` or
 * `messages.list` of the same caller once the round is over, inside one process and over real WebSockets. A failure names its seed and round; the seed fixes the plan, the interleaving stays the
 * machine's, so a failing seed may need a few runs.
 */

const seeds = [1, 2, 3, 4, 5, 6, 7, 8]
const rounds = 12
/** Few enough that a client away for a round or two falls out of the history. */
const kept = 8
/** The page the browser list asks for holds every thread, so one page is the whole view. */
const most = 24
const folder = '/work/shop'
/** The threads whose messages are followed, and the newest messages a bounded follower opens on. */
const talks = ['talk 0', 'talk 1']
const tail = 3

const verbs = [
  'create',
  'create',
  'createInFolder',
  'rename',
  'rename',
  'send',
  'say',
  'say',
  'say',
  'say',
  'archive',
  'archive',
  'unarchive',
  'purge',
  'setProject',
  'makePrivate',
  'makePrivate',
  'makeShared',
  'grant',
  'grant',
  'ungrant',
  'leaveOrg',
  'joinOrg',
] as const
type Write = { readonly verb: (typeof verbs)[number]; readonly at: number }

const planRound = Effect.gen(function* () {
  const writes: Array<Write> = []
  const count = yield* Random.nextIntBetween(2, 9)
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the seed fixes the order of the draws
  while (writes.length < count)
    writes.push({ verb: verbs[yield* Random.nextIntBetween(0, verbs.length - 1)] ?? 'rename', at: yield* Random.nextIntBetween(0, 999) })

  return {
    writes,
    /** Per client: drops before the writes, comes back during them, or stays as it is. */
    moves: yield* Effect.replicateEffect(Random.nextIntBetween(0, 3), 11),
    pageDelays: yield* Effect.replicateEffect(Random.nextIntBetween(0, 60), 8),
  }
})

/** One write; `false` when the harness refused it (an archived thread is not renamed), which the plan allows. */
const run = (kernel: KernelShape, write: Write, threads: ReadonlyArray<Thread>, spoken: ReadonlyArray<string>, name: string) => {
  const thread = threads[write.at % Math.max(1, threads.length)]?.id ?? ''
  const writes = {
    create: () => (threads.length < most ? kernel.invoke(threadsCreate, { title: name }) : Effect.void),
    createInFolder: () => (threads.length < most ? kernel.invoke(threadsCreate, { title: name, project: folder }) : Effect.void),
    rename: () => kernel.invoke(threadsRename, { thread, title: name }),
    send: () => kernel.invoke(messagesSend, { thread, parts: [text(name)] }),
    say: () => kernel.invoke(messagesSend, { thread: spoken[write.at % spoken.length] ?? '', parts: [text(name)] }),
    archive: () => kernel.invoke(threadsArchive, { thread }),
    unarchive: () => kernel.invoke(threadsUnarchive, { thread }),
    purge: () => kernel.invoke(threadsDelete, { threads: [thread], confirm: true }).pipe(withInvocation(root)),
    setProject: () => kernel.invoke(threadsSetProject, { thread, project: folder }),
    makePrivate: () => kernel.invoke(threadsUnshare, { thread }),
    makeShared: () => kernel.invoke(threadsShare, { thread }),
    grant: () => kernel.invoke(threadsShare, { thread, with: 'bob', rights: ['read'] }),
    ungrant: () => kernel.invoke(threadsUnshare, { thread, with: 'bob' }),
    leaveOrg: () => kernel.invoke(membersRemove, { org: 'acme', participant: 'bob', confirm: true }).pipe(withInvocation(root)),
    joinOrg: () => kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(root)),
  }

  return Effect.suspend((): Effect.Effect<unknown, unknown> => writes[write.verb]()).pipe(
    withInvocation(alice),
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  )
}

const divergence = (seed: number, over: 'process' | 'socket') =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: kept }), makeMembersPlugin({ owners: ['root'] })])
    yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(root))
    // Every follower of every scope hears the last write of a round on these, so all earlier ones were applied.
    const beat = yield* kernel.invoke(threadsCreate, { title: 'beat' }).pipe(withInvocation(alice))
    const spoken = yield* Effect.forEach(talks, title =>
      kernel.invoke(threadsCreate, { title }).pipe(
        withInvocation(alice),
        Effect.map(thread => thread.id),
      ),
    )
    const [first = '', second = ''] = spoken
    const plan = yield* Effect.replicateEffect(planRound, rounds).pipe(Random.withSeed(seed))
    const delays = yield* Ref.make<ReadonlyArray<number>>([])
    const wire = over === 'process' ? (who: Invocation) => localWire(kernel, who) : yield* socketWires(kernel, [root, bob])
    const clients: ReadonlyArray<Client> = [
      yield* follower('owner', yield* wire(root), {}),
      yield* follower('owner with archived', yield* wire(root), { includeArchived: true }),
      yield* follower('owner in a folder', yield* wire(root), { project: folder }),
      yield* follower('owner without folder', yield* wire(root), { project: '' }),
      yield* follower('viewer', yield* wire(bob), {}),
      yield* browserList('owner list', yield* wire(root), delays),
      yield* browserList('viewer list', yield* wire(bob), delays),
      yield* reader('owner reading a thread', yield* wire(root), first),
      yield* reader('viewer reading a thread', yield* wire(bob), first),
      yield* reader('owner reading the newest', yield* wire(root), second, { newest: tail }),
      yield* reader('viewer reading the newest', yield* wire(bob), second, { newest: tail }),
    ]
    const scope = yield* Effect.scope
    const start = (client: Client) => Effect.asVoid(Effect.forkIn(client.follow, scope))
    const away = new Set<string>()
    yield* Effect.forEach(clients, start, { discard: true })

    let done = 0
    yield* Effect.forEach(
      plan,
      (round, index) =>
        Effect.gen(function* () {
          yield* Ref.set(delays, round.pageDelays)
          const threads = (yield* kernel.invoke(threadsList, { limit: 200, includeArchived: true }).pipe(withInvocation(root))).threads
            .filter(thread => thread.id !== beat.id)
            .toSorted((left, right) => left.title.localeCompare(right.title))
          const leaving = clients.filter((client, at) => round.moves[at] === 0 && !away.has(client.name))
          const returning = clients.filter((client, at) => round.moves[at] !== 0 && away.has(client.name))
          yield* Effect.forEach(
            leaving,
            client =>
              Effect.andThen(
                client.wire.down,
                Effect.sync(() => away.add(client.name)),
              ),
            { discard: true },
          )
          const [outcomes] = yield* Effect.all(
            [
              Effect.forEach(round.writes, (write, at) => run(kernel, write, threads, spoken, `r${index}w${at}`), { concurrency: 3 }),
              // Comes back while the writes run: the gap between a snapshot and what follows it.
              Effect.forEach(
                returning,
                client =>
                  Effect.andThen(
                    client.wire.up,
                    Effect.sync(() => away.delete(client.name)),
                  ),
                { discard: true },
              ),
            ],
            { concurrency: 'unbounded' },
          )
          done += outcomes.filter(Boolean).length
          yield* kernel.invoke(threadsRename, { thread: beat.id, title: `beat ${index}` }).pipe(withInvocation(alice))
          const where = `seed ${seed} over ${over}, round ${index} (${round.writes.map(write => write.verb).join(', ')})`
          const wrong = yield* Effect.forEach(
            clients.filter(client => !away.has(client.name)),
            client => converged(client, start(client)),
            { concurrency: 'unbounded' },
          )
          if (wrong.some(lines => lines.length > 0)) assert.fail([where, ...wrong.flat()].join('\n'))
        }),
      { discard: true },
    )
    yield* Effect.forEach(clients, client => Effect.andThen(client.wire.up, client.settled), { discard: true })
    assert.isAbove(done, rounds, 'the plan changed something')
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(database, NodeSocket.layerWebSocketConstructor)))

describe.concurrent('a followed list and thread against a fresh read', () => {
  // 40 s: twelve rounds of real writes with eleven clients; a wrong view alone waits 8 s before it is one.
  for (const over of ['process', 'socket'] as const) for (const seed of seeds) it.live(`seed ${seed} over ${over}`, () => divergence(seed, over), 40_000)
})
