// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { temporaryDatabaseFile } from '@notrecode/storage-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { makeThreadsPlugin } from '@notrecode/threads'
import {
  messagesList,
  messagesSend,
  messagesWatch,
  type Thread,
  threadsArchive,
  threadsCreate,
  threadsList,
  threadsDelete,
  threadsRename,
  threadsUnarchive,
  threadsWatch,
} from '@notrecode/threads/contracts'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { Effect, Exit, Fiber, Layer, Option, Random, Ref, Scope, Stream, SubscriptionRef } from 'effect'
import { browserList, type Client, converged, messageView, reader, type View, viewOf } from '@notrecode/threads-test/followers'
import { localWire } from '@notrecode/threads-test/wires'
import { pairedServersPlugin } from '../src/plugin.ts'
import { ServerThreadIds } from '../src/server-thread-ids.ts'

/**
 * What this server shows of a paired server's threads is what that server holds: seeded rounds of writes on both, while
 * the paired server stops and starts and pages here drop and come back. The truth is read on each server itself, never
 * through the pairing. A failure names its seed and round (`plugins/members/test/sync-divergence.property.test.ts`).
 */

const seeds = [1, 2, 3, 4, 5, 6]
const rounds = 10
/** Few enough that a server away for a round or two falls out of the history. */
const kept = 8
const most = 12
const tail = 3
const owner = human('owner')
const token = 'paired-owner-token'
const alias = 'secret:SERVER_B'

const verbs = ['create', 'rename', 'rename', 'archive', 'unarchive', 'purge', 'say', 'say', 'say', 'say'] as const

const planRound = Effect.gen(function* () {
  const count = yield* Random.nextIntBetween(2, 8)
  const writes = yield* Effect.replicateEffect(
    Effect.all({ verb: Random.nextIntBetween(0, verbs.length - 1), at: Random.nextIntBetween(0, 999), there: Random.nextIntBetween(0, 3) }),
    count,
  )

  return {
    writes: writes.map(({ verb, at, there }) => ({ verb: verbs[verb] ?? 'say', at, there: there > 0 })),
    /** The paired server is off for this round, or on again during its writes. */
    off: (yield* Random.nextIntBetween(0, 2)) === 0,
    /** Per client: drops before the writes, comes back during them, or stays as it is. */
    moves: yield* Effect.replicateEffect(Random.nextIntBetween(0, 3), 8),
    pageDelays: yield* Effect.replicateEffect(Random.nextIntBetween(0, 60), 8),
  }
})

const kernelOn = (name: string, plugins: Parameters<typeof makeKernelWithBus>[0]) =>
  Effect.gen(function* () {
    const database = yield* Layer.build(SqlitePlatform.node({ filename: yield* temporaryDatabaseFile(`${name}.db`) }))

    return yield* makeKernelWithBus([makeThreadsPlugin({ watchHistory: kept }), ...plugins]).pipe(Effect.provideContext(database))
  })

/** B's server on one port, stopped and started again as the plan says. */
const power = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const parent = yield* Effect.scope
    const start = (port: number) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(parent)
        const running = yield* serve({ expose: [threadsList.id, threadsWatch.id, messagesList.id, messagesWatch.id, messagesSend.id], port }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.provide(layerStaticTokens(new Map([[token, { participant: owner.participant, scope: {} }]]))),
          Scope.provide(scope),
        )

        return { url: running.url, port: Number(new URL(running.url).port), scope }
      })
    const first = yield* start(0)
    const running = yield* Ref.make<Scope.Closeable | undefined>(first.scope)

    return {
      url: first.url,
      isOn: Effect.map(Ref.get(running), scope => scope !== undefined),
      off: Effect.flatMap(Ref.getAndSet(running, undefined), scope => (scope === undefined ? Effect.void : Scope.close(scope, Exit.void))),
      on: Effect.flatMap(Ref.get(running), scope =>
        scope === undefined ? Effect.flatMap(start(first.port), again => Ref.set(running, again.scope)) : Effect.void,
      ),
    }
  })

