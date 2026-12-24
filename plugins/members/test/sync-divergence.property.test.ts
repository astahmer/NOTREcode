// @vitest-environment happy-dom
import { IslandEvents } from '@notrecode/web-plugin'
import { Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { makeThreadsPlugin } from '@notrecode/threads'
import {
  messagesSend,
  type Thread,
  type ThreadsEvent,
  threadsArchive,
  threadsCreate,
  threadsList,
  threadsPurge,
  threadsRename,
  threadsSetProject,
  threadsUnarchive,
  threadsWatch,
} from '@notrecode/threads/contracts'
import { LoadThreadsPage, ReadClock, ThreadListMessage, ThreadListNoDeps, WaitSlowMore } from '@notrecode/threads/ui/thread-list'
import { Cause, Duration, Effect, Fiber, Option, Random, Ref, Schema, Stream, SubscriptionRef } from 'effect'
import { membersAdd, membersRemove, orgsCreate, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { alice, bob, database, root, text } from './harness.ts'

/**
 * A followed list never shows a wrong view: seeded rounds of concurrent writes and permission changes, while clients
 * drop and come back (some after the kept history is gone), each compared with a fresh `threads.list` of the same caller
 * once the round is over. A failure names its seed and round; the seed fixes the plan, the interleaving stays the
 * machine's, so a failing seed may need a few runs.
 */

const seeds = [1, 2, 3, 4, 5, 6, 7, 8]
const rounds = 12
/** Few enough that a client away for a round or two falls out of the history. */
const kept = 8
/** The page the browser list asks for holds every thread, so one page is the whole view. */
const most = 24
const folder = '/work/shop'

const verbs = [
  'create',
  'create',
  'createInFolder',
  'rename',
  'rename',
  'send',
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
    moves: yield* Effect.replicateEffect(Random.nextIntBetween(0, 3), 8),
    pageDelays: yield* Effect.replicateEffect(Random.nextIntBetween(0, 60), 8),
  }
})