const all = (kernel: KernelShape, includeArchived: boolean) =>
  kernel.invoke(threadsList, { limit: 200, includeArchived, localOnly: true }).pipe(
    withInvocation(owner),
    Effect.map(page => page.threads),
    Effect.orDie,
  )

const divergence = (seed: number) =>
  Effect.gen(function* () {
    const b = yield* kernelOn('b', [])
    const server = yield* power(b)
    const a = yield* kernelOn('a', [
      pairedServersPlugin({
        servers: [{ name: 'b', url: server.url, token: alias }],
        resolveSecret: ref => (ref === alias ? Effect.succeed(token) : Effect.fail({ message: `no secret ${ref}` })),
        links: { openTimeout: '1 second', retryAfter: '0 millis', listBudget: '500 millis', redial: '20 millis' },
      }),
    ])
    const create = (kernel: KernelShape, title: string) => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(owner))
    const beats = [
      { kernel: a, id: (yield* create(a, 'beat here')).id },
      { kernel: b, id: (yield* create(b, 'beat there')).id },
    ] as const
    const first = (yield* create(b, 'talk 0')).id
    const second = (yield* create(b, 'talk 1')).id
    const say = (kernel: KernelShape, thread: string, words: string) =>
      kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: words }] }).pipe(withInvocation(owner))
    const plan = yield* Effect.replicateEffect(planRound, rounds).pipe(Random.withSeed(seed))
    // Half the seeds open the pages before the paired server was ever reached.
    if (seed % 2 === 0) yield* server.off

    const delays = yield* Ref.make<ReadonlyArray<number>>([])
    const listed = Effect.gen(function* () {
      const there = yield* all(b, false)
      const rows: ReadonlyArray<Thread> = [
        ...(yield* all(a, false)),
        ...there.map(thread => ({ ...thread, id: ServerThreadIds.of('b', thread.id), project: null })),
      ]

      return () => viewOf(rows)
    })
    const spoken = (thread: string) =>
      b.invoke(messagesList, { thread, limit: 500 }).pipe(
        withInvocation(owner),
        Effect.map(page => page.messages),
      )
    const list = (name: string) =>
      Effect.gen(function* () {
        return { ...(yield* browserList(name, yield* localWire(a, owner), delays)), truth: listed }
      })
    const read = (name: string, thread: string, options: { readonly newest?: number; readonly view?: 'page' } = {}) =>
      Effect.flatMap(localWire(a, owner), wire => reader(name, wire, ServerThreadIds.of('b', thread), { ...options, held: spoken(thread) }))
    const clients: ReadonlyArray<Client> = [
      yield* list('list'),
      yield* list('second list'),
      yield* read('reading a thread', first),
      yield* read('reading the newest', second, { newest: tail }),
      yield* read('a page on the newest', second, { newest: tail, view: 'page' }),
    ]
    const scope = yield* Effect.scope
    const start = (client: Client) => Effect.asVoid(Effect.forkIn(client.follow, scope))
    const away = new Set<string>()
    yield* Effect.forEach(clients, start, { discard: true })
    // What a list row's hover keeps open on a thread: that a message came, none of its words.
    yield* Effect.forEach(
      [first, second],
      thread =>
        a
          .stream(messagesWatch, { thread: ServerThreadIds.of('b', thread), tail: 1, view: 'outline' })
          .pipe(Stream.provideService(CurrentInvocation, owner), Stream.runDrain, Effect.ignore, Effect.forkIn(scope)),
      { discard: true },
    )

    const write = (each: (typeof plan)[number]['writes'][number], here: ReadonlyArray<Thread>, there: ReadonlyArray<Thread>, name: string) => {
      const kernel = each.there ? b : a
      const threads = each.there ? there : here
      const thread = threads[each.at % Math.max(1, threads.length)]?.id ?? ''
      const writes = {
        create: () => (threads.length < most ? create(kernel, name) : Effect.void),
        rename: () => kernel.invoke(threadsRename, { thread, title: name }),
        archive: () => kernel.invoke(threadsArchive, { thread }),
        unarchive: () => kernel.invoke(threadsUnarchive, { thread }),
        purge: () => kernel.invoke(threadsDelete, { threads: [thread], confirm: true }),
        say: () => say(b, each.at % 2 === 0 ? first : second, name),
      }

      return Effect.suspend((): Effect.Effect<unknown, unknown> => writes[each.verb]()).pipe(withInvocation(owner), Effect.ignore)
    }

    yield* Effect.forEach(
      plan,
      (round, index) =>
        Effect.gen(function* () {
          yield* Ref.set(delays, round.pageDelays)
          const writable = (threads: ReadonlyArray<Thread>) =>
            threads.filter(thread => beats.every(beat => beat.id !== thread.id)).toSorted((left, right) => left.title.localeCompare(right.title))
          const here = writable(yield* all(a, true))
          const there = writable(yield* all(b, true))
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
          if (round.off) yield* server.off
          yield* Effect.all(
            [
              Effect.forEach(round.writes, (each, at) => write(each, here, there, `r${index}w${at}`), { concurrency: 3 }),
              Effect.forEach(
                returning,
                client =>
                  Effect.andThen(
                    client.wire.up,
                    Effect.sync(() => away.delete(client.name)),
                  ),
                { discard: true },
              ),
              round.off ? Effect.void : server.on,
            ],
            { concurrency: 'unbounded' },
          )
          yield* Effect.forEach(beats, beat => beat.kernel.invoke(threadsRename, { thread: beat.id, title: `beat ${index}` }).pipe(withInvocation(owner)), {
            discard: true,
          })
          const where = `seed ${seed}, round ${index}, b ${round.off ? 'off' : 'on'} (${round.writes.map(each => `${each.verb}${each.there ? ' there' : ''}`).join(', ')})`
          // While the paired server is off its news waits; a page opened then shows a true part of the thread, whole and in order.
          if (round.off) {
            const thread = index % 2 === 0 ? first : second
            const late = yield* read('opened while b is off', thread, index % 4 < 2 ? {} : { newest: tail })
            const fiber = yield* Effect.forkIn(late.follow, scope)
            const shown = yield* SubscriptionRef.changes(late.view).pipe(
              Stream.filter(view => view.length > 0),
              Stream.runHead,
              Effect.timeoutOption('1 second'),
              Effect.map(Option.flatten),
              Effect.map(Option.getOrElse((): View => [])),
            )
            const held = yield* spoken(thread).pipe(Effect.orElseSucceed(() => []))
            // A thread purged there meanwhile still shows its last screen: nothing here can know.
            if (shown.length > 1 && held.length > 0) {
              const whole = messageView(held, false).slice(1)
              const from = Math.max(0, whole.indexOf(shown[1] ?? ''))
              assert.deepStrictEqual(shown, messageView(held.slice(from, from + shown.length - 1), from > 0), where)
            }
            yield* Fiber.interrupt(fiber)
            return
          }
          const wrong = yield* Effect.forEach(
            clients.filter(client => !away.has(client.name)),
            client => converged(client, start(client)),
            { concurrency: 'unbounded' },
          )
          if (wrong.some(lines => lines.length > 0)) assert.fail([where, ...wrong.flat()].join('\n'))
        }),
      { discard: true },
    )
    yield* server.on
    yield* Effect.forEach(clients, client => Effect.andThen(client.wire.up, client.settled), { discard: true })
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))

describe.concurrent("a paired server's list and threads against that server's own", () => {
  // 40 s: ten rounds of real writes on two servers, one stopped and started; a wrong view alone waits 8 s before it is one.
  for (const seed of seeds) it.live(`seed ${seed}`, () => divergence(seed), 40_000)
})