/** One write; `false` when the harness refused it (an archived thread is not renamed), which the plan allows. */
const run = (kernel: KernelShape, write: Write, threads: ReadonlyArray<Thread>, name: string) => {
  const thread = threads[write.at % Math.max(1, threads.length)]?.id ?? ''
  const writes = {
    create: () => (threads.length < most ? kernel.invoke(threadsCreate, { title: name }) : Effect.void),
    createInFolder: () => (threads.length < most ? kernel.invoke(threadsCreate, { title: name, project: folder }) : Effect.void),
    rename: () => kernel.invoke(threadsRename, { thread, title: name }),
    send: () => kernel.invoke(messagesSend, { thread, parts: [text(name)] }),
    archive: () => kernel.invoke(threadsArchive, { thread }),
    unarchive: () => kernel.invoke(threadsUnarchive, { thread }),
    purge: () => kernel.invoke(threadsPurge, { threads: [thread], confirm: true }).pipe(withInvocation(root)),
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

/** What a client shows, as text a failure can print: one line per thread. */
type View = ReadonlyArray<string>
const viewOf = (threads: Iterable<Thread>): View =>
  Array.from(
    threads,
    thread => `${thread.id} ${thread.title} ${thread.project ?? '-'} ${thread.archivedAt === null ? 'live' : 'archived'} ${thread.updatedAt}`,
  ).toSorted()
const same = (left: View, right: View) => left.length === right.length && left.every((line, index) => line === right[index])

type Scope = Pick<typeof threadsWatch.input.Type, 'project' | 'includeArchived' | 'limit'>
type Client = {
  readonly name: string
  readonly who: Invocation
  readonly scope: Scope
  readonly view: SubscriptionRef.SubscriptionRef<View>
  readonly receive: (event: ThreadsEvent) => Effect.Effect<void>
  /** Waits for the reads the client still has open. */
  readonly settled: Effect.Effect<void>
  /** The last events applied, for the failure. */
  readonly log: Array<string>
}

const fresh = (kernel: KernelShape, client: Pick<Client, 'who' | 'scope'>) => {
  const { limit: _limit, ...scope } = client.scope

  return kernel.invoke(threadsList, { ...scope, limit: 200 }).pipe(withInvocation(client.who))
}

/** A client that holds the whole scope and does exactly what `threads.watch` says: apply in order. */
const follower = (name: string, who: Invocation, scope: Scope) =>
  Effect.gen(function* () {
    const view = yield* SubscriptionRef.make<View>([])
    const rows = new Map<string, Thread>()
    const receive = (event: ThreadsEvent) => {
      if (event._tag === 'Snapshot') {
        rows.clear()
        for (const thread of event.threads) rows.set(thread.id, thread)
      }
      if (event._tag === 'Upserted') rows.set(event.thread.id, event.thread)
      if (event._tag === 'Removed') rows.delete(event.thread)

      return SubscriptionRef.set(view, viewOf(rows.values()))
    }

    return { name, who, scope, view, receive, settled: Effect.void, log: [] } satisfies Client
  })

const pageName = 'thread-list-island/LoadThreadsPage'
const clockName = 'thread-list-island/ReadClock'
const slowName = 'thread-list-island/WaitSlowMore'
const askedOf = Schema.decodeUnknownSync(Schema.Struct({ asked: Schema.optionalKey(Schema.Number) }))
const slowArgs = Schema.decodeUnknownSync(Schema.Struct({ cursor: Schema.String }))

/** The browser's thread list itself: it follows with `limit: 0` and reads its rows as a page, which answers late. */
const browserList = (kernel: KernelShape, name: string, who: Invocation, delays: Ref.Ref<ReadonlyArray<number>>) =>
  Effect.gen(function* () {
    const view = yield* SubscriptionRef.make<View>([])
    const scope = yield* Effect.scope
    const list = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
    const reading = new WeakSet<object>()
    const log: Array<string> = []
    const sideWork = () => list.pending.find(entry => entry.command.name === clockName || entry.command.name === slowName)
    const settle = () => {
      for (let entry = sideWork(); entry !== undefined; entry = sideWork())
        if (entry.command.name === clockName) list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        else list.resolve(WaitSlowMore, ThreadListMessage.SlowMore(slowArgs(entry.command.args)))
    }
    const pages = () => list.pending.filter(entry => entry.command.name === pageName).map(entry => entry.command)
    // Rows a page asked for is about to replace are not the list's answer yet.
    const show = Effect.suspend(() => (pages().length > 0 ? Effect.void : SubscriptionRef.set(view, viewOf(list.model.threads))))
    const settled = Effect.suspend(() => Effect.repeat(Effect.yieldNow, { while: () => pages().length > 0 }))
    /** Reads each page asked for once, in the background; a page the list asked anew for meanwhile is dropped. */
    const readPages: Effect.Effect<void> = Effect.suspend(() =>
      Effect.forEach(
        pages().filter(command => !reading.has(command)),
        command => {
          reading.add(command)
          return Effect.gen(function* () {
            const page = yield* kernel.invoke(threadsList, { limit: 30, roots: true }).pipe(withInvocation(who), Effect.orDie)
            const delay = (yield* Ref.get(delays))[pages().length % 8] ?? 0
            yield* Effect.replicateEffect(Effect.yieldNow, delay, { discard: true })
            if (!pages().includes(command)) return void log.push('page superseded')
            list.resolve(
              LoadThreadsPage,
              ThreadListMessage.ReceivedPage({
                threads: page.threads,
                next: page.next,
                append: false,
                empty: page.empty,
                refresh: false,
                ...(page.since === undefined ? {} : { since: page.since }),
                ...askedOf(command.args),
              }),
            )
            log.push(`page of ${page.threads.length} at ${page.since}`)
            settle()
            yield* show
            yield* readPages
          }).pipe(
            Effect.catchCause(cause => Effect.sync(() => log.push(`page failed: ${Cause.pretty(cause)}`))),
            Effect.forkIn(scope),
          )
        },
        { discard: true },
      ),
    )
    const receive = (event: ThreadsEvent) =>
      Effect.gen(function* () {
        settle()
        list.subscription('threads', ThreadListMessage.Watched({ event }))
        settle()
        yield* show
        yield* readPages
      })
    settle()
    yield* readPages

    return { name, who, scope: { limit: 0 }, view, receive, settled, log } satisfies Client
  })

const cursorOf = threadsWatch.resume?.cursor ?? (() => undefined)

/** Opens the client's watch where it left off, as the transport's reconnect does. */
const connect = (kernel: KernelShape, client: Client, cursors: Map<string, string>) => {
  const since = cursors.get(client.name)
  const input = since === undefined ? client.scope : { ...client.scope, since }

  return kernel.stream(threadsWatch, input).pipe(
    Stream.provideService(CurrentInvocation, client.who),
    Stream.runForEach(event =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          client.log.push(event._tag === 'Upserted' ? `+${event.thread.id} ${event.thread.title}` : event._tag === 'Removed' ? `-${event.thread}` : event._tag)
          yield* client.receive(event)
          const cursor = cursorOf(event)
          if (cursor !== undefined) cursors.set(client.name, cursor)
        }),
      ),
    ),
    Effect.andThen(Effect.die('the watch ended')),
    Effect.tapCause(cause => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.sync(() => client.log.push(`broke: ${Cause.pretty(cause)}`)))),
    Effect.forkScoped,
  )
}

const converged = Effect.fn('converged')(function* (kernel: KernelShape, client: Client) {
  const truth = viewOf((yield* fresh(kernel, client)).threads)
  const reached = yield* SubscriptionRef.changes(client.view).pipe(
    Stream.filter(view => same(view, truth)),
    Stream.runHead,
    Effect.timeoutOption(Duration.seconds(2)),
  )
  if (Option.isSome(reached)) return []
  const shown = yield* SubscriptionRef.get(client.view)
  const missing = truth.filter(line => !shown.includes(line))
  const wrong = shown.filter(line => !truth.includes(line))

  return [
    `${client.name} shows a wrong view`,
    `  missing: ${missing.join(' | ') || 'none'}`,
    `  wrong: ${wrong.join(' | ') || 'none'}`,
    `  last events: ${client.log.slice(-8).join(' | ')}`,
  ]
})

const divergence = (seed: number) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: kept }), makeMembersPlugin({ owners: ['root'] })])
    yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(root))
    // Every follower of every scope hears the last write of a round on these, so all earlier ones were applied.
    const beat = yield* kernel.invoke(threadsCreate, { title: 'beat' }).pipe(withInvocation(alice))
    const plan = yield* Effect.replicateEffect(planRound, rounds).pipe(Random.withSeed(seed))
    const delays = yield* Ref.make<ReadonlyArray<number>>([])
    const clients: ReadonlyArray<Client> = [
      yield* follower('owner', root, {}),
      yield* follower('owner with archived', root, { includeArchived: true }),
      yield* follower('owner in a folder', root, { project: folder }),
      yield* follower('owner without folder', root, { project: '' }),
      yield* follower('viewer', bob, {}),
      yield* browserList(kernel, 'owner list', root, delays),
      yield* browserList(kernel, 'viewer list', bob, delays),
    ]
    const cursors = new Map<string, string>()
    const links = new Map<string, Fiber.Fiber<unknown, unknown>>()
    const open = (client: Client) => Effect.map(connect(kernel, client, cursors), link => void links.set(client.name, link))
    const drop = (client: Client) =>
      Effect.suspend(() => {
        const link = links.get(client.name)
        links.delete(client.name)
        return link === undefined ? Effect.void : Fiber.interrupt(link)
      })

    let done = 0
    yield* Effect.forEach(
      plan,
      (round, index) =>
        Effect.gen(function* () {
          yield* Ref.set(delays, round.pageDelays)
          const threads = (yield* kernel.invoke(threadsList, { limit: 200, includeArchived: true }).pipe(withInvocation(root))).threads
            .filter(thread => thread.id !== beat.id)
            .toSorted((left, right) => left.title.localeCompare(right.title))
          yield* Effect.forEach(clients, (client, at) => (round.moves[at] === 0 ? drop(client) : Effect.void), { discard: true })
          const [outcomes] = yield* Effect.all(
            [
              Effect.forEach(round.writes, (write, at) => run(kernel, write, threads, `r${index}w${at}`), { concurrency: 3 }),
              // Comes back while the writes run: the gap between a snapshot and what follows it.
              Effect.forEach(clients, (client, at) => (round.moves[at] !== 0 && !links.has(client.name) ? open(client) : Effect.void), { discard: true }),
            ],
            { concurrency: 'unbounded' },
          )
          done += outcomes.filter(Boolean).length
          yield* kernel.invoke(threadsRename, { thread: beat.id, title: `beat ${index}` }).pipe(withInvocation(alice))
          const where = `seed ${seed}, round ${index} (${round.writes.map(write => write.verb).join(', ')})`
          const wrong = yield* Effect.forEach(
            clients.filter(client => links.has(client.name)),
            client => converged(kernel, client),
            { concurrency: 'unbounded' },
          )
          if (wrong.some(lines => lines.length > 0)) assert.fail([where, ...wrong.flat()].join('\n'))
        }),
      { discard: true },
    )
    yield* Effect.forEach(clients, client => Effect.andThen(drop(client), client.settled), { discard: true })
    assert.isAbove(done, rounds, 'the plan changed something')
  }).pipe(Effect.scoped, Effect.provide(database))

describe.concurrent('a followed thread list against a fresh read', () => {
  // 30 s: twelve rounds of real writes with seven clients; a wrong view alone waits 2 s before it is one.
  for (const seed of seeds) it.live(`seed ${seed}`, () => divergence(seed), 30_000)
})
